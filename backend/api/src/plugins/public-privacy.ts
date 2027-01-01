import { randomUUID } from 'node:crypto';

import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { userPasskeys } from '../auth/passkeys/index.js';
import { authSessions, defaultSessionAuditRetentionPolicy, defaultSessionRetentionPolicy } from '../auth/sessions/index.js';
import { sofiaRetentionPolicy } from '../ai/sofia/index.js';
import { successResponse } from '../core/responses.js';
import { privacyAuditEvents, privacyErasureRequests } from '../privacy/index.js';
import { requireAuthentication } from '../security/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { WorkspaceLayout } from '../workspace-records/personal-layout.js';
import type { FastifyInstance } from 'fastify';

const requestSchema = z.object({ reason: z.string().trim().max(500).optional(), confirm: z.literal(true) }).strict();
const requestParamsSchema = z.object({ id: z.string().uuid() }).strict();
const REVIEW_SLA_DAYS = 15;

// F0-C4: dado pessoal é do usuário; a política RLS exige o usuário da transação e, quando há
// inquilino, o inquilino também.
function withPrivacyScope<T>(
  app: FastifyInstance,
  userId: string,
  tenantId: string | undefined,
  handler: (transaction: DatabaseTransaction) => Promise<T>,
): Promise<T> {
  return app.database.withRlsContext({ tenantId, keys: { 'dz23.privacy_user_id': userId } }, handler);
}

export async function registerPublicPrivacyRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const limited = { config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 5), timeWindow: config.get('RATE_LIMIT_WINDOW') } } };

  app.get('/api/privacy/export', { ...limited, schema: securedSchema('Exporta os dados pessoais do usuário autenticado') }, async (request) => {
    const actor = requireAuthentication(request);
    const tenantId = requireTenantId(actor.tenantId);
    const db = app.database.getClient();
    const profile = await app.users.getUserById(actor.id);
    if (!profile) return successResponse({ exportedAt: new Date().toISOString(), profile: null }, request.id);
    const [tenantResult, companyResult, sessions, passkeys, erasureRequests] = await Promise.all([
      db.execute(sql`SELECT * FROM list_user_tenant_memberships(${actor.id})`),
      db.execute(sql`SELECT * FROM list_user_company_memberships(${actor.id})`),
      app.database.withSessionScope({ userId: actor.id }, (transaction) => (
        transaction.select({ id: authSessions.id, tenantId: authSessions.tenantId, companyId: authSessions.companyId, role: authSessions.role, status: authSessions.status, deviceLabel: authSessions.deviceLabel, createdAt: authSessions.createdAt, updatedAt: authSessions.updatedAt, expiresAt: authSessions.expiresAt, revokedAt: authSessions.revokedAt, lastUsedAt: authSessions.lastUsedAt }).from(authSessions).where(eq(authSessions.userId, actor.id))
      )),
      db.select({ id: userPasskeys.id, name: userPasskeys.name, deviceType: userPasskeys.deviceType, backedUp: userPasskeys.backedUp, createdAt: userPasskeys.createdAt, lastUsedAt: userPasskeys.lastUsedAt, suspendedAt: userPasskeys.suspendedAt }).from(userPasskeys).where(eq(userPasskeys.userId, actor.id)),
      // Exportação LGPD: os pedidos do próprio usuário em todos os inquilinos (política por usuário).
      withPrivacyScope(app, actor.id, undefined, (tx) => tx.select().from(privacyErasureRequests).where(eq(privacyErasureRequests.userId, actor.id)).orderBy(desc(privacyErasureRequests.requestedAt))),
    ]);
    const companies = companyResult.rows.map(mapCompanyMembership);
    // FIX-J2: favoritos, recentes e preferências do menu são da pessoa, em cada empresa em que ela tem vínculo; uma leitura por vez.
    const menuShortcuts: Array<{ tenantId: string; companyId: string } & WorkspaceLayout> = [];
    for (const { tenantId: ownerTenantId, companyId } of companies) {
      const scope = { tenantId: String(ownerTenantId), companyId: String(companyId) };
      const layout = await app.workspaceRecords.exportLayout({ ...scope, userId: actor.id });
      if (layout) menuShortcuts.push({ ...scope, ...layout });
    }
    const exportedAt = new Date().toISOString();
    await withPrivacyScope(app, actor.id, tenantId, (tx) => tx.insert(privacyAuditEvents).values({ id: randomUUID(), userId: actor.id, tenantId, action: 'personal_data_exported', status: 'success', metadata: { format: 'json', exportedAt } }));
    return successResponse({
      exportedAt,
      scope: 'authenticated_user_personal_data',
      profile: {
        id: profile.id,
        email: profile.email,
        name: profile.profile.displayName,
        status: profile.status,
        avatarUrl: profile.profile.avatarUrl ?? null,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
      },
      memberships: {
        tenants: tenantResult.rows.map(mapTenantMembership),
        companies,
      },
      menuShortcuts,
      security: { sessions, passkeys },
      privacy: { erasureRequests, retentionPolicy: publicRetentionPolicy() },
    }, request.id);
  });

  app.get('/api/privacy/retention-policy', { schema: securedSchema('Consulta a política efetiva de retenção') }, async (request) => {
    requireAuthentication(request);
    return successResponse(publicRetentionPolicy(), request.id);
  });

  app.get('/api/privacy/erasure-requests', { schema: securedSchema('Lista solicitações de exclusão do usuário') }, async (request) => {
    const actor = requireAuthentication(request);
    const tenantId = requireTenantId(actor.tenantId);
    const rows = await withPrivacyScope(app, actor.id, tenantId, (tx) => tx.select().from(privacyErasureRequests).where(and(eq(privacyErasureRequests.userId, actor.id), eq(privacyErasureRequests.tenantId, tenantId))).orderBy(desc(privacyErasureRequests.requestedAt)));
    return successResponse({ requests: rows }, request.id);
  });

  app.post('/api/privacy/erasure-requests', { ...limited, schema: securedSchema('Solicita revisão para exclusão dos dados', requestBody) }, async (request) => {
    const actor = requireAuthentication(request);
    const tenantId = requireTenantId(actor.tenantId);
    const body = requestSchema.parse(request.body);
    const [existing] = await withPrivacyScope(app, actor.id, tenantId, (tx) => tx.select().from(privacyErasureRequests).where(and(eq(privacyErasureRequests.userId, actor.id), eq(privacyErasureRequests.tenantId, tenantId), eq(privacyErasureRequests.status, 'pending_review'))).limit(1));
    if (existing) return successResponse({ request: existing, created: false }, request.id);
    const now = new Date();
    const reviewDueAt = new Date(now.getTime() + REVIEW_SLA_DAYS * 86_400_000);
    const result = await withPrivacyScope(app, actor.id, tenantId, async (tx) => {
      const [row] = await tx.insert(privacyErasureRequests).values({ id: randomUUID(), userId: actor.id, tenantId, status: 'pending_review', reason: body.reason || null, requestedAt: now, reviewDueAt }).onConflictDoNothing().returning();
      if (!row) {
        const [concurrent] = await tx.select().from(privacyErasureRequests).where(and(eq(privacyErasureRequests.userId, actor.id), eq(privacyErasureRequests.tenantId, tenantId), eq(privacyErasureRequests.status, 'pending_review'))).limit(1);
        if (!concurrent) throw new Error('PRIVACY_ERASURE_REQUEST_FAILED');
        return { request: concurrent, created: false };
      }
      await tx.insert(privacyAuditEvents).values({ id: randomUUID(), userId: actor.id, tenantId, action: 'erasure_requested', status: 'accepted', metadata: { requestId: row.id, reviewSlaDays: REVIEW_SLA_DAYS } });
      return { request: row, created: true };
    });
    return successResponse(result, request.id);
  });

  app.delete('/api/privacy/erasure-requests/:id', { ...limited, schema: { ...securedSchema('Cancela uma solicitação de exclusão pendente'), params: idParams } }, async (request) => {
    const actor = requireAuthentication(request);
    const tenantId = requireTenantId(actor.tenantId);
    const { id } = requestParamsSchema.parse(request.params);
    const cancelled = await withPrivacyScope(app, actor.id, tenantId, async (tx) => {
      const [row] = await tx.update(privacyErasureRequests).set({ status: 'cancelled', resolvedAt: new Date() }).where(and(eq(privacyErasureRequests.id, id), eq(privacyErasureRequests.userId, actor.id), eq(privacyErasureRequests.tenantId, tenantId), eq(privacyErasureRequests.status, 'pending_review'))).returning();
      if (!row) return undefined;
      await tx.insert(privacyAuditEvents).values({ id: randomUUID(), userId: actor.id, tenantId, action: 'erasure_cancelled', status: 'cancelled', metadata: { requestId: row.id } });
      return row;
    });
    if (!cancelled) return successResponse({ cancelled: false }, request.id);
    return successResponse({ cancelled: true, request: cancelled }, request.id);
  });
}

function publicRetentionPolicy() {
  return {
    version: '2026-07-27',
    reviewSlaDays: REVIEW_SLA_DAYS,
    categories: [
      { category: 'expired_sessions', retentionDays: defaultSessionRetentionPolicy.expiredSessionRetentionDays },
      { category: 'revoked_sessions', retentionDays: defaultSessionRetentionPolicy.revokedSessionRetentionDays },
      { category: 'session_audit', retentionDays: defaultSessionAuditRetentionPolicy.defaultRetentionDays },
      { category: 'critical_security_audit', retentionDays: defaultSessionAuditRetentionPolicy.criticalEventRetentionDays },
      ...Object.values(sofiaRetentionPolicy.defaultRules).map((rule) => ({ category: `sofia_memory_${rule.sensitivity}`, retentionDays: rule.retentionDays })),
    ],
  };
}

function mapTenantMembership(raw: Record<string, unknown>) {
  return {
    id: raw.id,
    tenantId: raw.tenant_id,
    userId: raw.user_id,
    role: raw.role,
    status: raw.status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function mapCompanyMembership(raw: Record<string, unknown>) {
  return {
    id: raw.id,
    tenantId: raw.tenant_id,
    companyId: raw.company_id,
    userId: raw.user_id,
    role: raw.role,
    status: raw.status,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

const requestBody = { type: 'object', additionalProperties: false, required: ['confirm'], properties: { confirm: { type: 'boolean', const: true }, reason: { type: 'string', maxLength: 500 } } } as const;
const idParams = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;
const envelope = { type: 'object', required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'], additionalProperties: false, properties: { success: { type: 'boolean', const: true }, data: { type: 'object', additionalProperties: true }, error: { type: 'null' }, meta: { type: 'object', additionalProperties: true }, requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' } } } as const;
const errorEnvelope = { type: 'object', additionalProperties: true } as const;
function securedSchema(summary: string, body?: object) { return { tags: ['privacy'], summary, security: [{ bearerAuth: [] }], ...(body ? { body } : {}), response: { 200: envelope, 400: errorEnvelope, 401: errorEnvelope, 429: errorEnvelope } }; }
function requireTenantId(tenantId: string | undefined): string { if (!tenantId) throw Object.assign(new Error('Organização obrigatória.'), { statusCode: 403, code: 'PRIVACY_TENANT_REQUIRED' }); return tenantId; }
