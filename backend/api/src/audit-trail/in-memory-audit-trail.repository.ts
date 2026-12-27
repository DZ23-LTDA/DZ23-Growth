import { randomUUID } from 'node:crypto';

import { LEGAL_HOLD_ACTIONS } from './audit-trail.query.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { AuditTrailEvent, AuditTrailInsertRow, AuditTrailRepository, AuditTrailScope } from './audit-trail.repository.js';
import type { AuditTrailCursor, AuditTrailFilters, AuditTrailListedEvent, AuditTrailQueryRepository } from './audit-trail.query.js';

/**
 * F1-D3: trilha em memória (testes e desenvolvimento sem banco), com o mesmo contrato do Postgres:
 * escopo obrigatório na leitura, ordem `occurred_at` desc + `id` desc e cursor estrito. Só
 * inserção: não há como alterar nem apagar um evento. Em produção sem banco nunca é usada
 * (`SelectingAuditTrailRepository` falha fechado).
 */
export class InMemoryAuditTrailStore implements AuditTrailRepository, AuditTrailQueryRepository {
  private readonly events: AuditTrailListedEvent[] = [];
  private sequence = 0;

  /** Cópia das linhas gravadas, na ordem de gravação. */
  get rows(): AuditTrailInsertRow[] {
    return this.events.map(({ id: _id, occurredAt: _occurredAt, cursor: _cursor, ...row }) => ({ ...row }));
  }

  async insert(row: AuditTrailInsertRow): Promise<void> {
    // Microssegundos crescentes: eventos gravados no mesmo milissegundo continuam ordenados.
    const occurredAt = new Date();
    this.sequence = (this.sequence + 1) % 1000;
    const precise = `${occurredAt.toISOString().slice(0, 23)}${String(this.sequence).padStart(3, '0')}Z`;
    const id = randomUUID();
    this.events.push({ ...structuredClone(row), id, occurredAt, cursor: { occurredAt: precise, id } });
  }

  /** Em memória não existe transação: grava direto (quem chama já está "antes de confirmar"). */
  async insertInTransaction(_transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
    await this.insert(row);
  }

  async listByRecord(scope: AuditTrailScope, resource: string, recordId: string, limit = 100): Promise<AuditTrailEvent[]> {
    return this.inScope(scope)
      .filter((event) => event.resource === resource && event.recordId === recordId)
      .sort(compareDesc)
      .slice(0, Math.min(Math.max(Math.trunc(limit), 1), 100))
      .map(({ cursor: _cursor, ...event }) => structuredClone(event));
  }

  async list(scope: AuditTrailScope, filters: AuditTrailFilters, after: AuditTrailCursor | null, limit: number): Promise<AuditTrailListedEvent[]> {
    return this.inScope(scope)
      .filter((event) => !filters.from || event.occurredAt >= filters.from)
      .filter((event) => !filters.to || event.occurredAt < filters.to)
      .filter((event) => !filters.actorId || event.actorId === filters.actorId)
      .filter((event) => !filters.resource || event.resource === filters.resource)
      .filter((event) => !filters.recordId || event.recordId === filters.recordId)
      .filter((event) => !filters.withoutLegalHolds || !LEGAL_HOLD_ACTIONS.test(event.action))
      .sort(compareDesc)
      .filter((event) => !after || compareDesc(event, { cursor: after }) > 0)
      .slice(0, limit)
      .map((event) => structuredClone(event));
  }

  private inScope(scope: AuditTrailScope): AuditTrailListedEvent[] {
    return this.events.filter((event) => event.tenantId === scope.tenantId && event.companyId === scope.companyId);
  }
}

function compareDesc(left: { cursor: AuditTrailCursor }, right: { cursor: AuditTrailCursor }): number {
  if (left.cursor.occurredAt !== right.cursor.occurredAt) return left.cursor.occurredAt < right.cursor.occurredAt ? 1 : -1;
  if (left.cursor.id === right.cursor.id) return 0;
  return left.cursor.id < right.cursor.id ? 1 : -1;
}
