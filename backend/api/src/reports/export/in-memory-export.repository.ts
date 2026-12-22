import { randomUUID } from 'node:crypto';

import type { AuditEvent, AuditRequest, AuditSink } from '../../audit-trail/audit-trail.service.js';
import type {
  ExportScope, ReadyValues, ReportExportBackend, ReportExportRepository, ReportExportRow, RequesterMembership,
} from './export.repository.js';

/**
 * F6-D2: os pedidos de exportação em memória (testes e app sem banco). Mesmas regras do Postgres que importam ao serviço:
 * tudo filtrado por inquilino e empresa (a "RLS" daqui), chave de idempotência única por (empresa, quem pediu), transição
 * de estado só a partir do estado certo, transação "tudo ou nada" (o que a função gravou volta se ela lançar) e uma
 * pessoa nunca pega o pedido que outra transação aberta já pegou (`gerando`).
 */
export type InMemoryExportTx = { readonly memoria: true; readonly id: number };

const scoped = (row: ReportExportRow, scope: ExportScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const copy = (row: ReportExportRow): ReportExportRow => structuredClone(row);

class InMemoryReportExportRepository implements ReportExportRepository<InMemoryExportTx> {
  constructor(private readonly store: Map<string, ReportExportRow>, private readonly members: Map<string, RequesterMembership>) {}

  async insert(_tx: InMemoryExportTx, row: ReportExportRow): Promise<boolean> {
    if (row.idempotencyKey !== null && [...this.store.values()].some((other) => scoped(other, row) && other.requestedBy === row.requestedBy
      && other.idempotencyKey === row.idempotencyKey)) return false;
    this.store.set(row.id, copy(row));
    return true;
  }

  async findByIdempotency(_tx: InMemoryExportTx, scope: ExportScope, requestedBy: string, key: string): Promise<ReportExportRow | null> {
    const found = [...this.store.values()].find((row) => scoped(row, scope) && row.requestedBy === requestedBy && row.idempotencyKey === key);
    return found ? copy(found) : null;
  }

  async get(_tx: InMemoryExportTx, scope: ExportScope, id: string): Promise<ReportExportRow | null> {
    const found = this.store.get(id);
    return found && scoped(found, scope) ? copy(found) : null;
  }

  async list(_tx: InMemoryExportTx, scope: ExportScope, filter: { requestedBy?: string; limit: number }): Promise<ReportExportRow[]> {
    return [...this.store.values()]
      .filter((row) => scoped(row, scope) && (filter.requestedBy === undefined || row.requestedBy === filter.requestedBy))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id))
      .slice(0, filter.limit)
      .map(copy);
  }

  async claimNext(_tx: InMemoryExportTx, scope: ExportScope, input: { now: Date; staleBefore: Date; actor: string }): Promise<ReportExportRow | null> {
    const candidate = [...this.store.values()]
      .filter((row) => scoped(row, scope) && (row.status === 'pendente' || (row.status === 'gerando' && row.updatedAt < input.staleBefore.toISOString())))
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))[0];
    if (!candidate) return null;
    candidate.status = 'gerando';
    candidate.attempts += 1;
    candidate.updatedAt = input.now.toISOString();
    candidate.updatedBy = input.actor;
    return copy(candidate);
  }

  async markReady(_tx: InMemoryExportTx, scope: ExportScope, id: string, values: ReadyValues): Promise<boolean> {
    const row = this.store.get(id);
    if (!row || !scoped(row, scope) || row.status !== 'gerando') return false;
    Object.assign(row, {
      status: 'pronto', rowCount: values.rowCount, byteSize: values.byteSize, sha256: values.sha256, storageKey: values.storageKey,
      expiresAt: values.expiresAt, finishedAt: values.finishedAt, accessScope: values.accessScope, errorCode: null, updatedAt: values.finishedAt, updatedBy: values.actor,
    });
    return true;
  }

  async markFailed(_tx: InMemoryExportTx, scope: ExportScope, id: string, values: { errorCode: string; finishedAt: string; actor: string }): Promise<boolean> {
    const row = this.store.get(id);
    if (!row || !scoped(row, scope) || row.status !== 'gerando') return false;
    Object.assign(row, { status: 'falhou', errorCode: values.errorCode, finishedAt: values.finishedAt, updatedAt: values.finishedAt, updatedBy: values.actor });
    return true;
  }

  async nextExpired(_tx: InMemoryExportTx, scope: ExportScope, now: Date): Promise<ReportExportRow | null> {
    const found = [...this.store.values()]
      .filter((row) => scoped(row, scope) && row.status === 'pronto' && row.expiresAt !== null && row.expiresAt <= now.toISOString())
      .sort((left, right) => (left.expiresAt ?? '').localeCompare(right.expiresAt ?? '') || left.id.localeCompare(right.id))[0];
    return found ? copy(found) : null;
  }

  async markExpired(_tx: InMemoryExportTx, scope: ExportScope, id: string, values: { at: string; actor: string }): Promise<boolean> {
    const row = this.store.get(id);
    if (!row || !scoped(row, scope) || row.status !== 'pronto') return false;
    Object.assign(row, { status: 'expirado', updatedAt: values.at, updatedBy: values.actor });
    return true;
  }

  async requesterMembership(_tx: InMemoryExportTx, scope: ExportScope, userId: string): Promise<RequesterMembership | null> {
    const found = this.members.get(`${scope.tenantId}\u0000${scope.companyId}\u0000${userId}`);
    return found ? { ...found, businessUnitIds: [...found.businessUnitIds] } : null;
  }
}

export class InMemoryReportExportBackend implements ReportExportBackend<InMemoryExportTx> {
  private readonly store = new Map<string, ReportExportRow>();
  private readonly members = new Map<string, RequesterMembership>();
  private sequence = 0;
  readonly repository: ReportExportRepository<InMemoryExportTx> = new InMemoryReportExportRepository(this.store, this.members);

  /** Cópia das linhas gravadas (para conferência nos testes). */
  get rows(): ReportExportRow[] {
    return [...this.store.values()].map(copy);
  }

  async transaction<T>(_scope: ExportScope, work: (tx: InMemoryExportTx) => Promise<T>): Promise<T> {
    const before = new Map([...this.store.entries()].map(([id, row]) => [id, copy(row)]));
    this.sequence += 1;
    try {
      return await work({ memoria: true, id: this.sequence });
    } catch (error) {
      this.store.clear();
      for (const [id, row] of before) this.store.set(id, row);
      throw error;
    }
  }

  async recordAudit(sink: AuditSink, request: AuditRequest, event: AuditEvent): Promise<void> {
    await sink.record(request, event);
  }

  /** Vínculo ativo de uma pessoa (papel e unidades) — o que o Postgres leria em `company_memberships`. */
  setMember(scope: ExportScope, userId: string, membership: RequesterMembership): void {
    this.members.set(`${scope.tenantId}\u0000${scope.companyId}\u0000${userId}`, { ...membership, businessUnitIds: [...membership.businessUnitIds] });
  }

  /** Grava um pedido pronto direto (testes de rota: pedido de outra empresa, vencido). */
  seed(input: ExportScope & { requestedBy: string; reportKey: string; status: ReportExportRow['status']; expiresAt?: string }): ReportExportRow {
    const id = randomUUID();
    const row: ReportExportRow = {
      id, tenantId: input.tenantId, companyId: input.companyId, requestedBy: input.requestedBy, sourceKind: 'biblioteca', reportKey: input.reportKey,
      definitionId: null, definitionVersion: null, filters: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31', granularity: 'dia' },
      filtersHash: 'f'.repeat(64), format: 'csv', status: input.status, rowCount: 1, byteSize: 10, sha256: 'e'.repeat(64),
      storageKey: `tenants/${input.tenantId}/companies/${input.companyId}/reports/exports/${id}.csv`, expiresAt: input.expiresAt ?? '2099-01-01T00:00:00.000Z',
      idempotencyKey: null, requestFingerprint: null, errorCode: null, finishedAt: '2026-12-21T12:00:00.000Z', accessScope: null, attempts: 0, createdAt: '2026-12-21T12:00:00.000Z',
      updatedAt: '2026-12-21T12:00:00.000Z', createdBy: input.requestedBy, updatedBy: null,
    };
    this.store.set(id, copy(row));
    return copy(row);
  }
}
