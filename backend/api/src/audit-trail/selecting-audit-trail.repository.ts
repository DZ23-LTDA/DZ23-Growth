import { DEFAULT_BUSINESS_TIME_ZONE } from '../companies/business-time-zone.js';
import { DrizzleAuditTrailRepository } from './audit-trail.repository.js';
import { DrizzleAuditTrailQueryRepository } from './audit-trail.query.js';
import { InMemoryAuditTrailStore } from './in-memory-audit-trail.repository.js';

import type { ConfigService } from '../config/config.service.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AuditTrailEvent, AuditTrailInsertRow, AuditTrailRepository, AuditTrailScope } from './audit-trail.repository.js';
import type { AuditTrailCursor, AuditTrailFilters, AuditTrailListedEvent, AuditTrailQueryRepository } from './audit-trail.query.js';

/**
 * F1-D3: escolhe a trilha a cada chamada, no padrão das fábricas de `auth/`:
 *   - banco conectado → Postgres;
 *   - sem banco FORA de produção → memória (desenvolvimento e testes sem banco);
 *   - sem banco EM produção → erro (falha fechada: a escrita que depende do evento não acontece).
 * Gravação na transação de quem chama sempre vai para o Postgres (só existe transação com banco).
 */
export class SelectingAuditTrailRepository implements AuditTrailRepository, AuditTrailQueryRepository {
  private readonly memory = new InMemoryAuditTrailStore();
  private readonly postgres: DrizzleAuditTrailRepository;
  private readonly postgresQuery: DrizzleAuditTrailQueryRepository;

  constructor(private readonly config: Pick<ConfigService, 'get'>, private readonly database: DatabaseService) {
    this.postgres = new DrizzleAuditTrailRepository(database);
    this.postgresQuery = new DrizzleAuditTrailQueryRepository(database);
  }

  async insert(row: AuditTrailInsertRow): Promise<void> {
    if (await this.connected()) return this.postgres.insert(row);
    return this.fallback().insert(row);
  }

  async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
    return this.postgres.insertInTransaction(transaction, row);
  }

  async listByRecord(scope: AuditTrailScope, resource: string, recordId: string, limit?: number): Promise<AuditTrailEvent[]> {
    if (await this.connected()) return this.postgres.listByRecord(scope, resource, recordId, limit);
    return this.fallback().listByRecord(scope, resource, recordId, limit);
  }

  async list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number): Promise<AuditTrailListedEvent[]> {
    if (await this.connected()) return this.postgresQuery.list(scope, filters, after, limit);
    return this.fallback().list(scope, filters, after, limit);
  }

  /** FUSO-3: com banco, o fuso da empresa; sem banco (só fora de produção), o padrão do produto. */
  async businessTimeZone(scope: AuditTrailScope): Promise<string> {
    if (await this.connected()) return this.postgresQuery.businessTimeZone(scope);
    this.fallback();
    return DEFAULT_BUSINESS_TIME_ZONE;
  }

  private async connected(): Promise<boolean> {
    return this.database.health().then((health) => health.status === 'connected').catch(() => false);
  }

  private fallback(): InMemoryAuditTrailStore {
    if (this.config.get('NODE_ENV') === 'production') {
      throw new Error('AUDIT_TRAIL_UNAVAILABLE: banco fora do ar; a trilha de auditoria não grava em memória em produção.');
    }
    return this.memory;
  }
}
