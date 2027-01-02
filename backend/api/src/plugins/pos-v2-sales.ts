import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { RECEIPT_PAPERS, ReceiptService, postgresReceiptReader } from '../pos/receipt/index.js';
import { reprocessPendingSalesSync, syncSaleToSalesDomain } from '../pos/pos-sales-sync.js';
import { POS_PAYMENT_METHODS, SALE_V2_ERROR_CODES, SaleV2Service, legacyPosSaleOf, postgresSaleV2Backend, saleV2ErrorStatus } from '../pos/sales-v2/index.js';
import { TefService, createCardTerminalProvider, postgresTefBackend, tefEnvOf } from '../pos/tef/index.js';
import { cancelSaleInSalesDomain, createCommissionForSale } from '../routes/pos/pos-advanced.handlers.js';
import { requirePosModule } from '../routes/pos/pos-module.js';
import { posSaleTaxesOf } from '../routes/pos/pos-sale-taxes.js';
import { canApproveSales } from '../sales/sales-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { reachWithOwnRecord } from '../parties/own-record-party.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseService } from '../database/index.js';
import type { PosSale } from '../pos/pos.types.js';
import type { PosSalesSyncAction } from '../pos/pos-sales-sync.js';
import type { ReceiptReader, ReceiptViewer } from '../pos/receipt/index.js';
import type { PosSaleV2, SaleV2ActorContext, SaleV2Backend, SaleV2Scope } from '../pos/sales-v2/index.js';
import type { CardTerminalProvider, TefBackend } from '../pos/tef/index.js';

/**
 * F5-D3: API da venda do PDV v2 (ADR-0008 §2.2, §2.3, §2.6, §5), tudo em centavos e milésimos inteiros.
 *
 *   POST /api/pos/v2/sales/preview               caixa: criar    totais em centavos e disponível por linha (nada gravado)
 *   POST /api/pos/v2/sales                       caixa: criar    vende (chave DERIVADA pos-v2:<deviceId>:<clientSaleId> + impressão)
 *   GET  /api/pos/v2/sales                       caixa: ver      lista paginada (created_at DESC, id DESC; cursor); "só os seus" filtrada
 *   GET  /api/pos/v2/sales/:id                   caixa: ver      a venda com `fiscal: { canIssue, reason? }` (NFC-e pelo botão da F4)
 *   GET  /api/pos/v2/sales/:id/receipt           caixa: ver      comprovante (não fiscal): empresa, hora da empresa, itens, pagamentos, troco
 *   GET  /api/pos/v2/terminals/:id/receipt-header caixa: ver     cabeçalho do comprovante, para o aparelho imprimir sem internet
 *   POST /api/pos/v2/sales/:id/receipt/prints    caixa: ver      registra a impressão na trilha e diz a via (da 2ª em diante, segunda via)
 *   GET  /api/pos/v2/sales/:id/cancel-preview    caixa: excluir  prévia do estorno + previewHash
 *   POST /api/pos/v2/sales/:id/cancel            caixa: excluir  estorna (estoque pelo valor exato, financeiro, dinheiro no turno atual, TEF)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa → RBAC `workspace:data:read|write` → perfil (403 ACCESS_*) → módulo
 * PDV ligado — tudo no `preValidation`, antes do corpo e de qualquer leitura que revele existência — → zod (400) → serviço numa
 * transação da empresa, com a trilha na mesma transação. "Só os seus" (operador de caixa, vendedor): turno ou venda de outro
 * operador → 404 igual ao inexistente (ADR-0008 §5), conferido SOB a trava. Depois do COMMIT: a maquininha (confirmar a venda;
 * desfazer a cobrança da venda cancelada) e o espelho em Vendas (pendência gravada na transação; falha não desfaz a venda).
 *
 * Inventário de acesso: fragmento `f5-pdv-venda`. Junção: `app.ts` chama `registerPosV2SalesRoutes(app, posV2Sales)` depois de
 * `registerPosV2Routes` e `registerPosTefRoutes` (usa `app.access`, `app.auditTrail`, `app.pos` e `app.posSales`).
 */
export type PosV2SalesPluginDependencies = {
  /** Padrão: Postgres (`app.database`). */
  backend?: SaleV2Backend<unknown>;
  /** Padrão: pelo ambiente (`TEF_PROVIDER`; `nenhum` → `null`: cartão só registrado, "pronto, aguardando credencial"). */
  tefProvider?: CardTerminalProvider | null;
  tefBackend?: TefBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  requireModule?: (app: FastifyInstance, scope: SaleV2Scope) => Promise<void>;
  /** Espelho em Vendas depois do COMMIT (padrão: a ponte da F2-F1 pela `app.pos`/`app.posSales`). Devolve se deu certo. */
  salesSync?: (request: FastifyRequest, scope: SaleV2Scope, sale: PosSale, action: PosSalesSyncAction, actorId: string) => Promise<boolean>;
  /**
   * FIX-F5-O4 (M5): as unidades de negócio da empresa, para o DONO (que vê todas, mesmo sem linha de vínculo de unidade — o
   * mesmo atalho do estoque). Padrão: `business_units` da empresa numa transação curta, ANTES da operação.
   */
  ownerBusinessUnitIds?: (scope: { tenantId: string; companyId: string }) => Promise<string[]>;
  /** FIX-F6-FINAL: leituras do comprovante. Padrão: Postgres. */
  receiptReader?: ReceiptReader<unknown>;
  now?: () => Date;
};

/** FIX-F5-O4 (M5): todas as unidades da empresa (leitura curta, RLS da empresa), na ordem do id. */
export async function companyBusinessUnitIds(database: DatabaseService, scope: { tenantId: string; companyId: string }): Promise<string[]> {
  return database.withTenantScope(scope, async (tx) => {
    const result = await tx.execute(sql`SELECT u.id::text AS id FROM public.business_units AS u
      WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} ORDER BY u.id`);
    return (result.rows as Array<{ id: string }>).map((row) => String(row.id));
  });
}

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: SaleV2Scope; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400; nenhum dado de cartão entra pelo corpo)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const CENTS = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const item = z.object({ productId: UUID, qtyMilli: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), unitPriceCents: CENTS, discountCents: CENTS.default(0), lotId: UUID.optional() }).strict();
const payment = z.object({
  method: z.enum(POS_PAYMENT_METHODS), amountCents: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  installments: z.number().int().min(1).max(120).optional(), tefTransactionId: UUID.optional(),
}).strict();
const common = {
  terminalId: UUID, shiftId: UUID, clientId: z.string().trim().min(1).max(160).optional(), vendor: z.string().trim().min(1).max(160).optional(),
  items: z.array(item).min(1).max(500), discountCents: CENTS.default(0), observations: z.string().max(2000).optional(),
};
const previewBody = z.object(common).strict();
const finalizeBody = z.object({ ...common, deviceId: UUID, clientSaleId: UUID, payments: z.array(payment).min(1).max(20), changeCents: CENTS.default(0) }).strict();
const cancelBody = z.object({ idempotencyKey: z.string().trim().min(16).max(128), previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Use o previewHash da prévia.'), reason: z.string().max(500) }).strict();
/** Impressão do comprovante: `printedAt` só da via que saiu no aparelho sem internet. */
const receiptPrintBody = z.object({ printId: UUID, paper: z.enum(RECEIPT_PAPERS), printedAt: z.string().datetime({ offset: true, message: 'Use data e hora ISO com fuso.' }).optional() }).strict();
const idParams = z.object({ id: UUID }).strict();
const listQuery = z.object({ shiftId: UUID.optional(), limit: z.coerce.number().int().min(1).max(200).optional(), cursor: z.string().max(400).optional() }).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

const STOCK_409 = ['INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_LOT_EXPIRED', 'INVENTORY_DEFAULT_LOCATION_MISSING', 'INVENTORY_CONCURRENT_UPDATE', 'INVENTORY_LEDGER_INCONSISTENT',
  'SALE_LOCKED_BY_FISCAL_DOCUMENT', 'POS_SHIFT_REQUIRED', 'POS_CASH_INSUFFICIENT'];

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

const codesWith = (status: number) => SALE_V2_ERROR_CODES.filter((code) => saleV2ErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido; dado de cartão nunca é aceito)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED', ...codesWith(403)],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY; cancelar exige caixa: excluir) ou o módulo PDV está desligado');
const E404 = errorEnvelope(404, [...codesWith(404), 'INVENTORY_PRODUCT_NOT_FOUND', 'INVENTORY_LOCATION_NOT_FOUND'], 'Venda, turno ou terminal não encontrado nesta empresa (ou de outro operador, para quem vê só os seus)');
const E409 = errorEnvelope(409, [...codesWith(409), ...STOCK_409], 'Conflito: turno fechado ou em fechamento, chave com outro conteúdo, estoque insuficiente, prévia velha, nota fiscal viva');
const E422 = errorEnvelope(422, [...codesWith(422), 'INVENTORY_LOT_NOT_FOUND', 'INVENTORY_QUANTITY_INVALID'], 'Regra da venda (totais, pagamentos, troco, cartão sem cobrança aprovada, motivo)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422 };
const write = { 200: ok('Gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Venda gravada'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
/** A impressão grava só a trilha: não cria venda. */
const printed = { ...write, 201: ok('Impressão registrada') };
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
function isOwnOnly(actorId: string, access: EffectiveAccess, action: AccessAction): boolean {
  return !decideAccess(actorId, access, { resource: 'pos', action, record: {} }).allowed;
}

export async function registerPosV2SalesRoutes(app: FastifyInstance, dependencies: PosV2SalesPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresSaleV2Backend(app.database) as SaleV2Backend<unknown>);
  const provider = dependencies.tefProvider !== undefined ? dependencies.tefProvider : createCardTerminalProvider(tefEnvOf(app.config.env));
  const tef = provider
    ? new TefService({ backend: dependencies.tefBackend ?? (postgresTefBackend(app.database) as TefBackend<unknown>), provider, ...(dependencies.now ? { now: dependencies.now } : {}) })
    : null;
  const service = new SaleV2Service<unknown>(backend, {
    tefRequired: provider !== null,
    tef: tef ? {
      confirm: (ctx, id) => tef.confirm(ctx.scope, id, ctx.actorId, ctx.audit),
      completeSaleCancellation: (ctx, id) => tef.completeSaleCancellation(ctx, id),
    } : null,
    taxes: posSaleTaxesOf(app),
    buyerRefusal: (scope, partyId) => app.posSales.buyerRefusal(scope, partyId),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const receipts = new ReceiptService<unknown>(backend, dependencies.receiptReader ?? (postgresReceiptReader() as ReceiptReader<unknown>));
  const sink = dependencies.audit ?? auditSinkOf(app);
  const requireModule = dependencies.requireModule ?? requirePosModule;
  const accessOf = new WeakMap<FastifyRequest, EffectiveAccess>();
  // FIX-F5-O4 (M5): as unidades que o DONO alcança (todas da empresa), lidas no preValidation, fora de qualquer transação.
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
  const accessFirst = (action: 'view' | 'create' | 'delete') => async (request: FastifyRequest) => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const access = await requireAccess(request, { resource: 'pos', action });
    accessOf.set(request, access);
    await requireModule(app, session.scope);
    if (access.isOwner === true) ownerUnitsOf.set(request, await ownerBusinessUnitIds({ tenantId: session.scope.tenantId, companyId: session.scope.companyId }));
  };

  const contextOf = (request: FastifyRequest, action: 'view' | 'create' | 'delete'): SaleV2ActorContext => {
    const session = sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    const access = accessOf.get(request);
    if (!access) throw new Error('POS_SALE_ACCESS_NOT_RESOLVED');
    // Só o DONO vê todas as unidades (mesmo sem vínculo); para os outros, a lista da sessão — SEMPRE lista, mesmo vazia.
    const ownerUnits = access.isOwner === true ? ownerUnitsOf.get(request) : undefined;
    const scope = ownerUnits
      ? { ...session.scope, businessUnitIds: [...new Set([...(session.scope.businessUnitIds ?? []), ...ownerUnits])].sort() }
      : session.scope;
    const hook = auditHook(request, sink);
    return {
      ...session,
      scope,
      ownerOnly: isOwnOnly(session.actorId, access, action),
      foreignShift: 'not_found',
      canApproveDiscount: canApproveSales(session.actorId, access),
      reachesParty: partyReach(session.actorId, access, session.scope),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  /** O orçamento do caixa que a pessoa fez vira venda com o cliente que já está nele. */
  const continuingQuote = async (ctx: SaleV2ActorContext, clientId: string | null | undefined): Promise<SaleV2ActorContext> => (ctx.reachesParty
    ? { ...ctx, reachesParty: await reachWithOwnRecord(dependencies.backend ? undefined : app.database, ctx.reachesParty, { from: 'orcamento_do_caixa', scope: ctx.scope, actorId: ctx.actorId, partyId: clientId }) }
    : ctx);

  /** Quem pede o comprovante: o acesso já decidido no preValidation (nome do cliente só para quem vê clientes). */
  const viewerOf = (request: FastifyRequest): ReceiptViewer => {
    const access = accessOf.get(request);
    if (!access) throw new Error('POS_SALE_ACCESS_NOT_RESOLVED');
    return { access };
  };

  /** Espelho em Vendas depois do COMMIT; se falhar, a NFC-e espera o espelho (a pendência ficou gravada na venda). */
  const mirrored = async (request: FastifyRequest, ctx: SaleV2ActorContext, sale: PosSaleV2, action: PosSalesSyncAction): Promise<PosSaleV2> => {
    let done = false;
    try {
      done = await salesSync(request, ctx.scope, legacyPosSaleOf(sale), action, ctx.actorId);
    } catch (error) {
      app.log.error({ err: error, requestId: request.id, saleId: sale.id, action }, 'Espelho da venda do PDV v2 em Vendas falhou depois do commit (pendência mantida)');
    }
    if (done || sale.status !== 'concluida') return sale;
    return { ...sale, fiscal: { canIssue: false, reason: 'A venda ainda está sendo enviada para Vendas; a NFC-e fica disponível assim que o envio terminar. Atualize a tela em instantes.' } };
  };

  app.post('/api/pos/v2/sales/preview', {
    schema: doc('Prévia da venda do PDV (totais e disponível)', 'Corpo { terminalId, shiftId, items: [{ productId, qtyMilli, unitPriceCents, discountCents }], discountCents, clientId? }. Com clientId, confere também se dá para vender a esse cliente. Exige caixa: criar. Nada é gravado.', read, false),
    preValidation: accessFirst('create'),
  }, async (request) => {
    const body = previewBody.parse(request.body);
    return successResponse({ preview: await service.preview(contextOf(request, 'create'), body) }, request.id);
  });

  app.post('/api/pos/v2/sales', {
    schema: doc('Vende no PDV (idempotente pela chave derivada)',
      'Corpo { deviceId, clientSaleId, terminalId, shiftId, items, discountCents, payments: [{ method, amountCents, installments?, tefTransactionId? }], changeCents, clientId?, vendor?, observations? }. '
      + 'Chave pos-v2:<deviceId>:<clientSaleId>; mesmo corpo → a mesma venda (replayed); outro → 409 POS_IDEMPOTENCY_CONFLICT. Exige caixa: criar no próprio turno.', write, false),
    preValidation: accessFirst('create'),
  }, async (request, reply) => {
    const body = finalizeBody.parse(request.body);
    const ctx = await continuingQuote(contextOf(request, 'create'), body.clientId);
    const { replayed, ...sale } = await service.finalize(ctx, body);
    const view = await mirrored(request, ctx, sale, 'espelhar');
    return reply.status(replayed ? 200 : 201).send(successResponse({ sale: view, replayed }, request.id));
  });

  app.get('/api/pos/v2/sales', {
    schema: doc('Lista as vendas do PDV', 'Query shiftId?, limit (1–200), cursor. Ordem: mais recentes, depois id (estável). "Só os seus": só dos turnos que a pessoa abriu. soldOfflineAt: a hora em que a venda sem internet foi feita (null = com internet); createdAt é a hora em que ela chegou. Exige caixa: ver.', read, false),
    preValidation: accessFirst('view'),
  }, async (request) => {
    const query = listQuery.parse(request.query ?? {});
    const ctx = contextOf(request, 'view');
    return successResponse(await service.list(ctx, {
      ...(query.shiftId ? { shiftId: query.shiftId } : {}), ...(query.limit ? { limit: query.limit } : {}), ...(query.cursor ? { cursor: query.cursor } : {}),
    }), request.id);
  });

  app.get('/api/pos/v2/sales/:id', { schema: doc('Mostra uma venda do PDV', 'Exige caixa: ver. Venda de outro operador para quem vê só os seus → 404.', read), preValidation: accessFirst('view') },
    async (request) => successResponse({ sale: await service.get(contextOf(request, 'view'), idParams.parse(request.params ?? {}).id) }, request.id));

  app.get('/api/pos/v2/terminals/:id/receipt-header', {
    schema: doc('Cabeçalho do comprovante deste terminal', 'Exige caixa: ver. Empresa (ou estabelecimento do terminal), endereço e fuso da empresa: o aparelho guarda para imprimir a venda feita sem internet.', read),
    preValidation: accessFirst('view'),
  }, async (request) => successResponse({ header: await receipts.header(contextOf(request, 'view'), idParams.parse(request.params ?? {}).id) }, request.id));

  app.get('/api/pos/v2/sales/:id/receipt', {
    schema: doc('Comprovante da venda (não é documento fiscal)', 'Exige caixa: ver; o mesmo alcance da venda. Hora no fuso da empresa (timeZone), CPF mascarado; o nome do cliente só para quem vê clientes (clientHidden). prints: impressões já registradas.', read),
    preValidation: accessFirst('view'),
  }, async (request) => successResponse({ receipt: await receipts.get(contextOf(request, 'view'), idParams.parse(request.params ?? {}).id, viewerOf(request)) }, request.id));

  app.post('/api/pos/v2/sales/:id/receipt/prints', {
    schema: doc('Registra a impressão do comprovante', 'Corpo { printId, paper: 80mm | 58mm | a4, printedAt? }. Exige caixa: ver. Grava a trilha na mesma transação e devolve a via: 1 = primeira; 2 em diante = segunda via. O mesmo printId devolve a mesma via.', printed),
    preValidation: accessFirst('view'),
  }, async (request, reply) => {
    const { id } = idParams.parse(request.params ?? {});
    const body = receiptPrintBody.parse(request.body);
    const result = await receipts.registerPrint(contextOf(request, 'view'), id, body, viewerOf(request));
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.get('/api/pos/v2/sales/:id/cancel-preview', {
    schema: doc('Prévia do cancelamento da venda', 'Exige caixa: excluir. Dinheiro devolvido (turno atual do terminal), cobranças do cartão a desfazer e previewHash.', read),
    preValidation: accessFirst('delete'),
  }, async (request) => successResponse({ preview: await service.cancelPreview(contextOf(request, 'delete'), idParams.parse(request.params ?? {}).id) }, request.id));

  app.post('/api/pos/v2/sales/:id/cancel', {
    schema: doc('Cancela (estorna) a venda do PDV', 'Corpo { idempotencyKey, previewHash, reason (10–500) }. Exige caixa: excluir. Estoque volta pelo valor exato; dinheiro sai do turno atual; cartão desfeito na maquininha.', write),
    preValidation: accessFirst('delete'),
  }, async (request) => {
    const { id } = idParams.parse(request.params ?? {});
    const body = cancelBody.parse(request.body);
    const ctx = contextOf(request, 'delete');
    const result = await service.cancel(ctx, id, body);
    const view = result.replayed ? result.sale : await mirrored(request, ctx, result.sale, 'cancelar');
    return successResponse({ sale: view, replayed: result.replayed, cards: result.cards }, request.id);
  });
}
