import argon2 from 'argon2';
import { z } from 'zod';

import { filterByAccess, requireWorkspaceAccess } from '../../access-control/require-access.js';
import { auditedRecordWritesFor } from '../../audit-trail/workspace-record-audit.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { listAllWorkspaceRecordItems, resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { WorkspaceRecordRouteError } from '../workspace-records/index.js';
import { requirePosModule } from './pos-module.js';
import { posCompanyQuerySchema, posIdParamsSchema } from './pos.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../../workspace-records/index.js';
import type { PosSale } from '../../pos/index.js';

const itemSchema = z.object({
  productId: z.string().min(1).max(200), name: z.string().min(1).max(500),
  quantity: z.number().positive(), unitPrice: z.number().nonnegative(), discount: z.number().nonnegative().optional(),
}).passthrough();
const idempotencySchema = z.string().trim().min(8).max(200);
const suspendedSchema = z.object({ operator: z.string().trim().min(1).max(200), clientId: z.string().max(200).optional(), vendor: z.string().max(200).optional(), items: z.array(itemSchema).min(1).max(500), discount: z.number().nonnegative().default(0), observations: z.string().max(2_000).optional(), idempotencyKey: idempotencySchema }).strict();
const quoteSchema = z.object({ validUntil: z.string().date(), clientId: z.string().max(200).optional(), clientName: z.string().max(500).optional(), vendor: z.string().max(200).optional(), items: z.array(itemSchema).min(1).max(500), discount: z.number().nonnegative().default(0), total: z.number().nonnegative(), notes: z.string().max(2_000).optional(), idempotencyKey: idempotencySchema }).strict();
const quotePatchSchema = z.object({ status: z.enum(['aberto', 'convertido', 'expirado', 'cancelado']), convertedSaleId: z.string().max(200).optional() }).strict();
const returnSchema = z.object({ saleId: z.string().uuid(), operator: z.string().trim().min(1).max(200), refundMethod: z.enum(['dinheiro', 'pix', 'debito', 'credito', 'vale', 'voucher', 'fiado', 'crediario', 'link']), reason: z.enum(['defeito', 'arrependimento', 'troca', 'outro']), notes: z.string().max(2_000).optional(), exchangeSaleId: z.string().uuid().optional(), idempotencyKey: idempotencySchema }).strict();
const commissionRuleSchema = z.object({ vendor: z.string().trim().min(1).max(200), percent: z.number().positive().max(100), scope: z.enum(['geral', 'produto', 'servico']), productId: z.string().uuid().optional() }).strict();
const commissionSchema = z.object({ saleId: z.string().uuid(), idempotencyKey: idempotencySchema }).strict();
const operatorSchema = z.object({ name: z.string().trim().min(1).max(200), pin: z.string().regex(/^\d{4,8}$/u), role: z.enum(['operador', 'supervisor', 'gerente']) }).strict();
const verifyOperatorSchema = z.object({ pin: z.string().regex(/^\d{4,8}$/u) }).strict();
const auditActionSchema = z.enum(['abertura_caixa', 'fechamento_caixa', 'sangria', 'suprimento', 'venda_finalizada', 'cancelamento', 'desconto_manual', 'alteracao_preco', 'venda_sem_estoque', 'reimpressao', 'troca', 'devolucao', 'abertura_gaveta', 'fechamento_divergente', 'suspender_venda', 'retomar_venda', 'orcamento_criado', 'orcamento_convertido', 'comissao_paga']);
const auditSchema = z.object({ operator: z.string().trim().min(1).max(200), action: auditActionSchema, reference: z.string().max(200).optional(), amount: z.number().optional(), details: z.string().max(2_000).optional() }).strict();

const resources = ['pos-suspended-sales', 'pos-quotes', 'pos-returns', 'pos-commission-rules', 'pos-commissions', 'pos-operators', 'pos-audit'] as const satisfies readonly WorkspaceRecordResource[];

export async function handleGetPosAdvanced(request: FastifyRequest, app: FastifyInstance) {
  const scope = resolveScope(request, 'workspace:data:read');
  await requirePosModule(app, scope);
  // F1-FIX3 item 7 (risco 2): cada lista só com o que o perfil vê (orçamento → vendas; o resto → PDV).
  const values = await Promise.all(resources.map(async (resource) => filterByAccess(
    request, resource, await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource }),
  )));
  const data = Object.fromEntries(resources.map((resource, index) => [keyFor(resource), values[index]!.filter((item) => resource !== 'pos-suspended-sales' || item.status === 'suspended').map((item) => resource === 'pos-operators' ? publicOperator(item) : item)]));
  return successResponse(data, request.id);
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
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, resource, 'delete'); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params);
  await requireRecord(app, scope, resource, id, request, 'delete');
  if (!await auditedRecordWritesFor(request, app).delete({ ...scope, resource, id, actorId: actor.id })) throw notFound();
  await audit(request, app, scope, actor.id, { operator: actor.id, action: `${resource}_removed`, reference: id });
  return successResponse({ deleted: true, id }, request.id);
}

export async function handleCreateQuote(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-quotes', 'create'); await requirePosModule(app, scope); const body = quoteSchema.parse(request.body);
  const sequence = (await app.workspaceRecords.list({ ...scope, resource: 'pos-quotes', page: 1, pageSize: 1 })).total + 1;
  const { record, created } = await createIdempotent(request, app, scope, 'pos-quotes', body.idempotencyKey, actor.id, { ...body, number: String(sequence).padStart(4, '0'), status: 'aberto' });
  if (created) await audit(request, app, scope, actor.id, { operator: body.vendor ?? actor.id, action: 'orcamento_criado', reference: String(record.number), amount: body.total });
  return successResponse(record, request.id);
}

export async function handleUpdateQuote(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-quotes', 'edit'); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params); const body = quotePatchSchema.parse(request.body);
  await requireRecord(app, scope, 'pos-quotes', id, request, 'edit');
  const record = await auditedRecordWritesFor(request, app).update({ ...scope, resource: 'pos-quotes', id, actorId: actor.id, data: { ...body, statusUpdatedAt: new Date().toISOString() } });
  if (!record) throw notFound();
  await audit(request, app, scope, actor.id, { operator: actor.id, action: `orcamento_${body.status}`, reference: text(record.number) ?? id, amount: number(record.total) });
  return successResponse(record, request.id);
}

export async function handleCreateReturn(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-returns', 'create'); await requirePosModule(app, scope); const body = returnSchema.parse(request.body);
  const repeated = await findIdempotent(app, scope, 'pos-returns', body.idempotencyKey); if (repeated) return successResponse(repeated, request.id);
  const sale = (await app.pos.listSales(scope)).find((item) => item.id === body.saleId && item.status === 'concluida'); if (!sale) throw new WorkspaceRecordRouteError('POS_RETURN_SALE_NOT_FOUND', 'Venda concluída não encontrada para devolução.');
  const prior = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-returns' }); if (prior.some((item) => item.saleId === body.saleId)) throw new WorkspaceRecordRouteError('POS_RETURN_ALREADY_RECORDED', 'Esta venda já possui devolução ou troca registrada.', 409);
  const payload = { ...body, items: sale.items, refundAmount: sale.total };
  let result: Awaited<ReturnType<typeof createIdempotent>>; try { result = await createIdempotent(request, app, scope, 'pos-returns', body.idempotencyKey, actor.id, payload); } catch (error) { if (isUniqueViolation(error)) throw new WorkspaceRecordRouteError('POS_RETURN_ALREADY_RECORDED', 'Esta venda já possui devolução ou troca registrada.', 409); throw error; }
  const { record, created } = result;
  if (created) await audit(request, app, scope, actor.id, { operator: body.operator, action: body.reason === 'troca' ? 'troca' : 'devolucao', reference: body.saleId, amount: sale.total });
  return successResponse(record, request.id);
}

export async function handleCreateCommissionRule(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-commission-rules', 'create'); await requirePosModule(app, scope); const body = commissionRuleSchema.parse(request.body);
  return successResponse(await auditedRecordWritesFor(request, app).create({ ...scope, resource: 'pos-commission-rules', actorId: actor.id, data: { ...body, ownerId: actor.id } }), request.id);
}

export async function handleCreateCommission(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-commissions', 'create'); await requirePosModule(app, scope); const body = commissionSchema.parse(request.body);
  const repeated = await findIdempotent(app, scope, 'pos-commissions', body.idempotencyKey); if (repeated) return successResponse(repeated, request.id);
  const sale = (await app.pos.listSales(scope)).find((item) => item.id === body.saleId && item.status === 'concluida'); if (!sale?.vendor) throw new WorkspaceRecordRouteError('POS_COMMISSION_SALE_NOT_FOUND', 'Venda concluída com vendedor não encontrada.');
  const record = await createCommissionForSale(request, app, scope, sale, actor.id, body.idempotencyKey);
  if (!record) throw new WorkspaceRecordRouteError('POS_COMMISSION_RULE_NOT_FOUND', 'Nenhuma regra de comissão aplicável foi encontrada.', 409);
  return successResponse(record, request.id);
}

export async function createCommissionForSale(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, sale: PosSale, actorId: string, idempotencyKey: string): Promise<WorkspaceRecordData | undefined> {
  if (!sale.vendor) return undefined;
  const repeated = await findIdempotent(app, scope, 'pos-commissions', idempotencyKey);
  if (repeated) return repeated;
  const prior = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-commissions' });
  const existing = prior.find((item) => item.saleId === sale.id);
  if (existing) return existing;
  const [rules, products] = await Promise.all([
    listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-commission-rules' }),
    listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'products' }),
  ]);
  const computed = computeSaleCommission(sale, rules, products);
  if (!computed) return undefined;
  try {
    return (await createIdempotent(request, app, scope, 'pos-commissions', idempotencyKey, actorId, { saleId: sale.id, idempotencyKey, vendor: sale.vendor, ...computed, paid: false })).record;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const concurrent = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'pos-commissions' });
    return concurrent.find((item) => item.saleId === sale.id);
  }
}

export function computeSaleCommission(sale: PosSale, rules: WorkspaceRecordData[], products: WorkspaceRecordData[]): { base: number; percent: number; amount: number; breakdown: WorkspaceRecordData[] } | undefined {
  if (!sale.vendor) return undefined;
  const vendorRules = rules.filter((rule) => rule.vendor === sale.vendor && number(rule.percent));
  if (vendorRules.length === 0) return undefined;
  const productById = new Map(products.map((product) => [product.id, product]));
  const factor = sale.subtotal > 0 ? Math.max(0, Math.min(1, sale.total / sale.subtotal)) : 1;
  const breakdown = sale.items.flatMap((item) => {
    const product = productById.get(item.productId);
    const catalogScope = product?.catalogType === 'service' ? 'servico' : 'produto';
    const rule = vendorRules.find((candidate) => candidate.productId === item.productId)
      ?? vendorRules.find((candidate) => candidate.scope === catalogScope && !candidate.productId)
      ?? vendorRules.find((candidate) => candidate.scope === 'geral');
    const percent = number(rule?.percent);
    if (!percent) return [];
    const base = Number((Math.max(0, item.unitPrice * item.quantity - (item.discount ?? 0)) * factor).toFixed(2));
    const amount = Number(((base * percent) / 100).toFixed(2));
    return [{ productId: item.productId, name: item.name, scope: catalogScope, base, percent, amount }];
  });
  if (breakdown.length === 0) return undefined;
  const base = Number(breakdown.reduce((sum, item) => sum + Number(item.base), 0).toFixed(2));
  const amount = Number(breakdown.reduce((sum, item) => sum + Number(item.amount), 0).toFixed(2));
  return { base, percent: base > 0 ? Number(((amount / base) * 100).toFixed(4)) : 0, amount, breakdown };
}

export async function handlePayCommission(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request); const scope = resolveScope(request, 'workspace:data:write'); await requireWorkspaceAccess(request, 'pos-commissions', 'edit'); await requirePosModule(app, scope); const { id } = posIdParamsSchema.parse(request.params);
  await requireRecord(app, scope, 'pos-commissions', id, request, 'edit');
  const record = await auditedRecordWritesFor(request, app).update({ ...scope, resource: 'pos-commissions', id, actorId: actor.id, data: { paid: true, paidAt: new Date().toISOString() } });
  if (!record) throw notFound();
  await audit(request, app, scope, actor.id, { operator: actor.id, action: 'comissao_paga', reference: id, amount: number(record.amount) });
  return successResponse(record, request.id);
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
 * perfil "só os seus" mexe só no que criou (`ownerId`); registro antigo sem dono, para ele, nega
 * (ACCESS_OWN_ONLY, falha fechada). A ação em si já foi conferida antes do corpo.
 */
async function requireRecord(app: FastifyInstance, scope: { tenantId: string; companyId: string; businessUnitIds?: string[] }, resource: WorkspaceRecordResource, id: string, request: FastifyRequest, action: 'edit' | 'delete') {
  const record = await app.workspaceRecords.get({ ...scope, resource, id }); if (!record) throw notFound();
  assertRecordBusinessUnitAccess(request, resource, record);
  await requireWorkspaceAccess(request, resource, action, record);
  return record;
}
// F1-FIX5 item 2.7: toda escrita do PDV em workspace_records grava a trilha na mesma transação.
async function audit(request: FastifyRequest, app: FastifyInstance, scope: { tenantId: string; companyId: string }, actorId: string, data: WorkspaceRecordData) { return auditedRecordWritesFor(request, app).create({ ...scope, resource: 'pos-audit', actorId, data: { ...data, actorId, ownerId: actorId } }); }
function publicOperator(record: WorkspaceRecordData) { const { pinHash: _pinHash, ...safe } = record; return safe; }
function keyFor(resource: typeof resources[number]) { return ({ 'pos-suspended-sales': 'suspended', 'pos-quotes': 'quotes', 'pos-returns': 'returns', 'pos-commission-rules': 'commissionRules', 'pos-commissions': 'commissions', 'pos-operators': 'operators', 'pos-audit': 'audit' } as const)[resource]; }
function notFound() { return new WorkspaceRecordRouteError('POS_ADVANCED_RECORD_NOT_FOUND', 'Registro do PDV avançado não encontrado.'); }
function text(value: unknown) { return typeof value === 'string' ? value : undefined; }
function number(value: unknown) { return typeof value === 'number' ? value : undefined; }
function isUniqueViolation(error: unknown) { if (!error || typeof error !== 'object') return false; const value = error as { code?: unknown; cause?: { code?: unknown } }; return value.code === '23505' || value.cause?.code === '23505'; }
function assertRecordBusinessUnitAccess(request: FastifyRequest | undefined, _resource: WorkspaceRecordResource, record: WorkspaceRecordData) { if (!request || record.businessUnitId === undefined || record.businessUnitId === null) return; const ids = [...new Set(request.authContext?.businessUnitIds ?? [])]; if (typeof record.businessUnitId !== 'string' || !ids.includes(record.businessUnitId)) throw new WorkspaceRecordRouteError('POS_ADVANCED_BUSINESS_UNIT_FORBIDDEN', 'Você não possui acesso a esta unidade.', 403); }
