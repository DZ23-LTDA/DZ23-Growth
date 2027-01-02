import { z } from 'zod';

import { AccessContextError } from '../access-control/access.service.js';
import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { appBuyerNature } from '../fiscal/origins/buyer-nature.js';
import { liveSaleEmitter } from '../fiscal/origins/sale-emitter.js';
import { postgresSalePricePort } from '../fiscal/origins/sale-price.js';
import { FiscalProfileService, postgresFiscalProfileBackend } from '../fiscal/profile/index.js';
import { NoopInventoryPort } from '../sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../sales/sales.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { SERVICE_ORDER_BILLING_ERROR_CODES, createServiceOrderBillingService, salesServiceBillingPort, serviceOrderBillingErrorStatus } from '../service-orders/billing/index.js';
import { SERVICE_ORDER_ERROR_CODES, createServiceOrderModule, postgresServiceOrderBackend, serviceOrderErrorStatus } from '../service-orders/index.js';
import { PUBLIC_BUYER_CODES } from '../../../shared/src/public-buyer.js';
import { PAYMENT_METHODS } from '../../../shared/src/sales.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { defaultFiscalPreviewService, postgresFiscalPreviewContext } from './fiscal-preview.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PublicBuyerCode } from '../../../shared/src/public-buyer.js';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { SalePricePort } from '../sales/sale-price.port.js';
import type { SalesStore } from '../sales/sales.service.js';
import type { SalesPluginDependencies } from './sales.js';
import type { ServiceOrderBillingErrorCode, ServiceOrderBillingOperationRulesPort, ServiceOrderBillingSalePort } from '../service-orders/billing/index.js';
import type { ServiceOrderBackend, ServiceOrderClock, ServiceOrderContext, ServiceOrderErrorCode } from '../service-orders/index.js';

/**
 * F5-E4: faturamento da ordem de serviço pela venda (`/api/service-orders/:id/billing...`).
 *
 *   GET  /api/service-orders/:id/billing/preview?installments=&intervalDays=&method=&firstDueDate=&fiscalOperationRuleId=
 *        service_orders: aprovar — prévia (linhas da venda, total da OS, parcelas do servidor, natureza da operação da peça
 *        `productFiscalOperation` com as regras de NF-e vigentes, previewHash; OS faturada traz a venda)
 *   POST /api/service-orders/:id/billing   { previewHash, idempotencyKey, paymentTerms?, fiscalOperationRuleId? }
 *        service_orders: aprovar — fatura: venda de origem ordem_servico confirmada (conta a receber da F3) com a natureza
 *        da operação escolhida, OS faturada; 201 (200 na repetição)
 *   F5-J2-FIX: as opções de natureza vêm na própria prévia (lidas no servidor pela porta das regras de operação da C2), então
 *   quem fatura NÃO precisa de `fiscal_setup: ver` para escolher; a lista é só id e nome das regras normais de NF-e.
 *
 * Ordem (padrão da F4): sessão (401) → empresa → RBAC `workspace:data:*` → perfil `service_orders: aprovar` (403 ACCESS_*) —
 * no `preValidation`, ANTES do corpo e de qualquer leitura — → zod (400) → serviço (unidade da sessão: o dono vê todas, os
 * outros as OS sem unidade e as das suas unidades, lista vazia = só sem unidade; "só os seus"; OS alheia, de outra empresa ou
 * inexistente → o mesmo 404). Trilha `service_orders.*` e `sales.*` na transação. Inventário: fragmento `f5-os-faturamento`.
 * Junção: `app.ts` chama `registerServiceOrderBillingRoutes(app, { sales: { ... as MESMAS portas de vendas ... } })` depois
 * de `registerServiceOrderExecutionRoutes`.
 */
export type ServiceOrderBillingPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: ServiceOrderBackend<unknown>;
  /** As MESMAS dependências de vendas ligadas em `registerSalesRoutes` (recebíveis do razão, comissões, estoque). */
  sales?: Pick<SalesPluginDependencies, 'receivables' | 'commissions'> & Partial<Pick<SalesPluginDependencies, 'inventory' | 'store' | 'lookups' | 'today' | 'price'>>;
  /** Troca a porta de vendas inteira (testes); sem ela, monta o `SalesService` sobre `sales`. */
  port?: ServiceOrderBillingSalePort<unknown>;
  clock?: ServiceOrderClock;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a escrita é recusada (503). */
  audit?: AuditSink;
  /**
   * F5-J2-FIX: regras de operação da C2 (natureza da operação da peça). Padrão: o `FiscalProfileService` sobre o Postgres
   * (`listOperationRules`, só leitura, fora da transação do faturamento).
   */
  operationRules?: ServiceOrderBillingOperationRulesPort;
};

class ServiceOrderBillingValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'VALIDATION_ERROR';
  readonly expose = true;

  constructor(readonly details: Record<string, unknown>) {
    super('Pedido fora do formato: confira os campos indicados em details.issues e tente de novo.');
    this.name = 'ServiceOrderBillingValidationError';
  }
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value ?? {});
  if (!result.success) {
    throw new ServiceOrderBillingValidationError({ issues: result.error.issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })) });
  }
  return result.data;
}

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
const KEY = z.string().regex(/^[A-Za-z0-9._:-]{16,128}$/u);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const METHOD = z.enum(PAYMENT_METHODS);
const idParams = z.object({ id: UUID }).strict();
const termsBody = z.object({
  installments: z.number().int().min(1).max(120).optional(), intervalDays: z.number().int().min(0).max(365).optional(), method: METHOD.optional(), firstDueDate: DATE.optional(),
}).strict();
const previewQuery = z.object({
  installments: z.coerce.number().int().min(1).max(120).optional(), intervalDays: z.coerce.number().int().min(0).max(365).optional(), method: METHOD.optional(),
  firstDueDate: DATE.optional(),
  // F5-J2-FIX: natureza da operação da peça (regra de operação normal de NF-e da empresa).
  fiscalOperationRuleId: UUID.optional(),
}).strict();
const billBody = z.object({
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u), idempotencyKey: KEY, paymentTerms: termsBody.optional(), fiscalOperationRuleId: UUID.optional(),
  acknowledgeFiscalBlock: z.object({ readinessHash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict().optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI: os erros de CADA operação (status pelo próprio código)
 * ---------------------------------------------------------------------------------------------- */

type AnyCode = ServiceOrderErrorCode | ServiceOrderBillingErrorCode | 'SALES_PARTY_NOT_FOUND' | 'SALES_PARTY_NOT_CUSTOMER' | 'SALES_ITEM_NOT_FOUND' | 'SALES_ITEM_INACTIVE'
  | 'CREDIT_LIMIT_EXCEEDED' | 'SALES_SERVICE_ORDER_ALREADY_BILLED' | 'SALES_TAX_UNKNOWN' | 'FISCAL_RULES_OUTDATED' | 'SALES_FISCAL_NOT_READY' | PublicBuyerCode;
const SALES_STATUS: Record<string, number> = {
  SALES_PARTY_NOT_FOUND: 422, SALES_PARTY_NOT_CUSTOMER: 422, SALES_ITEM_NOT_FOUND: 422, SALES_ITEM_INACTIVE: 422, CREDIT_LIMIT_EXCEEDED: 409, SALES_SERVICE_ORDER_ALREADY_BILLED: 409,
  SALES_TAX_UNKNOWN: 422, FISCAL_RULES_OUTDATED: 422, SALES_FISCAL_NOT_READY: 409, PUBLIC_BUYER_UNCONFIRMED: 422, PUBLIC_BUYER_UNSUPPORTED: 422,
};
const serviceOrderCodes = new Set<string>(SERVICE_ORDER_ERROR_CODES);
const billingCodes = new Set<string>(SERVICE_ORDER_BILLING_ERROR_CODES);

function statusOf(code: AnyCode): number {
  if (billingCodes.has(code)) return serviceOrderBillingErrorStatus(code as ServiceOrderBillingErrorCode);
  if (serviceOrderCodes.has(code)) return serviceOrderErrorStatus(code as ServiceOrderErrorCode);
  return SALES_STATUS[code] ?? 500;
}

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

const NOT_FOUND = 'Ordem de serviço não encontrada nesta empresa (ou fora dos seus, ou de unidade fora do seu alcance)';
const PREVIEW_CODES: readonly AnyCode[] = ['SERVICE_ORDER_NOT_FOUND', 'SERVICE_ORDER_ACCEPTANCE_REQUIRED', 'SERVICE_ORDER_NOT_BILLABLE', 'SERVICE_ORDER_BILLING_EMPTY',
  'SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT', 'SERVICE_ORDER_BILLING_TOTAL_MISMATCH', 'SERVICE_ORDER_BILLING_TERMS_INVALID', 'SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID', 'SALES_TAX_UNKNOWN', 'FISCAL_RULES_OUTDATED', ...PUBLIC_BUYER_CODES];
const BILL_CODES: readonly AnyCode[] = [...PREVIEW_CODES, 'SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED', 'SERVICE_ORDER_IDEMPOTENCY_KEY_INVALID', 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', 'SERVICE_ORDER_PREVIEW_STALE',
  'SERVICE_ORDER_CONCURRENT_UPDATE', 'SERVICE_ORDER_INVALID_TRANSITION', 'SALES_PARTY_NOT_FOUND', 'SALES_PARTY_NOT_CUSTOMER', 'SALES_ITEM_NOT_FOUND', 'SALES_ITEM_INACTIVE',
  'CREDIT_LIMIT_EXCEEDED', 'SALES_SERVICE_ORDER_ALREADY_BILLED', 'SALES_FISCAL_NOT_READY'];

/**
 * F5-J2D (triagem T2): o texto do 422 separa a prévia (a regra escolhida fora da lista) do faturar (também a regra ausente com
 * mais de uma candidata), porque a prévia nunca devolve SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED (devolve `required: true`).
 */
const PREVIEW_422 = 'Item sem catálogo, OS sem itens natureza da operação da peça (fiscalOperationRuleId) fora da lista de regras de NF-e vigentes, preço sem imposto que ainda não dá para calcular, ou cliente órgão público em venda da Reforma em diante';
const BILL_422 = 'Item sem catálogo, OS sem itens, cliente que não é cliente ativo em Vendas, natureza da operação da peça ausente (mais de uma regra de NF-e) ou fora da lista, preço sem imposto que ainda não dá para calcular, ou cliente órgão público em venda da Reforma em diante';

function responsesFor(codes: readonly AnyCode[], write: boolean) {
  const codesWith = (status: number) => codes.filter((code) => statusOf(code) === status);
  const response: Record<string, unknown> = {
    200: { description: 'Dados', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido fora do formato ou condição de pagamento inválida'),
    401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
      'O perfil de acesso não permite faturar ordens de serviço (aprovar), ou só as suas'),
    404: errorEnvelope(404, codesWith(404), NOT_FOUND),
    409: errorEnvelope(409, codesWith(409), 'OS fora de concluída, sem o aceite exigido, prévia desatualizada, chave usada com outro pedido, limite de crédito ou nota que não vai sair sem a ciência de quem fatura'),
    422: errorEnvelope(422, codesWith(422), write ? BILL_422 : PREVIEW_422),
  };
  if (write) {
    response[201] = { description: 'Faturada', type: 'object', additionalProperties: true };
    response[503] = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'Trilha fora do ar; nada foi gravado');
  }
  return response;
}

const schema = (summary: string, description: string, codes: readonly AnyCode[], write: boolean) =>
  ({ tags: ['Ordens de serviço'], security: [{ bearerAuth: [] }], summary, description, response: responsesFor(codes, write) });

/* ------------------------------------------------------------------------------------------------
 * Acesso: antes do corpo
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

function gate(permission: 'workspace:data:read' | 'workspace:data:write') {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    await requireAccess(request, { resource: 'service_orders', action: 'approve' });
  };
}

async function accessOf(request: FastifyRequest): Promise<EffectiveAccess | null> {
  try {
    return await request.server.access.forRequest(request);
  } catch (error) {
    if (!(error instanceof AccessContextError)) throw error;
    return null;
  }
}

/**
 * Recorte de quem age (o mesmo da E1/E3): o dono vê a empresa inteira; qualquer outra pessoa fica nas unidades da sessão —
 * SEMPRE a lista, mesmo vazia (`[]` = só as OS sem unidade). "Só os seus": toda concessão que dá a ação é só dos seus.
 */
function scopeFor(request: FastifyRequest, access: EffectiveAccess | null, resource: AccessResource, action: AccessAction): { ownOnly: boolean; unitIds: string[] | null } {
  const units = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  if (!access) return { ownOnly: true, unitIds: units };
  if (access.isOwner === true) return { ownOnly: false, unitIds: null };
  if (!decideAccess(request.actor?.id ?? '', access, { resource, action }).allowed) return { ownOnly: true, unitIds: units };
  const grants = access.grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
  return { ownOnly: grants.length === 0 || grants.every((grant) => grant.ownOnly === true), unitIds: units };
}

export async function registerServiceOrderBillingRoutes(app: FastifyInstance, dependencies: ServiceOrderBillingPluginDependencies): Promise<void> {
  if (!dependencies?.port && (!dependencies?.sales?.receivables || !dependencies.sales.commissions)) throw new Error('SERVICE_ORDER_BILLING_SALES_PORTS_REQUIRED');
  const clock = dependencies.clock ?? { now: () => new Date() };
  const backend = dependencies.backend ?? (postgresServiceOrderBackend(app.database) as ServiceOrderBackend<unknown>);
  const refuse = async () => { throw new Error('armazenamento não usado pelo faturamento da OS'); };
  const module = createServiceOrderModule<unknown>({
    backend, clock, storage: { putObject: refuse, deleteObject: refuse, createSignedDownloadUrl: refuse },
    logger: { warn: (payload, message) => app.log.warn(payload, message) },
  });
  const port = dependencies.port ?? (() => {
    const sales = dependencies.sales!;
    // R27: a mesma conta do preço da tela de Vendas; com `store` informado (app de teste), nenhuma.
    const price = sales.price
      ?? (sales.store ? undefined : postgresSalePricePort(app.database, defaultFiscalPreviewService(app, clock), postgresFiscalPreviewContext(app, clock), clock, liveSaleEmitter(() => app.fiscalProviders.router), appBuyerNature(app, clock)) as SalePricePort<unknown>);
    const service = new SalesService<unknown>({
      store: sales.store ?? (postgresSalesStore(app.database) as SalesStore<unknown>),
      lookups: sales.lookups ?? postgresSalesLookups(app.database),
      receivables: sales.receivables,
      commissions: sales.commissions,
      inventory: sales.inventory ?? new NoopInventoryPort(),
      ...(sales.today ? { today: sales.today } : {}),
      ...(price ? { price } : {}),
    });
    return salesServiceBillingPort<unknown>(service);
  })();
  const operationRules = dependencies.operationRules ?? (() => {
    const profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(app.database), clock });
    return { list: (scope, date) => profiles.listOperationRules(scope, date) } satisfies ServiceOrderBillingOperationRulesPort;
  })();
  const billing = createServiceOrderBillingService<unknown>({ module, sales: port, clock, operationRules });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, write: boolean): Promise<ServiceOrderContext> => {
    const session = sessionOf(request, write ? 'workspace:data:write' : 'workspace:data:read');
    const hook = auditHook(request, sink);
    const access = await accessOf(request);
    const { ownOnly, unitIds } = scopeFor(request, access, 'service_orders', 'approve');
    return {
      ...session.scope, actorId: session.actorId, requestId: request.id, ownOnly, unitIds,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        // Transação em memória (testes): a trilha grava direto; com o banco, na MESMA transação da mudança.
        const inMemory = (transaction as { inMemory?: unknown } | undefined)?.inMemory === true;
        await hook([event], (inMemory ? undefined : transaction) as Parameters<typeof hook>[1]);
      },
    };
  };

  app.get('/api/service-orders/:id/billing/preview', {
    schema: schema('Prévia do faturamento da ordem de serviço',
      'Linhas da venda (peça como produto; serviço e mão de obra como serviço), total igual ao da OS, parcelas calculadas no servidor e o previewHash a mandar no faturar. OS já faturada: billedSale traz a venda. '
        + 'Query (tudo opcional): installments (1–120), intervalDays (0–365), method (forma de pagamento), firstDueDate (AAAA-MM-DD), fiscalOperationRuleId (UUID da regra de operação de NF-e). '
        + 'Resposta inclui productFiscalOperation: null quando a OS não tem peça; senão { required (true quando há mais de uma regra de NF-e vigente: sem escolha, a NF-e da peça não sai), '
        + 'options: [{ id, name }], chosen: { id, name } | null }. Regra fora da lista → 422 SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID. '
        + 'Quando a nota tem valor diferente do preço ou não vai sair, vêm também agreedCents, taxesOnTopCents, taxes e fiscalBlock ({ readinessHash, reasons } ou null), e totalCents é o que o cliente paga; '
        + 'totalPending: true = o total ainda depende da natureza da peça ou de um cadastro. Preço sem imposto que não dá para calcular → 422 SALES_TAX_UNKNOWN.',
      PREVIEW_CODES, false),
    preValidation: gate('workspace:data:read'),
  }, async (request) => {
    const { id } = parse(idParams, request.params);
    const { fiscalOperationRuleId, ...terms } = parse(previewQuery, request.query);
    const ctx = await contextOf(request, false);
    return successResponse(await billing.preview(ctx, id, terms, { fiscalOperationRuleId }), request.id);
  });

  app.post('/api/service-orders/:id/billing', {
    schema: schema('Faturar a ordem de serviço',
      'Cria a venda de origem ordem_servico (confirmada: a conta a receber nasce no financeiro), sem baixar as peças de novo, e passa a OS para faturada. A nota sai pela venda. Prévia desatualizada → 409 SERVICE_ORDER_PREVIEW_STALE; faturar de novo devolve a mesma venda (200, replayed). '
        + 'Corpo: { previewHash (64 hex), idempotencyKey, paymentTerms? { installments?, intervalDays?, method?, firstDueDate? }, fiscalOperationRuleId? (UUID), acknowledgeFiscalBlock? { readinessHash } }. '
        + 'Nota que não vai sair, sem a ciência (fiscalBlock.readinessHash da prévia) → 409 SALES_FISCAL_NOT_READY. '
        + 'Natureza da operação da peça ausente com mais de uma regra de NF-e → 422 SERVICE_ORDER_BILLING_FISCAL_RULE_REQUIRED; fora da lista → 422 SERVICE_ORDER_BILLING_FISCAL_RULE_INVALID.',
      BILL_CODES, true),
    preValidation: gate('workspace:data:write'),
  }, async (request, reply) => {
    const { id } = parse(idParams, request.params);
    const body = parse(billBody, request.body);
    const ctx = await contextOf(request, true);
    const result = await billing.bill(ctx, id, body);
    reply.code(result.replayed ? 200 : 201);
    return successResponse(result, request.id);
  });
}
