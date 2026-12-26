import { and, count, desc, eq, gt, isNull, or } from 'drizzle-orm';

import { developerApiKeyAuditEvents, developerApiKeys } from './developer-api-key.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { DeveloperApiKeyRepository } from './developer-api-key.repository.js';
import type { DeveloperApiKeyAuditEvent, DeveloperApiKeyRecord, DeveloperApiKeyScope } from './developer-api-key.types.js';

export class DrizzleDeveloperApiKeyRepository implements DeveloperApiKeyRepository {
  constructor(private readonly database: DatabaseService) {}

  async list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]> {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(developerApiKeys).where(and(
      eq(developerApiKeys.tenantId, scope.tenantId),
      eq(developerApiKeys.companyId, scope.companyId),
    )).orderBy(desc(developerApiKeys.createdAt)));
    return rows.map(fromRow);
  }

  async findById(scope: DeveloperApiKeyScope, id: string): Promise<DeveloperApiKeyRecord | undefined> {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(developerApiKeys).where(and(
      eq(developerApiKeys.id, id),
      eq(developerApiKeys.tenantId, scope.tenantId),
      eq(developerApiKeys.companyId, scope.companyId),
    )));
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async findByDigest(digest: string): Promise<DeveloperApiKeyRecord | undefined> {
    // Autenticação da chave: ainda sem inquilino; a política mostra só a chave deste digest.
    const rows = await this.database.withRlsContext({ keys: { 'dz23.developer_api_key_digest': digest } }, (tx) => tx.select().from(developerApiKeys).where(eq(developerApiKeys.tokenDigest, digest)));
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async countActiveByCreator(scope: DeveloperApiKeyScope, createdBy: string, now: Date): Promise<number> {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select({ total: count() }).from(developerApiKeys).where(and(
      eq(developerApiKeys.tenantId, scope.tenantId),
      eq(developerApiKeys.companyId, scope.companyId),
      eq(developerApiKeys.createdBy, createdBy),
      eq(developerApiKeys.active, true),
      or(isNull(developerApiKeys.expiresAt), gt(developerApiKeys.expiresAt, now)),
    )));
    return Number(rows[0]?.total ?? 0);
  }

  async create(record: DeveloperApiKeyRecord, audit: DeveloperApiKeyAuditEvent, withCreate?: (transaction?: DatabaseTransaction) => Promise<void>): Promise<DeveloperApiKeyRecord> {
    return this.database.withTenantScope(record, async (tx) => {
      const rows = await tx.insert(developerApiKeys).values(toInsert(record)).returning();
      await tx.insert(developerApiKeyAuditEvents).values(toAuditInsert(audit));
      if (!rows[0]) throw new Error('DEVELOPER_API_KEY_WRITE_FAILED');
      await withCreate?.(tx);
      return fromRow(rows[0]);
    });
  }

  async update(input: Parameters<DeveloperApiKeyRepository['update']>[0]): Promise<DeveloperApiKeyRecord | undefined> {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const [locked] = await tx.select().from(developerApiKeys).where(and(
        eq(developerApiKeys.id, input.id),
        eq(developerApiKeys.tenantId, input.scope.tenantId),
        eq(developerApiKeys.companyId, input.scope.companyId),
      )).for('update');
      if (!locked) return undefined;
      const before = fromRow(locked);
      const rows = await tx.update(developerApiKeys).set(toUpdate(input.patch(before))).where(and(
        eq(developerApiKeys.id, input.id),
        eq(developerApiKeys.tenantId, input.scope.tenantId),
        eq(developerApiKeys.companyId, input.scope.companyId),
      )).returning();
      if (!rows[0]) return undefined;
      const after = fromRow(rows[0]);
      await tx.insert(developerApiKeyAuditEvents).values(toAuditInsert(input.audit));
      await input.withChange?.({ before, after }, tx);
      return after;
    });
  }

  async recordAuthentication(input: Parameters<DeveloperApiKeyRepository['recordAuthentication']>[0]): Promise<void> {
    await this.database.withTenantScope(input.record, async (tx) => {
      await tx.update(developerApiKeys).set({ lastUsedAt: input.usedAt, updatedAt: input.usedAt }).where(and(
        eq(developerApiKeys.id, input.record.id),
        eq(developerApiKeys.tenantId, input.record.tenantId),
        eq(developerApiKeys.companyId, input.record.companyId),
      ));
      await tx.insert(developerApiKeyAuditEvents).values(toAuditInsert(input.audit));
    });
  }

  async recordAudit(event: DeveloperApiKeyAuditEvent): Promise<void> {
    // Recusa sem chave conhecida grava auditoria sem inquilino (permitida só para INSERT).
    await this.database.withRlsContext({ tenantId: event.tenantId, companyId: event.companyId }, (tx) => tx.insert(developerApiKeyAuditEvents).values(toAuditInsert(event)));
  }

  async shutdown(): Promise<void> {}
}

function toInsert(record: DeveloperApiKeyRecord): typeof developerApiKeys.$inferInsert {
  return {
    ...record,
    description: record.description ?? null,
    expiresAt: record.expiresAt ?? null,
    lastUsedAt: record.lastUsedAt ?? null,
  };
}

function toUpdate(patch: Partial<DeveloperApiKeyRecord>): Partial<typeof developerApiKeys.$inferInsert> {
  const result: Partial<typeof developerApiKeys.$inferInsert> = { ...patch };
  if ('description' in patch) result.description = patch.description ?? null;
  if ('expiresAt' in patch) result.expiresAt = patch.expiresAt ?? null;
  if ('lastUsedAt' in patch) result.lastUsedAt = patch.lastUsedAt ?? null;
  return result;
}

function toAuditInsert(event: DeveloperApiKeyAuditEvent): typeof developerApiKeyAuditEvents.$inferInsert {
  return {
    ...event,
    tenantId: event.tenantId ?? null,
    companyId: event.companyId ?? null,
    apiKeyId: event.apiKeyId ?? null,
    actorId: event.actorId ?? null,
    reasonCode: event.reasonCode ?? null,
    permission: event.permission ?? null,
    sourceIpHash: event.sourceIpHash ?? null,
    channelKeyHash: event.channelKeyHash ?? null,
    routeTenantId: event.routeTenantId ?? null,
    routeCompanyId: event.routeCompanyId ?? null,
  };
}

function fromRow(row: typeof developerApiKeys.$inferSelect): DeveloperApiKeyRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    environment: row.environment as DeveloperApiKeyRecord['environment'],
    prefix: row.prefix,
    maskedToken: row.maskedToken,
    tokenDigest: row.tokenDigest,
    permissions: Array.isArray(row.permissions) ? row.permissions as DeveloperApiKeyRecord['permissions'] : [],
    ipAllowlist: Array.isArray(row.ipAllowlist) ? row.ipAllowlist as string[] : [],
    active: row.active,
    ...(row.expiresAt ? { expiresAt: row.expiresAt } : {}),
    ...(row.lastUsedAt ? { lastUsedAt: row.lastUsedAt } : {}),
    createdBy: row.createdBy,
    secretHeldBy: row.secretHeldBy,
    // Valor que este código não conhece fica no limite menor.
    usageKind: row.usageKind === 'sistema' ? 'sistema' : 'ia',
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}
