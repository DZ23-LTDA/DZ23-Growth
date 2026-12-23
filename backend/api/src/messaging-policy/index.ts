import { DrizzleMessagingConsentRepository } from './consent.repository.js';
import { DrizzleMessagingTemplatesRepository } from './templates.repository.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { MessagingTemplatesRepository } from './templates.repository.js';

export * from './policy.js';
export * from './opt-out-words.js';
export * from './consent.repository.js';
export * from './consent.service.js';
export * from './templates.repository.js';
export * from './templates.service.js';
export * from './in-memory-messaging-policy.repository.js';

/** F7-A3: consentimento e modelos no Postgres. Todo método recebe a transação de quem chama; nenhum abre conexão. */
export class DrizzleMessagingPolicyRepository extends DrizzleMessagingConsentRepository implements MessagingTemplatesRepository<DatabaseTransaction> {
  private readonly catalog = new DrizzleMessagingTemplatesRepository();

  readonly findTemplate: MessagingTemplatesRepository<DatabaseTransaction>['findTemplate'] = (...args) => this.catalog.findTemplate(...args);
  readonly listTemplates: MessagingTemplatesRepository<DatabaseTransaction>['listTemplates'] = (...args) => this.catalog.listTemplates(...args);
  readonly snapshotMark: MessagingTemplatesRepository<DatabaseTransaction>['snapshotMark'] = (...args) => this.catalog.snapshotMark(...args);
  readonly replaceTemplates: MessagingTemplatesRepository<DatabaseTransaction>['replaceTemplates'] = (...args) => this.catalog.replaceTemplates(...args);
}
