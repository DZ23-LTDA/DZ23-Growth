import { InMemoryWhatsAppNumbers } from "../whatsapp/whatsapp-number-claims.js";

import type { IntegrationConnectionRepository } from "./integration-connection.repository.js";
import type {
  IntegrationAuditEvent,
  IntegrationAuditRecorder,
  IntegrationConnectionRecord,
  IntegrationProviderId,
  IntegrationScope,
} from "./integration-connection.types.js";

function key(scope: IntegrationScope, providerId: IntegrationProviderId): string {
  return `${scope.tenantId}\u0000${scope.companyId}\u0000${providerId}`;
}

function clone(record: IntegrationConnectionRecord): IntegrationConnectionRecord {
  return {
    ...record,
    credential: { ...record.credential },
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
    lastTestedAt: new Date(record.lastTestedAt),
  };
}

export class InMemoryIntegrationConnectionRepository
  implements IntegrationConnectionRepository
{
  private readonly records = new Map<string, IntegrationConnectionRecord>();

  constructor(
    private readonly numbers = new InMemoryWhatsAppNumbers(),
    private readonly audit?: IntegrationAuditRecorder,
  ) {}

  async findById(id: string): Promise<IntegrationConnectionRecord | null> {
    const record = [...this.records.values()].find((candidate) => candidate.id === id);
    return record ? clone(record) : null;
  }

  async find(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
  ): Promise<IntegrationConnectionRecord | null> {
    const record = this.records.get(key(scope, providerId));
    return record ? clone(record) : null;
  }

  async list(scope: IntegrationScope): Promise<IntegrationConnectionRecord[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.tenantId === scope.tenantId &&
          record.companyId === scope.companyId,
      )
      .sort((left, right) => left.providerId.localeCompare(right.providerId))
      .map(clone);
  }

  async upsert(record: IntegrationConnectionRecord, claim?: { whatsappNumber: string }): Promise<IntegrationConnectionRecord> {
    if (claim) this.numbers.claim(record, "meta_whatsapp", claim.whatsappNumber);
    const stored = clone(record);
    this.records.set(key(record, record.providerId), stored);
    return clone(stored);
  }

  async hasWhatsAppNumber(scope: IntegrationScope): Promise<boolean> {
    return this.numbers.has(scope, "meta_whatsapp");
  }

  async delete(
    scope: IntegrationScope,
    providerId: IntegrationProviderId,
    event?: IntegrationAuditEvent,
  ): Promise<boolean> {
    const record = this.records.get(key(scope, providerId));
    if (!record || record.managedAccountId) return false;
    if (event) await this.audit?.record({ ...event, connectionId: record.id });
    if (providerId === "meta_whatsapp") this.numbers.release(scope, "meta_whatsapp");
    return this.records.delete(key(scope, providerId));
  }
}
