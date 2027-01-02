import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireAnyAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { OFFLINE_SYNC_ERROR_CODES, OfflineSyncService, offlineSyncErrorStatus, postgresOfflineSyncBackend } from '../pos/offline-sync/index.js';
import { reprocessPendingSalesSync, syncSaleToSalesDomain } from '../pos/pos-sales-sync.js';
import { POS_PAYMENT_METHODS, SaleV2Service, legacyPosSaleOf } from '../pos/sales-v2/index.js';
import { cancelSaleInSalesDomain, createCommissionForSale } from '../routes/pos/pos-advanced.handlers.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { posSaleTaxesOf } from '../routes/pos/pos-sale-taxes.js';
import { canApproveCompanySales, canApproveSales } from '../sales/sales-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { licenseLostAtOf } from './license-gate.js';
import { companyBusinessUnitIds } from './pos-v2-sales.js';
import { reachWithOwnRecord } from '../parties/own-record-party.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { OfflineSyncBackend } from '../pos/offline-sync/index.js';
import type { PosSale } from '../pos/pos.types.js';
import type { PosSalesSyncAction } from '../pos/pos-sales-sync.js';
import type { SaleV2ActorContext, SaleV2Scope } from '../pos/sales-v2/index.js';

/**
 * F5-D6: API da venda offline do PDV (ADR-0008 §2.6–§2.10), tudo em centavos e milésimos inteiros.
 *
 *   POST /api/pos/v2/devices                          caixa: criar    registra o aparelho no terminal (só com a venda offline ligada)
 *   GET  /api/pos/v2/devices?terminalId=              caixa: ver      aparelhos do terminal e o último heartbeat
 *   POST /api/pos/v2/devices/:id/heartbeat            caixa: criar    pendências e venda mais antiga da fila (telemetria)
 *   POST /api/pos/v2/devices/:id/deactivate           caixa: aprovar (empresa inteira)  desativa o aparelho, com motivo
 *   POST /api/pos/v2/devices/:id/sales                caixa: criar    uma venda da fila (aceita | pendencia_estoque | recusada)
 *   GET  /api/pos/v2/offline-sales                    caixa: ver      pendências do caixa (o que chegou da fila)
 *   GET  /api/pos/v2/offline-sales/:id/resolve-preview caixa: editar ou excluir   prévias de "baixar agora" e "estornar"
 *   POST /api/pos/v2/offline-sales/:id/stock-now      caixa: editar   baixa a pendência pelo custo médio do momento
 *   POST /api/pos/v2/offline-sales/:id/reverse        caixa: excluir  estorna a venda pendente (cancelamento da D3)
 *   POST /api/pos/v2/offline-sales/:id/approve        vendas: aprovar (empresa inteira)  aprova a venda que ficou abaixo da alçada
 *   POST /api/pos/v2/offline-sales/:id/contest        vendas: aprovar (empresa inteira)  contesta, com motivo; a venda não muda
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) → módulo
 * PDV ligado — tudo no `preValidation`, antes do corpo e de qualquer leitura que revele existência — → zod (400; nenhum dado de
 * cartão e nenhuma cobrança TEF entram pelo corpo offline) → serviço numa transação da empresa, com a trilha na mesma transação.
 * Depois do COMMIT da venda nova: o espelho em Vendas (pendência gravada na transação; falha não desfaz a venda).
 *
 * Inventário de acesso: fragmento `f5-pdv-sincronizacao`. Junção: `app.ts` chama `registerPosSyncRoutes(app, posSync)` depois de
 * `registerPosV2SalesRoutes` (usa `app.access`, `app.auditTrail`, `app.pos` e `app.posSales`).
 */
export type PosSyncPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: OfflineSyncBackend<unknown>;
  audit?: AuditSink;
  requireModule?: (app: FastifyInstance, scope: SaleV2Scope) => Promise<void>;
  salesSync?: (request: FastifyRequest, scope: SaleV2Scope, sale: PosSale, action: PosSalesSyncAction, actorId: string) => Promise<boolean>;
  ownerBusinessUnitIds?: (scope: { tenantId: string; companyId: string }) => Promise<string[]>;
  /** Padrão: a assinatura da empresa (`LicenseService.generationAccess`). */
  accessUntil?: (input: { tenantId: string; companyId: string; now: Date }) => Promise<{ allowed: boolean; endsAt?: string }>;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: SaleV2Scope; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400; sem cartão, sem TEF, sem lote no corpo offline)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const CENTS = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ISO = z.string().datetime({ offset: true, message: 'Use data e hora ISO com fuso.' });
const offlineItem = z.object({
  productId: UUID, qtyMilli: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), unitPriceCents: CENTS, discountCents: CENTS.default(0),
  name: z.string().trim().min(1).max(300).optional(),
}).strict();
const offlinePayment = z.object({ method: z.enum(POS_PAYMENT_METHODS), amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), installments: z.number().int().min(1).max(120).optional() }).strict();
const offlineSaleBody = z.object({
  deviceId: UUID, clientSaleId: UUID, terminalId: UUID, shiftId: UUID,
  clientId: z.string().trim().min(1).max(160).optional(), vendor: z.string().trim().min(1).max(160).optional(), observations: z.string().max(2000).optional(),
  items: z.array(offlineItem).min(1).max(500), discountCents: CENTS.default(0), payments: z.array(offlinePayment).min(1).max(20), changeCents: CENTS.default(0),
  offline: z.object({ soldAt: ISO }).strict(),
}).strict();
const registerBody = z.object({ deviceId: UUID, terminalId: UUID }).strict();
const heartbeatBody = z.object({ terminalId: UUID, pendingCount: z.number().int().min(0).max(100_000), oldestSoldAt: ISO.nullable() }).strict();
const deactivateBody = z.object({ reason: z.string().max(500) }).strict();
const stockNowBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash da prévia.') }).strict();
const reverseBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash da prévia.'), reason: z.string().max(500) }).strict();
const approveBody = z.object({}).strict();
const contestBody = z.object({ reason: z.string().max(500) }).strict();
const idParams = z.object({ id: UUID }).strict();
const devicesQuery = z.object({ terminalId: UUID }).strict();
const listQuery = z.object({
  state: z.enum(['aceita', 'pendencia_estoque', 'recusada']).optional(), approval: z.enum(['pendente', 'aprovada', 'contestada']).optional(), unusual: z.enum(['true']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(), cursor: z.string().max(400).optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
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

const codesWith = (status: number) => OFFLINE_SYNC_ERROR_CODES.filter((code) => offlineSyncErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido; dado de cartão nunca é aceito)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED', ...codesWith(403)],
  'O perfil de acesso não permite a ação (ACCESS_ACTION_DENIED; venda do turno de outra pessoa ou desativar sem a empresa inteira: ACCESS_OWN_ONLY), quem vendeu tentou aprovar a própria venda ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, [...codesWith(404), 'POS_SALE_NOT_FOUND'], 'Aparelho, venda offline ou terminal não encontrado nesta empresa (ou de outro operador, para quem vê só os seus)');
const E409 = errorEnvelope(409, [...codesWith(409), 'POS_SALE_CONCURRENT_UPDATE', 'POS_FINALIZE_IN_PROGRESS', 'POS_SALE_PREVIEW_STALE', 'INVENTORY_INSUFFICIENT_STOCK',
  'INVENTORY_CONCURRENT_UPDATE', 'SALE_LOCKED_BY_FISCAL_DOCUMENT', 'POS_SHIFT_REQUIRED', 'POS_CASH_INSUFFICIENT'],
'Conflito: venda offline desligada, aparelho de outro terminal ou com fila, prévia velha, sem saldo para baixar agora, gravação ao mesmo tempo (o aparelho tenta de novo)');
const E422 = errorEnvelope(422, [...codesWith(422), 'POS_SALE_CANCEL_REASON_REQUIRED'], 'Regra (formato da venda offline, motivo)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422 };
const write = { 200: ok('Gravado (ou o mesmo de antes)'), 201: ok('Aparelho registrado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['PDV'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const doc = <R extends typeof read | typeof write>(summary: string, description: string, response: R, withParams = true) =>
  ({ tags, security, summary, description, response, ...(withParams ? { params } : {}) }) as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  // Unidades da sessão SEMPRE como lista (vazia = só registros sem unidade; nunca "sem filtro").
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  return { scope: { ...scope, businessUnitIds }, actorId: actor.id };
}

/** A ação vale só nos próprios turnos (todas as concessões que a dão são "só os seus" e não é o dono da empresa). */
function ownOnly(actorId: string, access: EffectiveAccess, actions: readonly AccessAction[]): boolean {
  return !actions.some((action) => decideAccess(actorId, access, { resource: 'pos', action, record: {} }).allowed);
}

type Gate = { resource?: 'pos' | 'sales'; actions: readonly AccessAction[]; permission: Permission; companyWide?: boolean };

export async function registerPosSyncRoutes(app: FastifyInstance, dependencies: PosSyncPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresOfflineSyncBackend(app.database) as OfflineSyncBackend<unknown>);
  const service = new OfflineSyncService<unknown>(backend, { taxes: posSaleTaxesOf(app), buyerRefusal: (scope, partyId, at) => app.posSales.buyerRefusal(scope, partyId, at), ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sales = new SaleV2Service<unknown>(backend.sales, { ...(dependencies.now ? { now: dependencies.now } : {}) });
  const sink = dependencies.audit ?? auditSinkOf(app);
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const accessOf = new WeakMap<FastifyRequest, { access: EffectiveAccess; gate: Gate }>();
  const ownerUnitsOf = new WeakMap<FastifyRequest, string[]>();
  const ownerBusinessUnitIds = dependencies.ownerBusinessUnitIds ?? ((scope: { tenantId: string; companyId: string }) => companyBusinessUnitIds(app.database, scope));

  const salesSync = dependencies.salesSync ?? (async (request: FastifyRequest, scope: SaleV2Scope, sale: PosSale, action: PosSalesSyncAction, actorId: string) => {
    const posScope = { tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: [...(scope.businessUnitIds ?? [])] };
    const deps = {
      store: app.pos,
      run: (target: PosSale, kind: PosSalesSyncAction) => (kind === 'espelhar'
        ? createCommissionForSale(request, app, posScope, target, actorId)
        : cancelSaleInSalesDomain(request, app, posScope, target, actorId)),
      log: { error: (payload: Record<string, unknown>, message: string) => app.log.error({ ...payload, requestId: request.id }, message) },
    };
    const done = await syncSaleToSalesDomain(deps, posScope, sale, action, actorId);
    if (done) await reprocessPendingSalesSync(deps, posScope, actorId);
    return done;
  });

  /** Barreiras antes do corpo: sessão → empresa → RBAC → perfil → módulo. */
  const accessFirst = (gate: Gate) => async (request: FastifyRequest) => {
    const session = sessionOf(request, gate.permission);
    const target = { resource: gate.resource ?? ('pos' as const), action: gate.actions[0]! };
    const access = gate.companyWide
      ? await requireCompanyWideAccess(request, target)
      : gate.actions.length > 1
        ? await requireAnyAccess(request, gate.actions.map((action) => ({ resource: 'pos' as const, action })))
        : await requireAccess(request, target);
    accessOf.set(request, { access, gate });
    await requireModule(app, session.scope);
    if (access.isOwner === true) ownerUnitsOf.set(request, await ownerBusinessUnitIds({ tenantId: session.scope.tenantId, companyId: session.scope.companyId }));
  };

  const contextOf = (request: FastifyRequest): SaleV2ActorContext => {
    const decided = accessOf.get(request);
    if (!decided) throw new Error('POS_OFFLINE_ACCESS_NOT_RESOLVED');
    const session = sessionOf(request, decided.gate.permission);
    // Só o DONO vê todas as unidades (mesmo sem vínculo); para os outros, a lista da sessão — SEMPRE lista, mesmo vazia.
    const ownerUnits = decided.access.isOwner === true ? ownerUnitsOf.get(request) : undefined;
    const scope = ownerUnits
      ? { ...session.scope, businessUnitIds: [...new Set([...(session.scope.businessUnitIds ?? []), ...ownerUnits])].sort() }
      : session.scope;
    const hook = auditHook(request, sink);
    return {
      ...session,
      scope,
      ownerOnly: decided.gate.companyWide ? false : ownOnly(session.actorId, decided.access, decided.gate.actions),
      foreignShift: 'not_found',
      canApproveDiscount: canApproveSales(session.actorId, decided.access),
      reachesParty: partyReach(session.actorId, decided.access, session.scope),
      canApproveCompanySales: canApproveCompanySales(session.actorId, decided.access),
      isOwner: decided.access.isOwner === true,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  /**
   * Espelho em Vendas depois do COMMIT: `espelhar` da venda nova; `cancelar` do estorno da pendência (FIX-O6 D-13: o cancelamento da
   * D3 só grava a pendência `cancelar`; quem a dispara é a rota). A falha fica na pendência gravada (não desfaz a venda nem o estorno).
   */
  const mirror = async (request: FastifyRequest, ctx: SaleV2ActorContext, saleId: string, action: PosSalesSyncAction): Promise<void> => {
    try {
      const sale = await sales.get(ctx, saleId);
      await salesSync(request, ctx.scope, legacyPosSaleOf(sale), action, ctx.actorId);
    } catch (error) {
      app.log.error({ err: error, requestId: request.id, saleId, action }, 'Espelho da venda offline do PDV em Vendas falhou depois do commit (pendência mantida)');
    }
  };

  /** SEG-13: até quando o aparelho vende sem internet. Cobrança fora do ar: sem resposta, e vale o que o aparelho já sabia. */
  const accessUntil = dependencies.accessUntil ?? ((input: { tenantId: string; companyId: string; now: Date }) => app.billing.licenses.generationAccess(input));
  const sellUntilOf = async (scope: SaleV2Scope, serverTime: string): Promise<{ sellUntil?: string | null }> => {
    try {
      const access = await accessUntil({ tenantId: scope.tenantId, companyId: scope.companyId, now: new Date(serverTime) });
      return { sellUntil: access.allowed ? access.endsAt ?? null : serverTime };
    } catch (error) {
      app.log.error({ err: error }, 'A assinatura não pôde ser lida no sinal do aparelho do caixa');
      return {};
    }
  };

  const view: Gate = { actions: ['view'], permission: 'workspace:data:read' };
  const create: Gate = { actions: ['create'], permission: 'workspace:data:write' };
  const edit: Gate = { actions: ['edit'], permission: 'workspace:data:write' };
  const remove: Gate = { actions: ['delete'], permission: 'workspace:data:write' };
  const resolvePreview: Gate = { actions: ['edit', 'delete'], permission: 'workspace:data:read' };
  const approve: Gate = { actions: ['approve'], permission: 'workspace:data:write', companyWide: true };
  const approveSale: Gate = { resource: 'sales', actions: ['approve'], permission: 'workspace:data:write', companyWide: true };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.post('/api/pos/v2/devices', {
    schema: doc('Registra o aparelho no terminal (venda offline)', 'Corpo { deviceId, terminalId }. Exige caixa: criar e a venda offline ligada na empresa (409 POS_OFFLINE_DISABLED). Trocar de terminal só com a fila vazia.', write, false),
    preValidation: accessFirst(create),
  }, async (request, reply) => {
    const body = registerBody.parse(request.body);
    const result = await service.registerDevice(contextOf(request), body);
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/pos/v2/devices', {
    schema: doc('Aparelhos do terminal', 'Query terminalId. Exige caixa: ver. Último heartbeat, pendências e a venda mais antiga da fila de cada aparelho.', read, false),
    preValidation: accessFirst(view),
  }, async (request) => {
    const { terminalId } = devicesQuery.parse(request.query ?? {});
    return successResponse({ devices: await service.listDevices(contextOf(request), terminalId) }, request.id);
  });

  app.post('/api/pos/v2/devices/:id/heartbeat', {
    schema: doc('Heartbeat do aparelho', 'Corpo { terminalId, pendingCount, oldestSoldAt }. Exige caixa: criar. Telemetria (sem trilha): a guarda do fechamento usa. Resposta { device, offlineSalesEnabled, serverTime, queueMaxCents, sellUntil? }: até quanto a fila pode somar e até quando o aparelho vende sem internet (nulo = a assinatura não tem fim marcado; já passou = sem assinatura em dia).', write),
    preValidation: accessFirst(create),
  }, async (request) => {
    const id = idOf(request);
    const body = heartbeatBody.parse(request.body);
    const ctx = contextOf(request);
    const beat = await service.heartbeat(ctx, id, body);
    return successResponse({ ...beat, ...(await sellUntilOf(ctx.scope, beat.serverTime)) }, request.id);
  });

  app.post('/api/pos/v2/devices/:id/deactivate', {
    schema: doc('Desativa o aparelho', 'Corpo { reason (10–500) }. Exige caixa: aprovar da empresa inteira. A venda offline do aparelho passa a ser recusada (guardada).', write),
    preValidation: accessFirst(approve),
  }, async (request) => {
    const id = idOf(request);
    const body = deactivateBody.parse(request.body);
    return successResponse({ device: await service.deactivateDevice(contextOf(request), id, body) }, request.id);
  });

  app.post('/api/pos/v2/devices/:id/sales', {
    schema: doc('Envia uma venda da fila offline',
      'Corpo { deviceId, clientSaleId, terminalId, shiftId, items: [{ productId, qtyMilli, unitPriceCents, discountCents, name? }], discountCents, payments: [{ method, amountCents }], changeCents, offline: { soldAt } }. '
      + 'Chave pos-v2:<deviceId>:<clientSaleId> (a mesma da venda online). Resposta { state: aceita | pendencia_estoque | recusada, saleId, replayed, conflicts, approval, reason? }. Abaixo da alçada de desconto da empresa a venda entra com approval { state: pendente, diffCents }. Cliente que é órgão público, ou que o cadastro não diz se é: a venda paga entra com o conflito comprador_publico ({ code, message, nextStep }). FIX-O14C (R3-B-04): venda já paga com clientId que não existe mais nesta empresa (excluído, de outra empresa ou texto livre) é aceita SEM cliente (client_id nulo; o texto digitado não é gravado) e conflicts ganha { kind: cliente_removido }, sem dado nenhum do cliente; a venda online com cliente inválido continua 422 POS_SALE_INVALID. Exige caixa: criar.', write),
    preValidation: accessFirst(create),
  }, async (request) => {
    const id = idOf(request);
    const body = offlineSaleBody.parse(request.body);
    const base = contextOf(request);
    // O cliente do orçamento do caixa que a pessoa fez continua na venda sem internet.
    const ctx: SaleV2ActorContext = base.reachesParty
      ? { ...base, reachesParty: await reachWithOwnRecord(dependencies.backend ? undefined : app.database, base.reachesParty, { from: 'orcamento_do_caixa', scope: base.scope, actorId: base.actorId, partyId: body.clientId }) }
      : base;
    const result = await service.submit(ctx, id, body, { accessLostAt: licenseLostAtOf(request) });
    if (result.saleId && !result.replayed) await mirror(request, ctx, result.saleId, 'espelhar');
    return successResponse({ result }, request.id);
  });

  app.get('/api/pos/v2/offline-sales', {
    schema: doc('Pendências do caixa (vendas que chegaram da fila offline)', 'Query state?, approval? (pendente | aprovada | contestada), unusual? (true: só as fora do normal dos últimos 7 dias, para quem aprova as vendas da empresa inteira), limit (1–200), cursor. Ordem: recebidas por último primeiro, depois id. "Só os seus": só dos turnos que a pessoa abriu; com approval ou unusual, quem aprova as vendas da empresa inteira vê as de todos os turnos. conflicts traz { kind: fora_do_normal, reasons } só para quem aprova as vendas da empresa inteira. Exige caixa: ver.', read, false),
    preValidation: accessFirst(view),
  }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    return successResponse(await service.listOfflineSales(contextOf(request), {
      ...(query.state ? { state: query.state } : {}), ...(query.approval ? { approval: query.approval } : {}), ...(query.unusual ? { unusual: true } : {}), ...(query.limit ? { limit: query.limit } : {}), ...(query.cursor ? { cursor: query.cursor } : {}),
    }), request.id);
  });

  app.get('/api/pos/v2/offline-sales/:id/resolve-preview', {
    schema: doc('Prévia da resolução da pendência', 'Exige caixa: editar ou excluir. Devolve o previewHash de "baixar agora" e a prévia do estorno (cancelamento da venda).', read),
    preValidation: accessFirst(resolvePreview),
  }, async (request) => successResponse({ preview: await service.resolvePreview(contextOf(request), idOf(request)) }, request.id));

  app.post('/api/pos/v2/offline-sales/:id/stock-now', {
    schema: doc('Baixa agora a pendência de estoque', 'Corpo { previewHash }. Exige caixa: editar. Custo médio do momento (o razão calcula); sem saldo → 409 INVENTORY_INSUFFICIENT_STOCK.', write),
    preValidation: accessFirst(edit),
  }, async (request) => {
    const id = idOf(request);
    const body = stockNowBody.parse(request.body);
    return successResponse({ offlineSale: await service.resolvePending(contextOf(request), id, { kind: 'baixar_agora' }, body.previewHash) }, request.id);
  });

  app.post('/api/pos/v2/offline-sales/:id/reverse', {
    schema: doc('Estorna a venda pendente', 'Corpo { previewHash (do cancelamento), reason (10–500) }. Exige caixa: excluir. Cancela a venda pela D3 e marca a pendência como estornada.', write),
    preValidation: accessFirst(remove),
  }, async (request) => {
    const id = idOf(request);
    const body = reverseBody.parse(request.body);
    const ctx = contextOf(request);
    const offlineSale = await service.resolvePending(ctx, id, { kind: 'estornar', reason: body.reason }, body.previewHash);
    // Depois do COMMIT do estorno: a venda e a comissão espelhadas em Vendas caem agora (a repetição já resolvida é 409 e não chega aqui).
    if (offlineSale.resolution === 'estornada' && offlineSale.saleId) await mirror(request, ctx, offlineSale.saleId, 'cancelar');
    return successResponse({ offlineSale }, request.id);
  });

  app.post('/api/pos/v2/offline-sales/:id/approve', {
    schema: doc('Aprova a venda sem internet que ficou abaixo da alçada', 'Corpo {}. Exige vendas: aprovar da empresa inteira, e outra pessoa que não quem vendeu (403 POS_OFFLINE_APPROVAL_OTHER_PERSON). Uma vez só; a venda não muda.', write),
    preValidation: accessFirst(approveSale),
  }, async (request) => {
    const id = idOf(request);
    approveBody.parse(request.body ?? {});
    return successResponse({ offlineSale: await service.decideApproval(contextOf(request), id, { kind: 'aprovar' }) }, request.id);
  });

  app.post('/api/pos/v2/offline-sales/:id/contest', {
    schema: doc('Contesta a venda sem internet que ficou abaixo da alçada', 'Corpo { reason (10–500) }. Exige vendas: aprovar da empresa inteira, e outra pessoa que não quem vendeu. Uma vez só; a venda não muda: fica o registro para o acerto.', write),
    preValidation: accessFirst(approveSale),
  }, async (request) => {
    const id = idOf(request);
    const body = contestBody.parse(request.body);
    return successResponse({ offlineSale: await service.decideApproval(contextOf(request), id, { kind: 'contestar', reason: body.reason }) }, request.id);
  });
}
