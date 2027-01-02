import argon2 from 'argon2';
import { z } from 'zod';

import { filterByAccess, requireAccess, requireWorkspaceAccess } from '../../access-control/require-access.js';
import { ResourceMovedError, assertWorkspaceResourceNotMoved } from '../../workspace-records/moved-resources.js';
import { AuditWriteError, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { auditedRecordWritesFor } from '../../audit-trail/workspace-record-audit.js';
import { successResponse } from '../../core/responses.js';
import { canApproveSales, decideSalesRecord, salesFinanceScopes, salesListScope } from '../../sales/sales-access.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { listAllWorkspaceRecordItems, resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { WorkspaceRecordRouteError } from '../workspace-records/index.js';
import { requirePosModule } from './pos-module.js';
import { posAdvancedMoneySchema, posCompanyQuerySchema, posIdParamsSchema } from './pos.schemas.js';
import { assertRecordDecision, requireWorkspaceRecordAccess } from '../../access-control/record-access.js';
import { posQuoteNotFound } from '../../pos/pos-quotes.facade.js';
import { partyReach } from '../../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../../workspace-records/index.js';
import type { PosSale } from '../../pos/index.js';
import type { PosSalesBridgeResult } from '../../pos/pos-sales.bridge.js';
import type { SalesAuditWriter, SalesContext } from '../../sales/sales.service.js';

const itemSchema = z.object({
  productId: z.string().min(1).max(200), name: z.string().min(1).max(500),
  quantity: z.number().positive(), unitPrice: posAdvancedMoneySchema, discount: posAdvancedMoneySchema.optional(),
}).passthrough();
const idempotencySchema = z.string().trim().min(8).max(200);
// Triagem F5-FIXO4C: id de venda sempre em minúsculas (a busca por id já normaliza; a conferência de duplicidade e o índice
// único comparam o texto — o mesmo id em MAIÚSCULAS não pode virar uma segunda devolução ou comissão).
const saleIdSchema = z.string().uuid().transform((value) => value.toLowerCase());
const suspendedSchema = z.object({ operator: z.string().trim().min(1).max(200), clientId: z.string().max(200).optional(), vendor: z.string().max(200).optional(), items: z.array(itemSchema).min(1).max(500), discount: posAdvancedMoneySchema.default(0), observations: z.string().max(2_000).optional(), idempotencyKey: idempotencySchema }).strict();
const quoteSchema = z.object({ validUntil: z.string().date(), clientId: z.string().max(200).optional(), clientName: z.string().max(500).optional(), vendor: z.string().max(200).optional(), items: z.array(itemSchema).min(1).max(500), discount: posAdvancedMoneySchema.default(0), total: posAdvancedMoneySchema, notes: z.string().max(2_000).optional(), idempotencyKey: idempotencySchema }).strict();
const quotePatchSchema = z.object({ status: z.enum(['aberto', 'convertido', 'expirado', 'cancelado']), convertedSaleId: z.string().max(200).transform((value) => value.toLowerCase()).optional() }).strict();
const returnSchema = z.object({ saleId: saleIdSchema, operator: z.string().trim().min(1).max(200), refundMethod: z.enum(['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link']), reason: z.enum(['defeito', 'arrependimento', 'troca', 'outro']), notes: z.string().max(2_000).optional(), exchangeSaleId: saleIdSchema.optional(), idempotencyKey: idempotencySchema }).strict();
const commissionSchema = z.object({ saleId: saleIdSchema, idempotencyKey: idempotencySchema }).strict();
const operatorSchema = z.object({ name: z.string().trim().min(1).max(200), pin: z.string().regex(/^\d{4,8}$/u), role: z.enum(['operador', 'supervisor', 'gerente']) }).strict();
const verifyOperatorSchema = z.object({ pin: z.string().regex(/^\d{4,8}$/u) }).strict();
const auditActionSchema = z.enum(['abertura_caixa', 'fechamento_caixa', 'sangria', 'suprimento', 'venda_finalizada', 'cancelamento', 'desconto_manual', 'alteracao_preco', 'venda_sem_estoque', 'reimpressao', 'troca', 'devolucao', 'abertura_gaveta', 'fechamento_divergente', 'suspender_venda', 'retomar_venda', 'orcamento_criado', 'orcamento_convertido', 'comissao_paga']);
const auditSchema = z.object({ operator: z.string().trim().min(1).max(200), action: auditActionSchema, reference: z.string().max(200).optional(), amount: z.number().optional(), details: z.string().max(2_000).optional() }).strict();

// F2-F2: os orçamentos saíram desta lista: vêm do domínio de vendas (`app.posQuotes`).
// F2-I3: regra e comissão antigas também saíram (motor único da C6: `/api/commission-rules` e
// `/api/commissions`); as chaves `commissionRules`/`commissions` seguem no contrato, vazias.
const resources = ['pos-suspended-sales', 'pos-returns', 'pos-operators', 'pos-audit'] as const satisfies readonly WorkspaceRecordResource[];

export async function handleGetPosAdvanced(request: FastifyRequest, app: FastifyInstance) {
  const scope = resolveScope(request, 'workspace:data:read');
  await requirePosModule(app, scope);
  // F1-FIX3 item 7 (risco 2): cada lista só com o que o perfil vê (orçamento → vendas; o resto → PDV).
  const [values, quotes] = await Promise.all([
    Promise.all(resources.map(async (resource) => filterByAccess(
      request, resource, await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource }),
    ))),
    listPosQuotes(request, app, scope),
  ]);
  const data = Object.fromEntries(resources.map((resource, index) => [keyFor(resource), values[index]!.filter((item) => resource !== 'pos-suspended-sales' || item.status === 'suspended').map((item) => resource === 'pos-operators' ? publicOperator(item) : item)]));
  return successResponse({ ...data, quotes, commissionRules: [], commissions: [] }, request.id);
}

/**
 * F2-F2: orçamentos do PDV = documentos de venda `orcamento` origem `pdv` (`PosQuotesFacade`). Lista
 * pelo perfil de vendas: sem `sales.view`, lista vazia (como as outras listas do avançado, falha
 * fechada); "só os seus" filtra pelo dono no repositório (lista e total).
 */
async function listPosQuotes(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }) {
  let reach: ReturnType<typeof salesListScope>;
  try {
    reach = salesListScope(request.actor?.id ?? '', await accessOf(request));
  } catch (error) {
    request.log?.error?.({ event: 'access_filter_failed', resource: 'sales', errorName: error instanceof Error ? error.name : typeof error, requestId: request.id }, 'filtro de acesso falhou: nenhum orçamento foi mostrado');
    return [];
  }
  if (reach.mode === 'denied') return [];
  return app.posQuotes.list({ tenantId: scope.tenantId, companyId: scope.companyId }, reach.mode === 'own' ? { ownerIds: [reach.ownerId] } : {});
}

// F1-FIX13: toda gravação do PDV avançado decide pelo perfil (mapa de registros: orçamento →
// vendas; o resto → PDV) logo depois do RBAC, antes do corpo, da idempotência e do banco.
// F1-FIX16: logo depois do perfil, o módulo PDV ligado e a licença com o PDV (requirePosModule).
// F1-FIX15: todo registro novo nasce com `ownerId` = quem criou, e editar/retomar/pagar/excluir
// decide também com o registro (requireRecord), para o perfil "só os seus".
export async function handleCreateSuspended(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-suspended-sales', 'create'); await requirePosModule(app, scope); const body = suspendedSchema.parse(request.body);
  const { record, created } = await createIdempotent(request, app, scope, 'pos-suspended-sales', body.idempotencyKey, actor.id, { ...body, status: 'suspended' });
  if (created) await audit(request, app, scope, actor.id, { operator: body.operator, action: 'suspender_venda', reference: String(record.id) });
  return successResponse(record, request.id);
}

export async function handleResumeSuspended(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-suspended-sales', 'edit'); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params);
  const current = await requireRecord(app, scope, 'pos-suspended-sales', id, request, 'edit');
  const record = await auditedRecordWritesFor(request, app).update({ ...scope, resource: 'pos-suspended-sales', id, actorId: actor.id, data: { status: 'resumed', resumedAt: new Date().toISOString() } });
  await audit(request, app, scope, actor.id, { operator: text(current.operator) ?? actor.id, action: 'retomar_venda', reference: id });
  return successResponse(record, request.id);
}

export async function handleDeleteAdvanced(request: FastifyRequest, app: FastifyInstance, resource: WorkspaceRecordResource) {
  const actor = requireAuthentication(request);
  // F2-I3: recurso movido (regra de comissão antiga) → 410 antes de qualquer outra coisa.
  assertWorkspaceResourceNotMoved(resource);
  const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, resource, 'delete'); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params);
  await requireRecord(app, scope, resource, id, request, 'delete');
  if (!await auditedRecordWritesFor(request, app).delete({ ...scope, resource, id, actorId: actor.id })) throw notFound();
  await audit(request, app, scope, actor.id, { operator: actor.id, action: `${resource}_removed`, reference: id });
  return successResponse({ deleted: true, id }, request.id);
}

/*
 * F2-F2: orçamentos do PDV pelo domínio de vendas. A rota do PDV vira fachada (`app.posQuotes`):
 * mesmo contrato `Quote` do front, gravando e lendo `sales_documents` `orcamento` origem `pdv` com as
 * transições, a trilha (`sales.*`, na transação do documento) e a idempotência do domínio. Nenhuma
 * gravação em `workspace_records` `pos-quotes`; o registro do caixa (`pos-audit`) continua.
 * Ordem: sessão → RBAC → perfil (orçamento → vendas) antes do corpo → módulo PDV → zod → domínio;
 * lido o documento, o dono decide ("só os seus": o de outra pessoa responde como inexistente).
 */
export async function handleCreateQuote(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireAccess(request, { resource: 'sales', action: 'create' }); await requirePosModule(app, scope); const body = quoteSchema.parse(request.body);
  const { quote, created } = await app.posQuotes.create(await quoteContext(request, app, scope, actor.id), body);
  if (created) await audit(request, app, scope, actor.id, { operator: body.vendor ?? actor.id, action: 'orcamento_criado', reference: quote.number, amount: quote.total });
  return successResponse(quote, request.id);
}

export async function handleUpdateQuote(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireAccess(request, { resource: 'sales', action: 'edit' }); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params); const body = quotePatchSchema.parse(request.body);
  const context = await quoteContext(request, app, scope, actor.id);
  if (body.status === 'convertido' && body.convertedSaleId) {
    // A venda do caixa que converteu: concluída, desta empresa (e das unidades de quem pede). FIX-F5-O4c (M1): pelo id.
    const sale = await concludedSale(app, scope, body.convertedSaleId);
    if (!sale) {
      // Sem a venda, decide primeiro pelo orçamento (404/403 vêm antes do 422 da venda).
      await assertQuoteEditable(app, context, id);
      throw new WorkspaceRecordRouteError('POS_QUOTE_SALE_NOT_FOUND', 'Venda concluída do caixa não encontrada para converter o orçamento. Finalize a venda no caixa e tente de novo.', 422);
    }
  }
  const { quote, changed } = await app.posQuotes.setStatus(context, id, body);
  if (changed) await audit(request, app, scope, actor.id, { operator: actor.id, action: `orcamento_${body.status}`, reference: quote.number, amount: quote.total, ...(body.convertedSaleId ? { details: `Venda do caixa ${body.convertedSaleId}` } : {}) });
  return successResponse(quote, request.id);
}

/** F2-F2: "Excluir" no PDV não apaga — o orçamento vira `recusado` e continua no histórico de Vendas. */
export async function handleDeleteQuote(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireAccess(request, { resource: 'sales', action: 'delete' }); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params);
  const { quote, changed } = await app.posQuotes.cancel(await quoteContext(request, app, scope, actor.id), id);
  if (changed) await audit(request, app, scope, actor.id, { operator: actor.id, action: 'orcamento_excluido', reference: quote.number, amount: quote.total });
  return successResponse({ deleted: true, id, status: quote.status }, request.id);
}

/** Contexto do domínio de vendas para o PDV: quem age é o usuário (dono = ele ou o vendedor dele). */
async function quoteContext(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, actorId: string): Promise<SalesContext> {
  const access = await accessOf(request);
  return {
    scope: { tenantId: scope.tenantId, companyId: scope.companyId },
    actorId,
    canApprove: canApproveSales(actorId, access),
    financeScopes: salesFinanceScopes(access),
    reachesParty: partyReach(actorId, access, scope),
    audit: salesAuditWriter(request, app),
    authorize: (ownerId, action) => {
      assertRecordDecision({
        decision: decideSalesRecord(actorId, access, ownerId, action),
        target: { resource: 'sales', action },
        visible: () => action === 'create' || decideSalesRecord(actorId, access, ownerId, 'view').allowed,
        notFound: posQuoteNotFound,
      });
    },
  };
}

async function assertQuoteEditable(app: FastifyInstance, context: SalesContext, id: string) {
  const doc = await app.posQuotes.get(context.scope, id);
  if (!doc) throw posQuoteNotFound();
  context.authorize(doc.ownerId, 'edit');
}

async function accessOf(request: FastifyRequest) {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

export async function handleCreateReturn(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-returns', 'create'); await requirePosModule(app, scope); const body = returnSchema.parse(request.body);
  const repeated = await findIdempotent(app, scope, 'pos-returns', body.idempotencyKey); if (repeated) return successResponse(repeated, request.id);
  const sale = await concludedSale(app, scope, body.saleId); if (!sale) throw new WorkspaceRecordRouteError('POS_RETURN_SALE_NOT_FOUND', 'Venda concluída não encontrada para devolução.');
  const prior = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-returns' }); if (prior.some((item) => item.saleId === body.saleId)) throw new WorkspaceRecordRouteError('POS_RETURN_ALREADY_RECORDED', 'Esta venda já possui devolução ou troca registrada.', 409);
  const payload = { ...body, items: sale.items, refundAmount: sale.total };
  let result: Awaited<ReturnType<typeof createIdempotent>>; try { result = await createIdempotent(request, app, scope, 'pos-returns', body.idempotencyKey, actor.id, payload); } catch (error) { if (isUniqueViolation(error)) throw new WorkspaceRecordRouteError('POS_RETURN_ALREADY_RECORDED', 'Esta venda já possui devolução ou troca registrada.', 409); throw error; }
  const { record, created } = result;
  if (created) await audit(request, app, scope, actor.id, { operator: body.operator, action: body.reason === 'troca' ? 'troca' : 'devolucao', reference: body.saleId, amount: sale.total });
  return successResponse(record, request.id);
}

/**
 * F2-I3: a regra de comissão antiga do PDV (`workspace_records` `pos-commission-rules`) era gravada e o
 * motor único da C6 a ignorava. Criar e excluir regra agora respondem 410 RESOURCE_MOVED com o
 * destino (`/api/commission-rules`, regras e vendedores da C1), para qualquer perfil, sem ler o corpo.
 */
export async function handleCreateCommissionRule(request: FastifyRequest, _app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  throw new ResourceMovedError('pos-commission-rules');
}

export async function handleDeleteCommissionRule(request: FastifyRequest, _app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  throw new ResourceMovedError('pos-commission-rules');
}

export async function handleCreateCommission(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireAccess(request, { resource: 'pos', action: 'create' }); await requirePosModule(app, scope);
  const body = commissionSchema.parse(request.body);
  const sale = await concludedSale(app, scope, body.saleId); if (!sale) throw new WorkspaceRecordRouteError('POS_COMMISSION_SALE_NOT_FOUND', 'Venda concluída não encontrada.');
  const result = await createCommissionForSale(request, app, scope, sale, actor.id);
  if (!result.salesDocumentId) throw new WorkspaceRecordRouteError('POS_COMMISSION_SALE_NOT_RECORDED', 'A venda tem item fora do catálogo e não foi para Vendas. Cadastre o item no catálogo e tente de novo.', 409);
  if (!result.salespersonId) throw new WorkspaceRecordRouteError('POS_COMMISSION_SALESPERSON_NOT_FOUND', 'O vendedor desta venda não está cadastrado (ou há dois com o mesmo nome). Cadastre o vendedor em Configurações › Vendas e tente de novo.', 409);
  return successResponse({ saleId: sale.id, ...result }, request.id);
}

/**
 * F2-F1: a comissão da venda do PDV sai do motor único da C6. A venda do PDV vai para o domínio de
 * vendas (documento `venda`, origem `pdv`, `PosSalesBridge`) e a C6 calcula com as regras e
 * vendedores da C1, na mesma transação do documento. Idempotente pela venda do PDV (repetir devolve
 * o mesmo documento, sem comissão em dobro). Vendedor digitado sem cadastro (ou ambíguo): venda
 * gravada sem comissão e aviso no registro do caixa (`pos-audit`, ação `comissao_sem_vendedor`).
 */
export async function createCommissionForSale(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, sale: PosSale, actorId: string): Promise<PosSalesBridgeResult> {
  const result = await app.posSales.recordSale({ scope, sale, actorId, audit: salesAuditWriter(request, app) });
  if (result.created && result.warning) {
    await audit(request, app, scope, actorId, {
      operator: sale.vendor ?? actorId,
      action: 'comissao_sem_vendedor',
      reference: sale.id,
      details: result.warning === 'vendedor_ambiguo'
        ? `Há mais de um vendedor cadastrado com o nome "${sale.vendor ?? ''}": a venda foi para Vendas sem comissão.`
        : `O vendedor "${sale.vendor ?? ''}" não está cadastrado: a venda foi para Vendas sem comissão.`,
    });
  }
  return result;
}

/** F2-F1: venda cancelada no caixa → espelho em Vendas cancelado e comissão estornada (C6). */
export async function cancelSaleInSalesDomain(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, sale: PosSale, actorId: string) {
  return app.posSales.cancelSale({ scope, saleId: sale.id, reason: sale.cancelReason ?? 'cancelada no PDV', actorId, audit: salesAuditWriter(request, app) });
}

/** Trilha do domínio de vendas na transação do documento, com quem operou o caixa (sem trilha: falha fechada). */
function salesAuditWriter(request: FastifyRequest, app: FastifyInstance): SalesAuditWriter {
  const sink = auditSinkOf(app);
  return async (event, transaction) => {
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
  };
}

/**
 * F2-I3: pagar comissão antiga (`workspace_records` `pos-commissions`) saiu: a comissão da venda do
 * PDV é do motor da C6 e o pagamento é o pagamento de comissões (`/api/commissions/payouts`, com
 * `commissions.approve`). 410 RESOURCE_MOVED para qualquer perfil, sem tocar no registro antigo.
 */
export async function handlePayCommission(request: FastifyRequest, _app: FastifyInstance): Promise<never> {
  requireAuthentication(request);
  throw new ResourceMovedError('pos-commissions');
}

export async function handleCreateOperator(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-operators', 'create'); await requirePosModule(app, scope); const body = operatorSchema.parse(request.body);
  const operators = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-operators' });
  if (operators.some((item) => text(item.name)?.toLocaleLowerCase('pt-BR') === body.name.toLocaleLowerCase('pt-BR'))) throw new WorkspaceRecordRouteError('POS_OPERATOR_NAME_CONFLICT', 'Já existe um operador com este nome.', 409);
  for (const item of operators) { const pinHash = text(item.pinHash); if (pinHash && await argon2.verify(pinHash, body.pin)) throw new WorkspaceRecordRouteError('POS_OPERATOR_PIN_CONFLICT', 'Este PIN já pertence a outro operador.', 409); }
  const record = await auditedRecordWritesFor(request, app).create({ ...scope, resource: 'pos-operators', actorId: actor.id, data: { name: body.name, role: body.role, ownerId: actor.id, pinHash: await argon2.hash(body.pin, { type: argon2.argon2id }) } });
  await audit(request, app, scope, actor.id, { operator: actor.id, action: 'operador_criado', reference: String(record.id), details: body.name });
  return successResponse(publicOperator(record), request.id);
}

export async function handleVerifyOperator(request: FastifyRequest, app: FastifyInstance) {
  const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-operators', 'view'); await requirePosModule(app, scope); const body = verifyOperatorSchema.parse(request.body);
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-operators' });
  for (const record of records) { const pinHash = text(record.pinHash); if (pinHash && await argon2.verify(pinHash, body.pin)) return successResponse({ valid: true, operator: publicOperator(record) }, request.id); }
  return successResponse({ valid: false }, request.id);
}

export async function handleCreateAudit(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-audit', 'create'); await requirePosModule(app, scope); const body = auditSchema.parse(request.body);
  return successResponse(await audit(request, app, scope, actor.id, body), request.id);
}

/**
 * FIX-F5-O4c (M1): a venda concluída do caixa pelo id (`findSale`), com o MESMO alcance da lista antiga (empresa + unidades da
 * sessão, sem "só os seus"). Antes lia a lista inteira (`listSales`, até 100 mil vendas; acima do teto, 422) para achar UMA.
 */
async function concludedSale(app: FastifyInstance, scope: { tenantId: string; companyId: string; businessUnitIds: string[] }, saleId: string): Promise<PosSale | undefined> {
  const sale = await app.pos.findSale(scope, saleId);
  return sale && sale.status === 'concluida' ? sale : undefined;
}

function resolveScope(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write') {
  const { companyId } = posCompanyQuerySchema.parse(request.query); const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { ...scope, businessUnitIds };
}
async function createIdempotent(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, key: string, actorId: string, data: WorkspaceRecordData) {
  const existing = await findIdempotent(app, scope, resource, key); if (existing) return { record: existing, created: false };
  try { return { record: await auditedRecordWritesFor(request, app).create({ ...scope, resource, actorId, data: { ...data, ownerId: actorId } }), created: true }; }
  catch (error) { if (!isUniqueViolation(error)) throw error; const concurrent = await findIdempotent(app, scope, resource, key); if (concurrent) return { record: concurrent, created: false }; throw error; }
}
async function findIdempotent(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, key: string) {
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource }); return records.find((item) => item.idempotencyKey === key);
}
/**
 * F1-FIX15 item 1: lido o registro, decide com ele (dono, como nas outras rotas de registro):
 * perfil "só os seus" mexe só no que criou (`ownerId`); registro alheio ou antigo sem dono, para ele,
 * responde como inexistente (falha fechada). A ação em si já foi conferida antes do corpo.
 */
async function requireRecord(app: FastifyInstance, scope: { tenantId: string; companyId: string; businessUnitIds?: string[] }, resource: WorkspaceRecordResource, id: string, request: FastifyRequest, action: 'edit' | 'delete') {
  const record = await app.workspaceRecords.get({ ...scope, resource, id }); if (!record) throw notFound();
  assertRecordBusinessUnitAccess(request, resource, record);
  await requireWorkspaceRecordAccess(request, resource, action, record, notFound);
  return record;
}
// F1-FIX5 item 2.7: toda escrita do PDV em workspace_records grava a trilha na mesma transação.
async function audit(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, actorId: string, data: WorkspaceRecordData) { return auditedRecordWritesFor(request, app).create({ ...scope, resource: 'pos-audit', actorId, data: { ...data, actorId, ownerId: actorId } }); }
function publicOperator(record: WorkspaceRecordData) { const { pinHash: _pinHash, ...safe } = record; return safe; }
function keyFor(resource: typeof resources[number]) { return ({ 'pos-suspended-sales': 'suspended', 'pos-returns': 'returns', 'pos-operators': 'operators', 'pos-audit': 'audit' } as const)[resource]; }
function notFound() { return new WorkspaceRecordRouteError('POS_ADVANCED_RECORD_NOT_FOUND', 'Registro do PDV avançado não encontrado.'); }
function text(value: unknown) { return typeof value === 'string' ? value : undefined; }
function isUniqueViolation(error: unknown) { if (!error || typeof error !== 'object') return false; const value = error as { code?: unknown; cause?: { code?: unknown } }; return value.code === '23505' || value.cause?.code === '23505'; }
function assertRecordBusinessUnitAccess(request: FastifyRequest | undefined, _resource: WorkspaceRecordResource, record: WorkspaceRecordData) { if (!request || record.businessUnitId === undefined || record.businessUnitId === null) return; const ids = [...new Set(request.authContext?.businessUnitIds ?? [])]; if (typeof record.businessUnitId !== 'string' || !ids.includes(record.businessUnitId)) throw new WorkspaceRecordRouteError('POS_ADVANCED_BUSINESS_UNIT_FORBIDDEN', 'Você não possui acesso a esta unidade.', 403); }
