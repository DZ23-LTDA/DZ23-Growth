import { Readable } from 'node:stream';

import { z } from 'zod';

import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { DrizzleFinanceLedgerRepository, FinanceLedgerService, postgresFinanceLedgerDeps } from '../finance/ledger/index.js';
import { DrizzleFinanceSetupRepository } from '../finance/setup/index.js';
import { DrizzleWebhookEventsRepository } from '../integrations/webhook-events/index.js';
import { integrationPaymentConnections, NO_PAYMENT_CONNECTIONS } from '../payments/payment-connections.js';
import { PaymentProviderError } from '../payments/payment-provider.port.js';
import { createPaymentProviderRouter } from '../payments/payment-router.js';
import { ASAAS_DEFAULT_BASE_URL, AsaasAdapter, createPartnerPaymentProvider } from '../payments/partner/index.js';
import { createStripeCardLinkAdapter } from '../payments/stripe-card/index.js';
import {
  DrizzlePaymentWebhookOwners,
  DrizzlePaymentWebhookRepository,
  PAYMENT_WEBHOOK_MAX_BYTES,
  PAYMENT_WEBHOOK_SYSTEM_ACTOR,
  PaymentWebhookError,
  PaymentWebhookService,
  UNAPPLIED_RESOLUTIONS,
  ledgerSettlementPort,
} from '../payments/webhooks/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceLedgerAuditWriter } from '../finance/ledger/ledger.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { WebhookEventsRepository } from '../integrations/webhook-events/index.js';
import type { PaymentConnections } from '../payments/payment-connections.js';
import type { PaymentProviderRouter, PaymentRouterEnv } from '../payments/payment-router.js';
import type {
  MandateEventsPort,
  PaymentExecutionEventsPort,
  PaymentWebhookOwners,
  PaymentWebhookProviders,
  PaymentWebhookRepository,
  SettlementPort,
  WebhookProviderHandle,
} from '../payments/webhooks/index.js';

/**
 * F3-E5: webhooks de pagamento e pagamentos sem título.
 *
 *   POST /api/webhooks/payments/:provider     público (stripe | parceiro | simulador*), corpo bruto ≤ 256 KB, 600/min
 *   POST /api/webhooks/pix/:hookToken          público, token de 32 bytes no caminho (só o hash no banco)
 *   POST /api/webhooks/pix/:hookToken/:kind    idem, com o sufixo que o padrão do BCB acrescenta (pix | rec | cobr)
 *   GET  /api/finance/unapplied-payments       ?status&page&pageSize                       finance_receivables: aprovar
 *   POST /api/finance/unapplied-payments/:id/resolve { resolution, installmentId?, note? } finance_receivables: aprovar
 *   GET  /api/finance/payment-notices/stopped   avisos de pagamento sem baixa                 finance_receivables: aprovar
 *   POST /api/finance/payment-notices/:chargeId/retry { }  pergunta de novo ao provedor        finance_receivables: aprovar
 *   POST /api/finance/refund-notices/:noticeId/retry { checked? } registra de novo um estorno avisado finance_receivables: aprovar
 *   POST /api/finance/pix/webhook               {}  registra a URL do aviso no PSP Pix       finance_setup: editar
 *
 * Público: verificação ANTES de gravar qualquer coisa (inválido → 400 sem detalhe; token do Pix desconhecido
 * → 404 igual ao de rota inexistente); evento repetido → 200 `{ status: 'duplicado' }`; erro ao aplicar →
 * evento 'falhou' e 500 (o provedor repete). *`simulador` só fora de produção e com o parceiro no simulador.
 * Interno: sessão (401) → empresa → RBAC `workspace:data:*` → perfil (403 ACCESS_*) no `preValidation`, antes
 * do corpo → zod (400) → serviço numa transação, com a trilha na mesma transação.
 *
 * Junção: `app.ts` chama `registerPaymentWebhookRoutes(app, paymentWebhooks)` depois do controle de acesso,
 * da trilha e das conexões de integração; `mandates`/`executions` recebem as portas da E6/E8.
 */
export type PaymentWebhooksPluginDependencies = {
  backend?: { repository: PaymentWebhookRepository<unknown>; owners: PaymentWebhookOwners; transaction<T>(scope: FinanceScope, work: (tx: unknown) => Promise<T>): Promise<T> };
  events?: WebhookEventsRepository;
  /** A baixa (B3), com o gravador da trilha da requisição. Padrão: Postgres. */
  ledger?: (audit: FinanceLedgerAuditWriter<unknown>) => SettlementPort<unknown>;
  /** Adaptadores para verificar e reconsultar. Padrão: ambiente + conexões cifradas da empresa. */
  providers?: PaymentWebhookProviders;
  router?: PaymentProviderRouter;
  connections?: PaymentConnections;
  audit?: AuditSink;
  mandates?: MandateEventsPort;
  executions?: PaymentExecutionEventsPort;
  /** Raiz pública do app (URL do aviso do Pix). Padrão: APP_PUBLIC_URL. */
  publicBaseUrl?: string;
  /** Aceita `/api/webhooks/payments/simulador`. Padrão: fora de produção com PAYMENT_BOLETO_PROVIDER=simulador. */
  simulatorRoute?: boolean;
  now?: () => Date;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const providerParams = z.object({ provider: z.string().max(40) }).strict();
const pixParams = z.object({ hookToken: z.string().max(200), kind: z.enum(['pix', 'rec', 'cobr']).optional() }).strict();
const idParams = z.object({ id: z.string().max(100) }).strict();
const listQuery = z.object({
  status: z.enum(['pendente', 'resolvido']).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const resolveBody = z.object({
  resolution: z.enum(UNAPPLIED_RESOLUTIONS),
  installmentId: UUID.optional(),
  note: z.string().trim().max(500).optional(),
}).strict();
const noticeParams = z.object({ chargeId: z.string().max(100) }).strict();
const refundParams = z.object({ noticeId: z.string().max(100) }).strict();
const refundRetryBody = z.object({ checked: z.boolean().optional() }).strict().optional();
const emptyBody = z.object({}).strict().optional();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação; quem valida é o zod)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', 'PAYMENT_WEBHOOK_SIGNATURE_INVALID'], 'Pedido inválido ou aviso recusado (sem detalhe; nada gravado)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'FINANCE_SCOPE_DENIED'], 'O perfil não permite a ação');
const E404 = errorEnvelope(404, ['ROUTE_NOT_FOUND', 'UNAPPLIED_PAYMENT_NOT_FOUND', 'PAYMENT_NOTICE_NOT_FOUND', 'FINANCE_INSTALLMENT_NOT_FOUND'], 'Inexistente, de outra empresa ou token do aviso desconhecido');
const E409 = errorEnvelope(409, ['UNAPPLIED_PAYMENT_ALREADY_RESOLVED', 'INSTALLMENT_NOT_OPEN', 'PAYMENT_WEBHOOK_NO_ACCOUNT'], 'Situação não permite');
const E413 = errorEnvelope(413, ['PAYMENT_WEBHOOK_PAYLOAD_TOO_LARGE'], 'Aviso maior que 256 KB');
const E422 = errorEnvelope(422, ['UNAPPLIED_INSTALLMENT_REQUIRED', 'UNAPPLIED_INSTALLMENT_NOT_ALLOWED', 'UNAPPLIED_REFUND_NOT_APPLICABLE', 'UNAPPLIED_AMOUNT_EXCEEDS_DUE'], 'Regra da resolução');
const E500 = errorEnvelope(500, ['WEBHOOK_PROCESSING_FAILED'], 'Falha ao aplicar o aviso (o evento fica "falhou" e a repetição do provedor reprocessa)');
const E502 = errorEnvelope(502, ['PIX_WEBHOOK_SETUP_FAILED'], 'O PSP do Pix não aceitou a URL do aviso');
const E503 = errorEnvelope(503, ['PAYMENT_PROVIDER_NOT_CONFIGURED', 'AUDIT_WRITE_FAILED'], 'Pronto, aguardando credencial; ou a trilha não gravou');
const security = [{ bearerAuth: [] }];

const schemas = {
  payments: {
    tags: ['webhooks'], summary: 'Aviso de pagamento do provedor (Stripe assinado, parceiro com token fixo), idempotente e com baixa automática',
    description: 'Público. Corpo bruto até 256 KB. Assinatura/token inválido → 400 sem detalhe e sem gravar. Evento repetido → 200 { status: duplicado }. '
      + 'Pago confirmado na reconsulta ao provedor → cobrança paga e baixa (source cobranca); parcela já paga/cancelada/renegociada, cobrança encerrada ou valor acima do devido → pagamento sem título.',
    params: { type: 'object', properties: { provider: { type: 'string', description: 'stripe | parceiro | simulador (outro → 404)' } } },
    response: { 200: ok('{ received: true, status: processado|duplicado|ignorado }'), 400: E400, 404: E404, 413: E413, 500: E500, 503: E503 },
  },
  pix: {
    tags: ['webhooks'], summary: 'Aviso do Pix (padrão do BCB): token secreto no caminho + reconsulta antes da baixa',
    description: 'Público. O padrão do BCB não assina o corpo: o token de 32 bytes no caminho (só o hash no banco) diz a empresa; desconhecido → 404. Só dá baixa se o PSP confirmar pago na reconsulta.',
    params: { type: 'object', properties: { hookToken: { type: 'string' }, kind: { type: 'string', description: 'pix | rec | cobr (outro → 404)' } } },
    response: { 200: ok('{ received: true, status }'), 400: E400, 404: E404, 413: E413, 500: E500, 503: E503 },
  },
  list: {
    tags: ['finance'], security, summary: 'Pagamentos sem título (dinheiro que chegou e não virou baixa)',
    description: 'Filtros: status (pendente|resolvido), page, pageSize (1–200). Exige finance_receivables: aprovar.',
    querystring: { type: 'object', properties: { status: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } },
    response: { 200: ok('{ items, total, page, pageSize }'), 400: E400, 401: E401, 403: E403 },
  },
  resolve: {
    tags: ['finance'], security, summary: 'Resolve um pagamento sem título',
    description: 'Corpo { resolution: aplicar_em_outra_parcela|devolvido_ao_cliente|credito_do_cliente, installmentId? (só para aplicar), note? }. '
      + 'Aplicar dá baixa na parcela escolhida (source cobranca). Uma vez só. Exige finance_receivables: aprovar.',
    params: { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } },
    response: { 200: ok('{ unappliedPayment }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
  stoppedNotices: {
    tags: ['finance'], security, summary: 'Avisos de pagamento parados ou falhando (o provedor avisou e a baixa não saiu) e estornos avisados sem registro',
    description: 'Só cobranças ainda em aberto, as mais antigas primeiro (até 200). Cada item: chargeId, state (parado = o prazo acabou; tentando = a rotina volta sozinha), '
      + 'reason (sem_resposta|sem_conta|sem_credencial|nao_confirmado|falha), amountCents, payerName, description, firstNoticeAt, attempts, nextCheckAt. '
      + 'refunds: estornos avisados e ainda não registrados, com id, chargeId, reason (sem_valor = estorno parcial sem o valor; em_processamento = o provedor ainda não concluiu; valor_maior_que_o_pago = o total informado passa do que foi pago e uma pessoa confere; sem_resposta|sem_credencial|falha), amountCents '
      + '(null = valor ainda não informado), chargeAmountCents, payerName, description, receivedAt, attempts, overdue (7 dias sem o valor). Exige finance_receivables: aprovar.',
    response: { 200: ok('{ items, refunds }'), 401: E401, 403: E403 },
  },
  retryNotice: {
    tags: ['finance'], security, summary: 'Pergunta de novo ao provedor por um aviso de pagamento parado',
    description: 'Corpo vazio. Não lança valor: confere a cobrança no provedor e, se ele confirmar, dá a baixa de sempre (uma por cobrança). Repetir é seguro. '
      + 'O pedido fica na trilha. Devolve { state: pago|encerrado|parado|tentando, reason }. Exige finance_receivables: aprovar.',
    params: { type: 'object', properties: { chargeId: { type: 'string', description: 'UUID da cobrança' } } },
    response: { 200: ok('{ state, reason }'), 400: E400, 401: E401, 403: E403, 404: E404, 503: E503 },
  },
  retryRefund: {
    tags: ['finance'], security, summary: 'Registra de novo um estorno avisado pelo provedor',
    description: 'Corpo { checked? }. Só entra o que falta para o total já estornado no provedor; estorno parcial que veio sem valor pergunta ao provedor. Repetir é seguro. '
      + 'checked: true encerra o aviso sem valor de quem conferiu no provedor, só depois de 7 dias (antes, 409); com valor_maior_que_o_pago pode na hora e registra até o valor pago. '
      + 'O pedido fica na trilha. Devolve { state: registrado|pendente, reason }. Exige finance_receivables: aprovar.',
    params: { type: 'object', properties: { noticeId: { type: 'string', description: 'UUID do aviso de estorno' } } },
    response: { 200: ok('{ state, reason }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 503: E503 },
  },
  pixSetup: {
    tags: ['finance'], security, summary: 'Liga o aviso de Pix recebido no PSP da empresa (gera um token novo e revoga o anterior)',
    description: 'Sem corpo. Registra {APP_PUBLIC_URL}/api/webhooks/pix/<token> no PSP (Pix, recorrência e cobrança recorrente); o token não é devolvido. Exige finance_setup: editar.',
    response: { 200: ok('{ configuredAt }'), 400: E400, 401: E401, 403: E403, 502: E502, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

type Permission = 'workspace:data:read' | 'workspace:data:write';

function sessionOf(request: FastifyRequest, permission: Permission): { scope: FinanceScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

function accessFirst(resource: 'finance_receivables' | 'finance_setup', action: 'approve' | 'edit', permission: Permission) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    // Dinheiro que entrou sem título não tem dono: "só os seus" não alcança.
    await (resource === 'finance_receivables' ? requireCompanyWideAccess : requireAccess)(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

async function collectPayload(payload: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of payload) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > PAYMENT_WEBHOOK_MAX_BYTES) throw new PaymentWebhookError('PAYMENT_WEBHOOK_PAYLOAD_TOO_LARGE');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function headerRecord(request: FastifyRequest): Record<string, string | undefined> {
  const headers: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(request.headers)) headers[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  return headers;
}

export function paymentWebhookRouterEnv(app: FastifyInstance): PaymentRouterEnv {
  const config = app.config;
  const partnerWebhookSecret = config.get('PARTNER_WEBHOOK_SECRET');
  return {
    NODE_ENV: config.get('NODE_ENV'),
    APP_PUBLIC_URL: config.get('APP_PUBLIC_URL'),
    PAYMENT_PIX_PROVIDER: config.get('PAYMENT_PIX_PROVIDER'),
    PIX_SIMULATOR_URL: config.get('PIX_SIMULATOR_URL'),
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(partnerWebhookSecret ? { PARTNER_WEBHOOK_SECRET: partnerWebhookSecret } : {}),
    PAYMENT_CARD_PROVIDER: config.get('PAYMENT_CARD_PROVIDER'),
    STRIPE_SECRET_KEY: config.get('STRIPE_SECRET_KEY'),
    STRIPE_CONNECT_WEBHOOK_SECRET: config.get('STRIPE_CONNECT_WEBHOOK_SECRET'),
    STRIPE_CARD_SIMULATOR_URL: config.get('STRIPE_CARD_SIMULATOR_URL'),
  };
}

const noop = async () => undefined;

/**
 * Adaptadores do webhook: os da empresa pelo roteador da E1 (credencial cifrada dela) e os da plataforma
 * para verificar sem empresa — Stripe com o segredo do endpoint de Connect (aceita qualquer conta
 * conectada) e o parceiro com o token da plataforma (PARTNER_WEBHOOK_SECRET; no simulador, o dele). O Pix
 * não tem verificação de plataforma (sempre pela empresa do token).
 */
export function routerWebhookProviders(env: PaymentRouterEnv, router: PaymentProviderRouter): PaymentWebhookProviders {
  return {
    async forCompany(scope, key): Promise<WebhookProviderHandle | null> {
      try {
        const resolved = await router.resolveByKey(scope, key);
        return { provider: resolved.provider, release: resolved.release };
      } catch (error) {
        if (error instanceof PaymentProviderError && error.code === 'PAYMENT_PROVIDER_NOT_CONFIGURED') return null;
        throw error;
      }
    },
    async forPlatform(key): Promise<WebhookProviderHandle | null> {
      if (key === 'stripe') {
        const adapter = createStripeCardLinkAdapter(env, { connectedAccountId: undefined });
        return adapter ? { provider: adapter, release: noop } : null;
      }
      if (key === 'parceiro_asaas') {
        if (env.PAYMENT_BOLETO_PROVIDER === 'none') return null;
        if (env.PAYMENT_BOLETO_PROVIDER === 'simulador') {
          const adapter = createPartnerPaymentProvider(env, undefined, 'boleto');
          return adapter ? { provider: adapter, release: noop } : null;
        }
        // Só verifica o token (nenhuma chamada ao parceiro com esta instância): a chave não é usada.
        const adapter = new AsaasAdapter({ baseUrl: env.PARTNER_API_BASE_URL ?? ASAAS_DEFAULT_BASE_URL, network: 'public', apiKey: 'somente-verificacao-de-aviso',
          webhookToken: env.PARTNER_WEBHOOK_SECRET ?? '' });
        return { provider: adapter, release: noop };
      }
      return null;
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Rotas
 * ---------------------------------------------------------------------------------------------- */

export async function registerPaymentWebhookRoutes(app: FastifyInstance, dependencies: PaymentWebhooksPluginDependencies = {}): Promise<void> {
  const config = app.hasDecorator('config') ? app.config : undefined;
  const backend = dependencies.backend ?? (() => {
    const repository = new DrizzlePaymentWebhookRepository() as PaymentWebhookRepository<unknown>;
    return { repository, owners: new DrizzlePaymentWebhookOwners(app.database), transaction: (scope: FinanceScope, work: (tx: unknown) => Promise<unknown>) => app.database.withTenantScope(scope, work) };
  })() as NonNullable<PaymentWebhooksPluginDependencies['backend']>;
  const events = dependencies.events ?? new DrizzleWebhookEventsRepository(app.database);
  const ledgerOf = dependencies.ledger ?? ((audit: FinanceLedgerAuditWriter<unknown>) => ledgerSettlementPort<DatabaseTransaction>({
    service: new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: audit as FinanceLedgerAuditWriter<DatabaseTransaction> })),
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
  }) as unknown as SettlementPort<unknown>);
  const providers = dependencies.providers ?? (() => {
    const env = paymentWebhookRouterEnv(app);
    const connections = dependencies.connections
      ?? (app.hasDecorator('integrationConnections') ? integrationPaymentConnections(app.integrationConnections) : NO_PAYMENT_CONNECTIONS);
    return routerWebhookProviders(env, dependencies.router ?? createPaymentProviderRouter({ env, connections }));
  })();
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const publicBaseUrl = dependencies.publicBaseUrl ?? config?.get('APP_PUBLIC_URL');
  const simulatorRoute = dependencies.simulatorRoute
    ?? (config !== undefined && config.get('NODE_ENV') !== 'production' && config.get('PAYMENT_BOLETO_PROVIDER') === 'simulador');

  /** Grava como sistema (`sistema:cobranca`) ou como a pessoa da sessão, na transação da mudança. */
  const recorder = (request: FastifyRequest) => async (event: AuditEvent, tx: unknown) => {
    const target = sink();
    if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(target, request, event, tx as DatabaseTransaction | undefined);
  };

  const serviceFor = (request: FastifyRequest) => {
    const record = recorder(request);
    const ledger = ledgerOf(async (event, tx, actor) => {
      await record(actor.access === 'system' ? { ...event, actorKind: 'system', actorId: actor.actorId } : event, tx);
    });
    return new PaymentWebhookService<unknown>({
      repository: backend.repository, owners: backend.owners, transaction: (scope, work) => backend.transaction(scope, work), events, ledger, providers,
      audit: record, simulatorRoute, logger: app.log,
      ...(dependencies.mandates ? { mandates: dependencies.mandates } : {}),
      ...(dependencies.executions ? { executions: dependencies.executions } : {}),
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });
  };

  // Rotas públicas: corpo cru (com teto) só neste contexto — a assinatura é sobre os bytes recebidos.
  await app.register(async (scoped) => {
    scoped.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: PAYMENT_WEBHOOK_MAX_BYTES }, (_request, body, done) => done(null, body));
    scoped.removeContentTypeParser('application/json');
    scoped.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: PAYMENT_WEBHOOK_MAX_BYTES }, (_request, body, done) => done(null, body));
    const options = {
      bodyLimit: PAYMENT_WEBHOOK_MAX_BYTES,
      config: { rateLimit: { max: 600, timeWindow: '1 minute' } },
      preParsing: async (request: FastifyRequest, _reply: unknown, payload: AsyncIterable<Buffer | string>) => {
        const rawBody = await collectPayload(payload);
        (request as FastifyRequest & { rawBody?: Buffer }).rawBody = rawBody;
        return Readable.from(rawBody);
      },
    };
    const rawOf = (request: FastifyRequest) => (request as FastifyRequest & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);

    scoped.post('/api/webhooks/payments/:provider', { schema: schemas.payments, ...options }, async (request) => {
      const { provider } = providerParams.parse(request.params);
      const result = await serviceFor(request).handle(provider, rawOf(request), headerRecord(request));
      return successResponse({ received: true, status: result.status }, request.id);
    });

    const pixHandler = async (request: FastifyRequest) => {
      const parsed = pixParams.safeParse(request.params);
      if (!parsed.success) throw new PaymentWebhookError('PAYMENT_WEBHOOK_NOT_FOUND');
      const result = await serviceFor(request).handlePix(parsed.data.hookToken, rawOf(request), headerRecord(request));
      return successResponse({ received: true, status: result.status }, request.id);
    };
    scoped.post('/api/webhooks/pix/:hookToken', { schema: schemas.pix, ...options }, pixHandler);
    scoped.post('/api/webhooks/pix/:hookToken/:kind', { schema: schemas.pix, ...options }, pixHandler);
  });

  const writeConfig = { rateLimit: { max: 60, timeWindow: '1 minute' } };

  app.get('/api/finance/unapplied-payments', { schema: schemas.list, preValidation: accessFirst('finance_receivables', 'approve', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const service = serviceFor(request);
    return successResponse(await service.listUnapplied(session.scope, { page: query.page, pageSize: query.pageSize, ...(query.status ? { status: query.status } : {}) }), request.id);
  });

  app.post('/api/finance/unapplied-payments/:id/resolve', { schema: schemas.resolve, config: writeConfig,
    preValidation: accessFirst('finance_receivables', 'approve', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = resolveBody.parse(request.body);
    const hook = auditHook(request, sink());
    const access = await effectiveAccess(request);
    const unappliedPayment = await serviceFor(request).resolveUnapplied({
      actorId: session.actorId, access,
      audit: async (event, tx) => {
        if (!sink()) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], tx as Parameters<typeof hook>[1]);
      },
    }, session.scope, id, { resolution: body.resolution, ...(body.installmentId ? { installmentId: body.installmentId } : {}), ...(body.note ? { note: body.note } : {}) });
    return successResponse({ unappliedPayment }, request.id);
  });

  /** Quem pediu, com a trilha da requisição (sem trilha registrada, nada é feito). */
  const personOf = (request: FastifyRequest, actorId: string) => {
    const hook = auditHook(request, sink());
    return { actorId, audit: async (event: Parameters<typeof hook>[0][number], tx: unknown) => {
      if (!sink()) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], tx as Parameters<typeof hook>[1]);
    } };
  };

  app.get('/api/finance/payment-notices/stopped', { schema: schemas.stoppedNotices, preValidation: accessFirst('finance_receivables', 'approve', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const service = serviceFor(request);
    return successResponse({ items: await service.listStoppedNotices(session.scope), refunds: await service.listRefundNotices(session.scope) }, request.id);
  });

  app.post('/api/finance/payment-notices/:chargeId/retry', { schema: schemas.retryNotice, config: writeConfig,
    preValidation: accessFirst('finance_receivables', 'approve', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { chargeId } = noticeParams.parse(request.params ?? {});
    emptyBody.parse(request.body ?? undefined);
    return successResponse(await serviceFor(request).retryStoppedNotice(personOf(request, session.actorId), session.scope, chargeId), request.id);
  });

  app.post('/api/finance/refund-notices/:noticeId/retry', { schema: schemas.retryRefund, config: writeConfig,
    preValidation: accessFirst('finance_receivables', 'approve', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { noticeId } = refundParams.parse(request.params ?? {});
    const checked = refundRetryBody.parse(request.body ?? undefined)?.checked === true;
    return successResponse(await serviceFor(request).retryRefundNotice(personOf(request, session.actorId), session.scope, noticeId, { checked }), request.id);
  });

  app.post('/api/finance/pix/webhook', { schema: schemas.pixSetup, config: writeConfig,
    preValidation: accessFirst('finance_setup', 'edit', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    emptyBody.parse(request.body ?? undefined);
    if (!publicBaseUrl) throw new Error('PAYMENT_WEBHOOK_PUBLIC_URL_REQUIRED');
    const hook = auditHook(request, sink());
    const result = await serviceFor(request).configurePixWebhook({
      actorId: session.actorId,
      audit: async (event, tx) => {
        if (!sink()) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], tx as Parameters<typeof hook>[1]);
      },
    }, session.scope, publicBaseUrl);
    return successResponse(result, request.id);
  });
}

export { PAYMENT_WEBHOOK_SYSTEM_ACTOR };
