import { z } from 'zod';

import { workspaceRecordResources } from './workspace-records.types.js';

import type { WorkspaceRecordData, WorkspaceRecordResource } from './workspace-records.types.js';
import type { MembershipContext } from '../membership/index.js';

const allowedResources = new Set<string>(workspaceRecordResources);
const blockedSecretKeys = new Set(['apikey', 'authorization', 'cookie', 'password', 'passwordhash', 'refreshtoken', 'secret', 'sessiontoken', 'token']);

export type WorkspaceRecordScope = { tenantId: string; companyId: string };

export class WorkspaceRecordValidationError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) { super(message); this.name = 'WorkspaceRecordValidationError'; }
}

export function parseWorkspaceRecordResource(value: string): WorkspaceRecordResource {
  if (!allowedResources.has(value)) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_RESOURCE_UNSUPPORTED', 'Workspace resource is not supported.', 404);
  return value as WorkspaceRecordResource;
}

export function resolveWorkspaceRecordScope(membershipContext: MembershipContext | undefined, requestedCompanyId?: string): WorkspaceRecordScope {
  if (!membershipContext) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_MEMBERSHIP_REQUIRED', 'Workspace membership context is required.', 401);
  // F1-C3 (risco 1): o escopo de dados é a empresa ATIVA da sessão. Outra empresa, mesmo do mesmo
  // inquilino e com vínculo, só pela troca de sessão (POST /api/auth/session/company, F1-E1).
  if (membershipContext.companyId && requestedCompanyId !== undefined && requestedCompanyId !== membershipContext.companyId) {
    throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_COMPANY_DENIED', 'Esta empresa não é a da sua sessão. Troque de empresa para ver os dados dela.', 403);
  }
  const companyId = requestedCompanyId ?? membershipContext.companyId ?? membershipContext.allowedCompanyIds[0];
  if (!companyId) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_COMPANY_REQUIRED', 'Workspace company context is required.');
  if (!membershipContext.allowedCompanyIds.includes(companyId)) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_COMPANY_DENIED', 'Workspace company is not available for this user.', 403);
  return { tenantId: membershipContext.tenantId, companyId };
}

export function sanitizeWorkspaceRecordData(value: unknown): WorkspaceRecordData {
  if (!isPlainObject(value)) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_BODY_INVALID', 'Workspace record body must be an object.');
  assertNoSecretFields(value);
  const { tenantId: _tenantId, companyId: _companyId, deletedAt: _deletedAt, ...rest } = value;
  return { ...rest };
}

export function assertNoSecretFields(value: unknown, path: string[] = []): void {
  if (Array.isArray(value)) { value.forEach((item, index) => assertNoSecretFields(item, [...path, String(index)])); return; }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, '');
    if (blockedSecretKeys.has(normalized)) throw new WorkspaceRecordValidationError('WORKSPACE_RECORD_SECRET_FIELD_BLOCKED', 'Workspace records cannot store secrets, tokens, cookies, passwords or raw hashes.');
    assertNoSecretFields(child, [...path, key]);
  }
}

const money = z.coerce.number().finite().min(0).max(10_000_000);
const shortText = z.string().trim().min(1).max(160);
const isoDateTime = z.string().datetime({ offset: true });
const isoDate = z.string().date();
const healthScoreSettingsSchema = z.object({
  recordType: z.literal('health_score_settings'),
  weights: z.object({
    engajamento: z.number().finite().min(0).max(1),
    financeiro: z.number().finite().min(0).max(1),
    suporte: z.number().finite().min(0).max(1),
    recencia: z.number().finite().min(0).max(1),
  }).strict(),
  thresholds: z.object({
    critical: z.number().int().min(0).max(100),
    atRisk: z.number().int().min(0).max(100),
    neutral: z.number().int().min(0).max(100),
    healthy: z.number().int().min(0).max(100),
  }).strict(),
  overrides: z.record(z.string().trim().min(1).max(160), z.number().finite().min(0).max(100))
    .refine((value) => Object.keys(value).length <= 10_000, 'Too many health score overrides.'),
}).strict();
const productInventoryMetadataSchema = z.object({
  name: shortText.optional(),
  category: z.string().trim().max(160).optional(),
  price: money.optional(),
  stock: z.coerce.number().finite().min(0).max(1_000_000_000).optional(),
  sku: z.string().trim().max(160).optional(),
  description: z.string().trim().max(10_000).optional(),
  imageUrl: z.string().url().refine((value) => new URL(value).protocol === 'https:', 'Product image URL must use HTTPS.').optional(),
  active: z.boolean().optional(),
  catalogType: z.enum(['product', 'service']).optional(),
  skillFields: z.record(z.string(), z.string().max(10_000)).optional(),
  minStock: z.coerce.number().finite().min(0).max(1_000_000_000).optional(),
  cost: money.optional(),
  supplier: z.string().trim().max(160).optional(),
  retailKind: z.enum(['simple', 'variant', 'kit']).optional(),
  parentProductId: z.string().trim().uuid().nullable().optional(),
  variantLabel: z.string().trim().min(1).max(160).nullable().optional(),
  kitItems: z.array(z.object({ productId: z.string().trim().uuid(), quantity: z.coerce.number().finite().gt(0).max(1_000_000) }).strict()).min(1).max(100).nullable().optional(),
  promotion: z.object({ label: z.string().trim().min(1).max(160), price: money, startsAt: isoDateTime, endsAt: isoDateTime, status: z.enum(['ativa', 'inativa']) }).strict().nullable().optional(),
}).strict();
const domainSchemas = {
  'projects': z.object({
    name: shortText,
    businessUnitId: z.string().trim().uuid().optional(),
    description: z.string().trim().max(10_000).optional(),
    clientId: z.string().trim().uuid().optional(),
    clientName: shortText.optional(),
    ownerId: z.string().trim().min(1).max(160).optional(),
    ownerName: shortText.optional(),
    startDate: isoDate.optional(),
    dueDate: isoDate.optional(),
    status: z.enum(['planejamento', 'ativo', 'pausado', 'concluido', 'cancelado']),
    priority: z.enum(['baixa', 'media', 'alta', 'urgente']).optional(),
    progress: z.coerce.number().int().min(0).max(100).default(0),
    budget: money.optional(),
    tags: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  }).strict(),
  'calendar': z.object({
    title: shortText,
    businessUnitId: z.string().trim().uuid().optional(),
    clientId: z.string().trim().uuid().optional(),
    productId: z.string().trim().uuid().optional(),
    dealId: z.string().trim().uuid().optional(),
    professional: shortText,
    professionalId: z.string().trim().min(1).max(200),
    startAt: isoDateTime,
    durationMin: z.coerce.number().int().min(5).max(1_440),
    status: z.enum(['agendado', 'confirmado', 'concluido', 'cancelado', 'faltou']),
    type: z.enum(['reuniao', 'demo', 'ligacao', 'visita', 'servico', 'outro']).optional(),
    origin: z.enum(['manual', 'crm', 'inbox', 'tarefa', 'modulo']).optional(),
    notes: z.string().trim().max(5_000).optional(),
  }).strict(),
  'products': productInventoryMetadataSchema,
  'finance-categories': z.object({ name: shortText }).strict(),
  'finance-cost-centers': z.object({ name: shortText }).strict(),
  'health-score-settings': healthScoreSettingsSchema,
} satisfies Partial<Record<WorkspaceRecordResource, z.ZodType<WorkspaceRecordData>>>;

export function validateWorkspaceDomainRecord(resource: WorkspaceRecordResource, data: WorkspaceRecordData, mode: 'create' | 'update'): WorkspaceRecordData {
  const schema = domainSchemas[resource as keyof typeof domainSchemas];
  if (!schema) return data;
  const parsed = mode === 'update' ? schema.partial().strict().parse(data) : schema.parse(data);
  const record = parsed as WorkspaceRecordData;
  if (resource === 'health-score-settings') {
    const thresholds = record.thresholds as { critical?: number; atRisk?: number; neutral?: number; healthy?: number } | undefined;
    if (thresholds && thresholds.critical !== undefined && thresholds.atRisk !== undefined && thresholds.neutral !== undefined && thresholds.healthy !== undefined
      && !(thresholds.critical < thresholds.atRisk && thresholds.atRisk < thresholds.neutral && thresholds.neutral < thresholds.healthy)) {
      throw new WorkspaceRecordValidationError('HEALTH_SCORE_THRESHOLDS_INVALID', 'Health score thresholds must be strictly increasing.');
    }
  }
  return record;
}

/**
 * F2-C5: o título a receber que veio da venda (`origin: 'venda'`, criado pelo
 * `SalesReceivablesAdapter`) é alterado pela venda, nunca pelo Financeiro: valor, cliente, pessoa,
 * venda, origem e parcela ficam travados e o título não é excluído. A baixa (`status`, `paidAt`,
 * `paidAmount`) e o novo vencimento continuam livres. Campo reenviado com o MESMO valor passa (o
 * formulário do Financeiro manda o título inteiro). E a origem `venda` só nasce pela venda: a API de
 * registros não cria nem converte título para ela.
 *
 * `change`: corpo da criação/edição; `null` = exclusão. `previous`: o registro antes (ausente na criação).
 */
export const SALE_RECEIVABLE_LOCKED_FIELDS = ['amount', 'amountCents', 'customer', 'partyId', 'saleId', 'origin', 'installment', 'direction', 'effectKey'] as const;
/**
 * F2-FIX1 (achados 1 e 6 da auditoria da onda 3): o título a pagar do pagamento de comissão
 * (`origin: 'comissao'`, criado por `commission-payables.adapter.ts`) trava como o da venda. Excluir,
 * mudar valor ou trocar o vendedor dele deixava cancelar o pagamento e pagar a comissão de novo. A
 * baixa continua livre; o cancelamento do pagamento é pelas Comissões. Nos dois, título cancelado não
 * reabre (cancelada → aberta/paga): a venda/o pagamento cancelado já devolveu o efeito.
 */
/**
 * F2-FIX3 (achado 3): o vencimento (`dueAt`) do título da comissão também trava — valor e vencimento
 * devem bater com o pagamento (`commission_payouts`). O mesmo dia em outro formato (data ou data e
 * hora) conta como igual (o formulário do Financeiro reenvia o título inteiro).
 */
export const COMMISSION_PAYABLE_LOCKED_FIELDS = ['amount', 'amountCents', 'customer', 'partyId', 'salespersonId', 'payoutId', 'origin', 'direction', 'effectKey', 'dueAt'] as const;
const SALE_RECEIVABLE_NUMERIC_FIELDS = new Set<string>(['amount', 'amountCents', 'installment']);
const DATE_FIELDS = new Set<string>(['dueAt']);
const CANCELLED_STATUSES = new Set<unknown>(['cancelada', 'cancelado']);

export function assertFinanceRecordChange(
  resource: WorkspaceRecordResource,
  previous: WorkspaceRecordData | undefined,
  change: WorkspaceRecordData | null,
): void {
  if (resource !== 'finance') return;
  if (previous?.origin === 'venda') {
    const saleNumber = previous.saleNumber;
    const origin = typeof saleNumber === 'number' || (typeof saleNumber === 'string' && saleNumber.trim() !== '')
      ? `da Venda nº ${String(saleNumber).trim()}`
      : 'de uma venda';
    assertLockedTitle(previous, change, SALE_RECEIVABLE_LOCKED_FIELDS, 'RECEIVABLE_FROM_SALE_LOCKED', `Este título veio ${origin}`, 'Altere pela venda.');
    // F2-FIX3 (achado 1): cancelar o título da venda é só pelo cancelamento da venda. Cancelado aqui,
    // a parcela saía do esperado e a comissão "por recebimento" era liberada sem o dinheiro entrar.
    if (change !== null && isCancelled(change.status) && !isCancelled(previous.status)) {
      throw new WorkspaceRecordValidationError('RECEIVABLE_FROM_SALE_LOCKED',
        `Este título veio ${origin} e só é cancelado pelo cancelamento da venda. Cancele a venda em Vendas.`, 409);
    }
    return;
  }
  if (previous?.origin === 'comissao') {
    assertLockedTitle(previous, change, COMMISSION_PAYABLE_LOCKED_FIELDS, 'PAYABLE_FROM_COMMISSION_LOCKED',
      'Este título veio de um pagamento de comissão', 'Altere pelas Comissões (cancele o pagamento lá).');
    // F2-FIX9 (onda 4): como o da venda (FIX3), cancelar o título da comissão é só pelas Comissões
    // (desfazer o pagamento). Cancelado aqui, o pagamento seguia valendo sem o título a pagar.
    if (change !== null && isCancelled(change.status) && !isCancelled(previous.status)) {
      throw new WorkspaceRecordValidationError('PAYABLE_FROM_COMMISSION_LOCKED',
        'Este título veio de um pagamento de comissão e só é cancelado pelas Comissões. Desfaça o pagamento em Comissões.', 409);
    }
    return;
  }
  if (change?.origin === 'venda') {
    throw new WorkspaceRecordValidationError(
      'RECEIVABLE_SALE_ORIGIN_RESERVED',
      'Título com origem "venda" só nasce pela venda. Registre a venda em Vendas ou use outra origem.',
      422,
    );
  }
  if (change?.origin === 'comissao') {
    throw new WorkspaceRecordValidationError(
      'PAYABLE_COMMISSION_ORIGIN_RESERVED',
      'Título com origem "comissao" só nasce pelo pagamento de comissão. Pague em Comissões ou use outra origem.',
      422,
    );
  }
}

/** Título travado: exclusão, campo travado com outro valor ou reabertura de cancelado → 409. */
function assertLockedTitle(
  previous: WorkspaceRecordData,
  change: WorkspaceRecordData | null,
  lockedFields: readonly string[],
  code: string,
  origin: string,
  nextStep: string,
): void {
  const changed = change === null
    || lockedFields.some((field) => Object.prototype.hasOwnProperty.call(change, field) && !sameFieldValue(field, previous[field], change[field]));
  if (changed || change === null) throw new WorkspaceRecordValidationError(code, `${origin}. ${nextStep}`, 409);
  // F2-FIX9: mesma normalização (caixa/espaço) do `isCancelled`; "Cancelada " gravado não abre brecha.
  const reopened = isCancelled(previous.status)
    && Object.prototype.hasOwnProperty.call(change, 'status') && !isCancelled(change.status);
  if (reopened) throw new WorkspaceRecordValidationError(code, `${origin} e foi cancelado; título cancelado não pode ser reaberto. ${nextStep}`, 409);
}

function isCancelled(status: unknown): boolean {
  return typeof status === 'string' && CANCELLED_STATUSES.has(status.trim().toLowerCase());
}

function sameFieldValue(field: string, before: unknown, after: unknown): boolean {
  if (DATE_FIELDS.has(field)) {
    const left = calendarDay(before);
    const right = calendarDay(after);
    if (left !== null && right !== null) return left === right;
  }
  if (SALE_RECEIVABLE_NUMERIC_FIELDS.has(field)) {
    const left = typeof before === 'string' ? Number(before.trim()) : before;
    const right = typeof after === 'string' ? Number(after.trim()) : after;
    if (typeof left === 'number' && typeof right === 'number' && Number.isFinite(left) && Number.isFinite(right)) return left === right;
  }
  return JSON.stringify(before) === JSON.stringify(after);
}

const BUSINESS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * Dia do vencimento (AAAA-MM-DD): data pura como está; data e hora ISO, o dia em São Paulo (o que a
 * tela mostra — `2027-01-10T00:00:00.000Z` é dia 09 aqui). Outra coisa: `null` (compara o texto).
 */
function calendarDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(text)) return text;
  if (!/^\d{4}-\d{2}-\d{2}T/u.test(text)) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : BUSINESS_DAY.format(parsed);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
