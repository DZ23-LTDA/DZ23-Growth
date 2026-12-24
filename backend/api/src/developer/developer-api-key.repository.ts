import type {
  DeveloperApiKeyAuditEvent,
  DeveloperApiKeyRecord,
  DeveloperApiKeyScope,
} from './developer-api-key.types.js';
import type { DatabaseTransaction } from '../database/index.js';

/** A chave como estava, lida sob trava, e como ficou. */
export type DeveloperApiKeyChange = { before: DeveloperApiKeyRecord; after: DeveloperApiKeyRecord };

export interface DeveloperApiKeyRepository {
  list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]>;
  findById(scope: DeveloperApiKeyScope, id: string): Promise<DeveloperApiKeyRecord | undefined>;
  findByDigest(digest: string): Promise<DeveloperApiKeyRecord | undefined>;
  /** F7-C2 (R-F7-63): quantas chaves ativas e no prazo esta pessoa criou nesta empresa. Param quando ela sai. */
  countActiveByCreator(scope: DeveloperApiKeyScope, createdBy: string, now: Date): Promise<number>;
  /** `withCreate` roda na transação da criação; se falhar, a chave não existe. */
  create(record: DeveloperApiKeyRecord, audit: DeveloperApiKeyAuditEvent, withCreate?: (transaction?: DatabaseTransaction) => Promise<void>): Promise<DeveloperApiKeyRecord>;
  update(input: {
    scope: DeveloperApiKeyScope;
    id: string;
    /** Calculado sobre a chave travada: duas mudanças ao mesmo tempo não leem o mesmo "antes". */
    patch: (current: DeveloperApiKeyRecord) => Partial<DeveloperApiKeyRecord>;
    audit: DeveloperApiKeyAuditEvent;
    /** Roda na transação da mudança; se falhar, nada muda. */
    withChange?: (change: DeveloperApiKeyChange, transaction?: DatabaseTransaction) => Promise<void>;
  }): Promise<DeveloperApiKeyRecord | undefined>;
  recordAuthentication(input: {
    record: DeveloperApiKeyRecord;
    usedAt: Date;
    audit: DeveloperApiKeyAuditEvent;
  }): Promise<void>;
  recordAudit(event: DeveloperApiKeyAuditEvent): Promise<void>;
  shutdown(): Promise<void>;
}
