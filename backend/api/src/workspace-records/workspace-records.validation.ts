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
  // F2-I3: 'products' saiu (catálogo novo, `/api/catalog/items`); a rota antiga responde 410 sem ler o corpo.
  // F3-C5: categorias e centros de custo antigos também (cadastros do razão, `/api/finance/categories` e
  // `/api/finance/cost-centers`).
  'health-score-settings': healthScoreSettingsSchema,
} satisfies Partial<Record<WorkspaceRecordResource, z.ZodType<WorkspaceRecordData>>>;

export function validateWorkspaceDomainRecord(resource: WorkspaceRecordResource, data: WorkspaceRecordData, mode: 'create' | 'update'): WorkspaceRecordData {
  // SEG-13: a conversa de cada pessoa com a Sofia é gravada pelo próprio sistema, nunca pela tela nem pela API.
  if (resource === 'whatsapp' && data.provider === 'web_chat') {
    throw new WorkspaceRecordValidationError('WHATSAPP_PROVIDER_RESERVED', 'O canal web_chat é o do chat com a Sofia e não se grava por aqui. Informe o canal da conversa com o cliente.');
  }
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

/*
 * F3-C5: a trava do título antigo que veio da venda ou da comissão (`assertFinanceRecordChange`,
 * `SALE_RECEIVABLE_LOCKED_FIELDS`, `COMMISSION_PAYABLE_LOCKED_FIELDS`) saiu junto com o financeiro antigo.
 * A mesma regra vale no razão: `finance/ledger/origin-locks.ts` (B3) e o banco.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
