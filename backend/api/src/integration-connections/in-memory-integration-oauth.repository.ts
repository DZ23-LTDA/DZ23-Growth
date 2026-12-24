import type {
  IntegrationOAuthGrantRepository,
  IntegrationOAuthStateRepository,
} from "./integration-oauth.repository.js";
import type {
  IntegrationOAuthActorScope,
  IntegrationOAuthGrantRecord,
  IntegrationOAuthProviderId,
  IntegrationOAuthStateRecord,
} from "./integration-oauth.types.js";
import type { IntegrationScope } from "./integration-connection.types.js";

export class InMemoryIntegrationOAuthStateRepository implements IntegrationOAuthStateRepository {
  private readonly records = new Map<string, IntegrationOAuthStateRecord>();

  async create(record: IntegrationOAuthStateRecord): Promise<void> {
    if ([...this.records.values()].some((item) => item.stateHash === record.stateHash)) {
      throw new Error("INTEGRATION_OAUTH_STATE_DUPLICATE");
    }
    this.records.set(record.id, cloneState(record));
  }

  async consume(
    scope: IntegrationOAuthActorScope,
    providerId: IntegrationOAuthProviderId,
    stateHash: string,
    consumedAt: Date,
  ): Promise<IntegrationOAuthStateRecord | null> {
    const found = [...this.records.values()].find((record) =>
      record.tenantId === scope.tenantId
      && record.companyId === scope.companyId
      && record.actorId === scope.actorId
      && record.providerId === providerId
      && record.stateHash === stateHash
      && !record.consumedAt
      && record.expiresAt > consumedAt);
    if (!found) return null;
    found.consumedAt = consumedAt;
    return cloneState(found);
  }

  async deleteExpired(before: Date): Promise<number> {
    let deleted = 0;
    for (const [id, record] of this.records) {
      if (record.expiresAt < before) {
        this.records.delete(id);
        deleted += 1;
      }
    }
    return deleted;
  }
}

export class InMemoryIntegrationOAuthGrantRepository implements IntegrationOAuthGrantRepository {
  private readonly records = new Map<string, IntegrationOAuthGrantRecord>();

  async find(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
  ): Promise<IntegrationOAuthGrantRecord | null> {
    const record = this.records.get(key(scope, providerId));
    return record ? cloneGrant(record) : null;
  }

  async upsert(record: IntegrationOAuthGrantRecord): Promise<IntegrationOAuthGrantRecord> {
    this.records.set(key(record, record.providerId), cloneGrant(record));
    return cloneGrant(record);
  }

  async refresh(record: IntegrationOAuthGrantRecord, expectedVersion: number): Promise<IntegrationOAuthGrantRecord | null> {
    const current = this.records.get(key(record, record.providerId));
    if (!current || current.id !== record.id || current.status !== "active" || current.version !== expectedVersion) return null;
    return this.upsert(record);
  }

  async revoke(
    scope: IntegrationScope,
    providerId: IntegrationOAuthProviderId,
    revokedAt: Date,
  ): Promise<IntegrationOAuthGrantRecord | null> {
    const record = this.records.get(key(scope, providerId));
    if (!record) return null;
    record.status = "revoked";
    record.revokedAt = revokedAt;
    record.updatedAt = revokedAt;
    return cloneGrant(record);
  }
}

function key(scope: IntegrationScope, providerId: string): string {
  return `${scope.tenantId}\u0000${scope.companyId}\u0000${providerId}`;
}

function cloneState(record: IntegrationOAuthStateRecord): IntegrationOAuthStateRecord {
  return structuredClone(record);
}

function cloneGrant(record: IntegrationOAuthGrantRecord): IntegrationOAuthGrantRecord {
  return structuredClone(record);
}
