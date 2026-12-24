import type { DeveloperApiKeyRepository } from './developer-api-key.repository.js';
import type { DeveloperApiKeyAuditEvent, DeveloperApiKeyRecord, DeveloperApiKeyScope } from './developer-api-key.types.js';

export class InMemoryDeveloperApiKeyRepository implements DeveloperApiKeyRepository {
  readonly records: DeveloperApiKeyRecord[] = [];
  readonly audit: DeveloperApiKeyAuditEvent[] = [];

  async list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]> {
    return this.records.filter((record) => sameScope(record, scope)).map(cloneRecord);
  }

  async findById(scope: DeveloperApiKeyScope, id: string): Promise<DeveloperApiKeyRecord | undefined> {
    const record = this.records.find((item) => item.id === id && sameScope(item, scope));
    return record ? cloneRecord(record) : undefined;
  }

  async findByDigest(digest: string): Promise<DeveloperApiKeyRecord | undefined> {
    const record = this.records.find((item) => item.tokenDigest === digest);
    return record ? cloneRecord(record) : undefined;
  }

  async countActiveByCreator(scope: DeveloperApiKeyScope, createdBy: string, now: Date): Promise<number> {
    return this.records.filter((record) => sameScope(record, scope) && record.createdBy === createdBy && record.active && (!record.expiresAt || record.expiresAt > now)).length;
  }

  async create(record: DeveloperApiKeyRecord, audit: DeveloperApiKeyAuditEvent, withCreate?: () => Promise<void>): Promise<DeveloperApiKeyRecord> {
    await withCreate?.();
    this.records.push(cloneRecord(record));
    this.audit.push({ ...audit });
    return cloneRecord(record);
  }

  async update(input: Parameters<DeveloperApiKeyRepository['update']>[0]): Promise<DeveloperApiKeyRecord | undefined> {
    const index = this.records.findIndex((item) => item.id === input.id && sameScope(item, input.scope));
    if (index < 0) return undefined;
    const current = this.records[index]!;
    const updated = { ...current, ...input.patch(cloneRecord(current)) };
    await input.withChange?.({ before: cloneRecord(current), after: cloneRecord(updated) });
    this.records[index] = cloneRecord(updated);
    this.audit.push({ ...input.audit });
    return cloneRecord(updated);
  }

  async recordAuthentication(input: Parameters<DeveloperApiKeyRepository['recordAuthentication']>[0]): Promise<void> {
    const record = this.records.find((item) => item.id === input.record.id);
    if (record) record.lastUsedAt = input.usedAt;
    this.audit.push({ ...input.audit });
  }

  async recordAudit(event: DeveloperApiKeyAuditEvent): Promise<void> { this.audit.push({ ...event }); }
  async shutdown(): Promise<void> {}
}

function sameScope(record: DeveloperApiKeyRecord, scope: DeveloperApiKeyScope): boolean {
  return record.tenantId === scope.tenantId && record.companyId === scope.companyId;
}

function cloneRecord(record: DeveloperApiKeyRecord): DeveloperApiKeyRecord {
  return { ...record, permissions: [...record.permissions], ipAllowlist: [...record.ipAllowlist] };
}
