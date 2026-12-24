import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import {
  BankConnectionError,
  BankConnectionsService,
  DrizzleBankConnectionsRepository,
  bankConnectionView,
  connectStateKey,
} from '../banking/connections/index.js';
import { BankingProviderError, OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET, createBankingProvider } from '../banking/open-finance/index.js';
import { DrizzleStatementsRepository, StatementImportService } from '../banking/statements/index.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/index.js';
import type { BankConnectionScope, BankConnectionsActor, BankConnectionsRepository } from '../banking/connections/index.js';
import type { BankingProvider, OpenFinanceEnv } from '../banking/open-finance/index.js';
import type { StatementHooks, StatementsRepository } from '../banking/statements/index.js';
import type { WebhookEventsRepository } from '../integrations/webhook-events/index.js';

/**
 * F3-D3: conexões de Open Finance da empresa.
 *   GET    /api/finance/bank-connections                → { items: BankConnectionView[] }          contas bancárias: ver
 *   POST   /api/finance/bank-connections                { institutionId?, holder? } → 201 { connectionId, url, expiresAt }   contas: criar
 *   POST   /api/finance/bank-connections/callback       { state, code } → { connectionId, accounts, redirectTo }             contas: criar
 *   POST   /api/finance/bank-connections/:id/accounts   { links: [{ providerAccountId, bankAccountId | "nova" }] }          contas: editar
 *   POST   /api/finance/bank-connections/:id/sync       { from? } → { inserted, duplicates, probableDuplicates }            conciliação: criar
 *   DELETE /api/finance/bank-connections/:id            revoga (no provedor e aqui) → { revoked: true }                     contas: excluir
 * Pipeline: sessão → empresa da sessão → RBAC → perfil (preValidation, ANTES do corpo) → zod → serviço
 * (transação no escopo da empresa, auditoria na mesma transação).
 *
 * O retorno do banco é POST com sessão (como o OAuth do Google já existente): o banco devolve para a
 * TELA (OPEN_FINANCE_REDIRECT_URL, padrão `<APP_PUBLIC_URL>/dashboard/bancos/retorno`), que chama esta
 * rota com o state e o code; o servidor confere que o state é da empresa e da pessoa da sessão e devolve
 * `redirectTo: /dashboard/bancos?conexao=<id>`. Um GET com efeito colateral, sem sessão, deixaria um
 * terceiro ligar o banco da vítima na empresa dele.
 *
 * ESCOPO DE CONTA do perfil (falha fechada): quem vê só algumas contas vê/age só nas conexões cujas
 * contas ligadas estão TODAS no escopo; conta fora do escopo → 404; "nova" exige ver todas as contas e
 * contas bancárias: criar.
 * Junção: `app.ts` chama `registerBankingConnectionsRoutes(app, bankingConnections)` e
 * `registerOpenFinanceWebhookRoutes(app, bankingConnections)` depois do banco, do controle de acesso e
 * da trilha.
 */
export type BankingConnectionsPluginDependencies = {
  /** Sem ele: Postgres (`app.database`, RLS por empresa). App de teste: `InMemoryBankConnectionsRepository`. */
  repository?: BankConnectionsRepository<unknown>;
  /** Extrato onde a sincronização grava (padrão: Postgres). */
  statementsRepository?: StatementsRepository<unknown>;
  onNewTransactions?: StatementHooks<unknown>['onNewTransactions'];
  /** Provedor; `null` = não configurado (503). Sem ele: pelo ambiente (OPEN_FINANCE_PROVIDER). */
  provider?: BankingProvider | null;
  /** Segredo do state (padrão: JWT_SECRET; a chave é derivada por HKDF). */
  stateSecret?: string;
  /** Para onde o banco devolve (padrão: OPEN_FINANCE_REDIRECT_URL ou `<APP_PUBLIC_URL>/dashboard/bancos/retorno`). */
  redirectUrl?: string | null;
  audit?: AuditSink;
  now?: () => Date;
  /** Eventos de aviso (padrão: Postgres). */
  webhookEvents?: WebhookEventsRepository;
  /** Segredo do token do caminho do aviso (padrão: OPEN_FINANCE_WEBHOOK_SECRET; simulador sem ele usa o do simulador). */
  webhookSecret?: string | null;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const companyQuerySchema = z.object({ companyId: z.string().trim().min(1).max(200).optional() }).strict();
const idParamsSchema = z.object({ id: z.string().max(100) }).strict();
const startSchema = z.object({
  institutionId: z.string().trim().min(1).max(100).optional(),
  holder: z.object({
    cpf: z.string().trim().regex(/^\d{3}\.?\d{3}\.?\d{3}-?\d{2}$/u, 'CPF com 11 dígitos.'),
    cnpj: z.string().trim().regex(/^\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}$/u, 'CNPJ com 14 dígitos.').nullable().optional(),
  }).strict().optional(),
}).strict();
const callbackSchema = z.object({ state: z.string().min(8).max(1024), code: z.string().trim().min(1).max(512) }).strict();
const linksSchema = z.object({
  links: z.array(z.object({
    providerAccountId: z.string().trim().min(1).max(255),
    bankAccountId: z.union([z.literal('nova'), z.string().uuid()]),
  }).strict()).min(1).max(50),
}).strict();
const syncSchema = z.object({ from: z.string().regex(DATE, 'Use AAAA-MM-DD.').optional() }).strict();

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

function sessionScope(request: FastifyRequest, permission: DataPermission): BankConnectionScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

/** Sessão, empresa, RBAC e o perfil ANTES de ler o corpo. */
function accessFirst(resource: AccessResource, action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Contas que o perfil vê: dono e escopo `all` → todas; lista → só ela; malformado → nenhuma. */
export function visibleBankAccounts(access: EffectiveAccess): 'all' | string[] {
  if (access.isOwner === true) return 'all';
  const ids = access.scopes?.bankAccountIds;
  if (ids === 'all') return 'all';
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/** Conexão visível: todas as contas LIGADAS no escopo do perfil (sem conta ligada ainda: visível a quem pode ver contas). */
export function connectionVisible(connection: { accounts: ReadonlyArray<{ bankAccountId: string }> }, visible: 'all' | readonly string[]): boolean {
  if (visible === 'all') return true;
  return connection.accounts.every((account) => visible.includes(account.bankAccountId));
}

/** Erro do provedor com a mensagem (pt-BR, sem segredo) exposta também nos 5xx. */
class ExposedBankingError extends Error {
  readonly expose = true;

  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'BankingProviderError';
  }
}

export function exposeBankingErrors<T>(work: () => Promise<T>): Promise<T> {
  return work().catch((error: unknown) => {
    if (error instanceof BankingProviderError) throw new ExposedBankingError(error.code, error.message, error.statusCode);
    throw error;
  });
}

function envOf(app: FastifyInstance): (OpenFinanceEnv & { APP_PUBLIC_URL?: string; JWT_SECRET?: string }) | undefined {
  return app.hasDecorator('config') ? (app.config.env as unknown as OpenFinanceEnv & { APP_PUBLIC_URL?: string; JWT_SECRET?: string }) : undefined;
}

function realSecret(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length >= 16 && !/placeholder|replace-with/iu.test(value);
}

/** Provedor, serviço e segredos com os padrões do ambiente (compartilhado com o plugin do aviso). */
export function bankConnectionsRuntime(app: FastifyInstance, dependencies: BankingConnectionsPluginDependencies): {
  service: BankConnectionsService<unknown>;
  repository: BankConnectionsRepository<unknown>;
  provider: () => BankingProvider | null;
  webhookSecret: () => string | null;
} {
  const env = envOf(app);
  const repository = dependencies.repository ?? (new DrizzleBankConnectionsRepository(app.database) as BankConnectionsRepository<unknown>);
  const statementsRepository = dependencies.statementsRepository ?? (new DrizzleStatementsRepository(app.database) as StatementsRepository<unknown>);
  let cached: { provider: BankingProvider | null } | undefined;
  const provider = (): BankingProvider | null => {
    if (dependencies.provider !== undefined) return dependencies.provider;
    if (!cached) cached = { provider: env ? createBankingProvider(env) : null };
    return cached.provider;
  };
  const stateSecret = dependencies.stateSecret ?? env?.JWT_SECRET;
  if (!stateSecret) throw new Error('BANK_CONNECTIONS_STATE_SECRET_REQUIRED');
  const redirectUrl = dependencies.redirectUrl !== undefined
    ? dependencies.redirectUrl
    : env?.OPEN_FINANCE_REDIRECT_URL ?? (env?.APP_PUBLIC_URL ? `${env.APP_PUBLIC_URL.replace(/\/+$/u, '')}/dashboard/bancos/retorno` : null);
  const service = new BankConnectionsService<unknown>({
    repository,
    statements: new StatementImportService<unknown>(statementsRepository, dependencies.onNewTransactions ? { onNewTransactions: dependencies.onNewTransactions } : {}),
    provider,
    stateKey: connectStateKey(stateSecret),
    redirectUrl,
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const webhookSecret = (): string | null => {
    if (dependencies.webhookSecret !== undefined) return dependencies.webhookSecret;
    if (realSecret(env?.OPEN_FINANCE_WEBHOOK_SECRET)) return env!.OPEN_FINANCE_WEBHOOK_SECRET!;
    return provider()?.id === 'simulador' ? OPEN_FINANCE_SIMULATOR_DEFAULT_WEBHOOK_SECRET : null;
  };
  return { service, repository, provider, webhookSecret };
}

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${description} (HTTP ${status}).`,
    type: 'object',
    additionalProperties: true,
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Corpo ou parâmetros inválidos');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'CONNECT_STATE_INVALID', 'BANK_CONNECTION_SESSION_MISMATCH', 'BANK_CONNECTION_NEW_ACCOUNT_SCOPE'], 'Perfil sem a ação; retorno do banco de outra empresa, de outra pessoa, vencido ou adulterado; conta nova sem ver todas as contas');
const E404 = errorEnvelope(404, ['BANK_CONNECTION_NOT_FOUND', 'FINANCE_BANK_ACCOUNT_NOT_FOUND'], 'Conexão ou conta inexistente, de outra empresa ou fora do escopo de contas do perfil');
const E409 = errorEnvelope(409, ['BANK_CONNECTION_ALREADY_LINKED', 'BANK_CONNECTION_ACCOUNT_IN_USE', 'BANK_CONNECTION_NOT_ACTIVE', 'BANK_ACCOUNT_INACTIVE', 'BANKING_CONSENT_EXPIRED'], 'Autorização já ligada, conta já ligada a outra conexão, conexão não ativa ou consentimento vencido (reconecte)');
const E422 = errorEnvelope(422, ['BANK_CONNECTION_ACCOUNT_UNKNOWN', 'BANKING_INVALID_REQUEST', 'STATEMENT_PROVIDER_LINE_INVALID'], 'Conta que não veio da autorização, pedido que o provedor recusaria (instituição/CPF), linha inválida do provedor');
const E502 = errorEnvelope(502, ['BANKING_AUTH', 'BANKING_INVALID_RESPONSE'], 'O provedor recusou a credencial do DZ23 ou respondeu fora do formato');
const E503 = errorEnvelope(503, ['BANKING_NOT_CONFIGURED', 'BANKING_UNAVAILABLE', 'BANK_CONNECTION_REDIRECT_NOT_CONFIGURED', 'AUDIT_WRITE_FAILED'], 'Open Finance pronto, aguardando credencial; provedor fora do ar; auditoria não gravou (nada gravado)');
const E504 = errorEnvelope(504, ['BANKING_TIMEOUT'], 'O banco não respondeu em 10 segundos');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID da conexão' } } } as const;

export async function registerBankingConnectionsRoutes(app: FastifyInstance, dependencies: BankingConnectionsPluginDependencies = {}): Promise<void> {
  const { service } = bankConnectionsRuntime(app, dependencies);
  const now = dependencies.now ?? (() => new Date());
  const sink = (): AuditSink | undefined => dependencies.audit ?? auditSinkOf(app);
  const actorOf = (request: FastifyRequest): BankConnectionsActor<unknown> => ({
    actorId: requireAuthentication(request).id,
    audit: async (event, tx) => {
      const target = sink();
      if (!target) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      const repositoryTx = tx as Parameters<typeof recordAuditMaybeInForeignTransaction>[3];
      await recordAuditMaybeInForeignTransaction(target, request, event, repositoryTx);
    },
  });
  /** Conexão da empresa e no escopo de contas do perfil; senão 404 (mesma resposta das duas). */
  const requireVisible = async (scope: BankConnectionScope, visible: 'all' | string[], id: string): Promise<void> => {
    const connection = await service.get(scope, id);
    if (!connectionVisible(connection, visible)) throw new BankConnectionError('BANK_CONNECTION_NOT_FOUND');
  };

  app.get('/api/finance/bank-connections', {
    schema: {
      tags, security,
      summary: 'Conexões de Open Finance da empresa (situação, última atualização e próxima ação)',
      description: 'Só as conexões cujas contas ligadas estão no escopo de contas do perfil. Sem nonce, cursor nem id do item no provedor. Exige contas bancárias: ver.',
      response: { 200: ok('{ items: BankConnectionView[] }'), 401: E401, 403: E403 }, ...documentQuery(companyQuerySchema),
    },
    preValidation: accessFirst('bank_accounts', 'view'),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:read');
    companyQuerySchema.parse(queryObject(request));
    const visible = visibleBankAccounts(await effectiveAccess(request));
    const items = (await service.list(scope)).filter((item) => connectionVisible(item, visible));
    return successResponse({ items }, request.id);
  });

  app.post('/api/finance/bank-connections', {
    schema: {
      tags, security,
      summary: 'Começa a conexão de um banco pelo Open Finance (devolve o link do banco, válido por 10 minutos)',
      description: '{ institutionId?, holder?: { cpf, cnpj? } } (a Polp exige a instituição e o titular; o CPF/CNPJ vai só ao provedor, não fica no DZ23). O state do link amarra a empresa e a pessoa da sessão. Exige contas bancárias: criar.',
      response: { 201: ok('{ connectionId, url, expiresAt }'), 400: E400, 401: E401, 403: E403, 422: E422, 502: E502, 503: E503, 504: E504 },
    },
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    preValidation: accessFirst('bank_accounts', 'create'),
  }, async (request, reply) => {
    const scope = sessionScope(request, 'workspace:data:write');
    companyQuerySchema.parse(queryObject(request));
    const body = startSchema.parse(request.body ?? {});
    const started = await exposeBankingErrors(() => service.start(actorOf(request), scope, {
      ...(body.institutionId ? { institutionId: body.institutionId } : {}),
      ...(body.holder ? { holder: { cpf: body.holder.cpf, cnpj: body.holder.cnpj ?? null } } : {}),
    }));
    return reply.status(201).send(successResponse(started, request.id));
  });

  app.post('/api/finance/bank-connections/callback', {
    schema: {
      tags, security,
      summary: 'Retorno do banco: conclui a conexão com o state e o código',
      description: 'A empresa e a pessoa vêm do state (assinado, 10 minutos, uso único); a sessão precisa ser a mesma pessoa na mesma empresa, senão 403 e nada é ligado. Devolve as contas que o banco liberou e redirectTo (/dashboard/bancos?conexao=<id>). Exige contas bancárias: criar.',
      response: { 200: ok('{ connectionId, accounts, redirectTo }'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 502: E502, 503: E503, 504: E504 },
    },
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    preValidation: accessFirst('bank_accounts', 'create'),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:write');
    const body = callbackSchema.parse(request.body ?? {});
    const result = await exposeBankingErrors(() => service.complete(actorOf(request), scope, body));
    return successResponse({ ...result, redirectTo: `/dashboard/bancos?conexao=${result.connectionId}` }, request.id);
  });

  app.post('/api/finance/bank-connections/:id/accounts', {
    schema: {
      tags, security, params,
      summary: 'Liga cada conta do banco a uma conta do DZ23 (existente ou "nova")',
      description: '{ links: [{ providerAccountId, bankAccountId: uuid | "nova" }] }. Conta existente: da empresa, ativa e no escopo do perfil (senão 404). "nova" cria a conta no cadastro e exige contas bancárias: criar e ver todas as contas. Uma conta do DZ23 recebe extrato de uma conexão só (409). Exige contas bancárias: editar.',
      response: { 200: ok('BankConnectionView'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
    },
    preValidation: accessFirst('bank_accounts', 'edit'),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const body = linksSchema.parse(request.body ?? {});
    const access = await effectiveAccess(request);
    const visible = visibleBankAccounts(access);
    await requireVisible(scope, visible, id);
    const canCreateAccounts = decideAccess(request.actor?.id ?? '', access, { resource: 'bank_accounts', action: 'create' }).allowed;
    const view = await service.linkAccounts(actorOf(request), scope, { connectionId: id, links: body.links, visibleAccounts: visible, canCreateAccounts });
    return successResponse(view, request.id);
  });

  app.post('/api/finance/bank-connections/:id/sync', {
    schema: {
      tags, security, params,
      summary: 'Atualiza agora o extrato das contas ligadas (incremental, sem duplicar)',
      description: '{ from? (AAAA-MM-DD) }. Sem from: desde a última atualização (menos 3 dias). Consentimento vencido → 409 BANKING_CONSENT_EXPIRED e a conexão fica "expirada" ("Reconecte o banco"). Exige conciliação: criar.',
      response: { 200: ok('{ inserted, duplicates, probableDuplicates }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 502: E502, 503: E503, 504: E504 },
    },
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    preValidation: accessFirst('reconciliation', 'create'),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    const body = syncSchema.parse(request.body ?? {});
    await requireVisible(scope, visibleBankAccounts(await effectiveAccess(request)), id);
    const result = await exposeBankingErrors(() => service.sync(scope, id, { actor: actorOf(request), ...(body.from ? { from: body.from } : {}) }));
    return successResponse(result, request.id);
  });

  app.delete('/api/finance/bank-connections/:id', {
    schema: {
      tags, security, params,
      summary: 'Revoga a conexão (no provedor e no DZ23); o extrato automático para',
      description: 'Guarda quem revogou e quando; desliga as contas (elas podem receber outra conexão). O extrato já importado fica. Exige contas bancárias: excluir.',
      response: { 200: ok('{ revoked: true, connection }'), 401: E401, 403: E403, 404: E404, 502: E502, 503: E503, 504: E504 },
    },
    preValidation: accessFirst('bank_accounts', 'delete'),
  }, async (request) => {
    const scope = sessionScope(request, 'workspace:data:write');
    const { id } = idParamsSchema.parse(request.params);
    await requireVisible(scope, visibleBankAccounts(await effectiveAccess(request)), id);
    await exposeBankingErrors(() => service.revoke(actorOf(request), scope, id));
    return successResponse({ revoked: true, connection: bankConnectionView(await service.get(scope, id), now()) }, request.id);
  });
}
