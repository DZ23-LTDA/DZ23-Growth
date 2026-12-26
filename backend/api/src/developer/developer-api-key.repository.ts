import type {
  DeveloperApiKeyAuditEvent,
  DeveloperApiKeyRecord,
  DeveloperApiKeyScope,
} from './developer-api-key.types.js';

export interface DeveloperApiKeyRepository {
  list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]>;
  findById(scope: DeveloperApiKeyScope, id: string): Promise<DeveloperApiKeyRecord | undefined>;
  /** Chaves ativas cujo segredo a pessoa conhece (criou, ou renovou por último), em qualquer empresa. */
  listActiveCreatedBy(userId: string): Promise<DeveloperApiKeyRecord[]>;
  findByDigest(digest: string): Promise<DeveloperApiKeyRecord | undefined>;
  create(record: DeveloperApiKeyRecord, audit: DeveloperApiKeyAuditEvent): Promise<DeveloperApiKeyRecord>;
  update(input: {
    scope: DeveloperApiKeyScope;
    id: string;
    patch: Partial<DeveloperApiKeyRecord>;
    audit: DeveloperApiKeyAuditEvent;
  }): Promise<DeveloperApiKeyRecord | undefined>;
  recordAuthentication(input: {
    record: DeveloperApiKeyRecord;
    usedAt: Date;
    audit: DeveloperApiKeyAuditEvent;
  }): Promise<void>;
  recordAudit(event: DeveloperApiKeyAuditEvent): Promise<void>;
  shutdown(): Promise<void>;
}
