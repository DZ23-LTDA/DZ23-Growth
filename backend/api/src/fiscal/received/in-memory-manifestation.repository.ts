/**
 * F4-F2: manifestação em memória (testes e app de teste sem banco), sobre as notas recebidas em memória da F1. Imita o
 * que o banco garante: só-inserção; uma linha registrada por (nota, evento, sequência); um resultado final por chave de
 * envio; conclusiva só por pessoa; alerta uma vez por (nota, prazo, limiar); ciência automática padrão desligada.
 */

import { civilDate } from './manifestation-rules.js';

import type { FiscalFileRow } from '../archive/archive.types.js';
import type { InMemoryFiscalReceivedBackend } from './in-memory-received.repository.js';
import type { FiscalManifestationBackend, FiscalManifestationRepository, ManifestationAlertListItem } from './manifestation.repository.js';
import type { ManifestationAlertRow, ManifestationRecord, ReceivedSettings, ReceivedWithZone } from './manifestation.types.js';
import type { ReceivedManifestationStatus, ReceivedRow, ReceivedScope } from './received.types.js';

const same = (row: ReceivedScope, scope: ReceivedScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;

export class InMemoryFiscalManifestationRepository implements FiscalManifestationRepository<unknown> {
  readonly manifestations: ManifestationRecord[] = [];
  readonly alerts: ManifestationAlertRow[] = [];
  readonly settingsRows: Array<ReceivedSettings & ReceivedScope> = [];
  /** Quantas leituras chegaram ao repositório (teste: 403 antes de qualquer leitura). */
  reads = 0;

  constructor(private readonly received: InMemoryFiscalReceivedBackend) {}

  private get receivedRows(): ReceivedRow[] {
    return this.received.repository.rows;
  }

  private withZone(row: ReceivedRow): ReceivedWithZone {
    return { ...structuredClone(row), timeZone: this.received.repository.timeZoneOf(row, row.establishmentId) };
  }

  async findReceived(_tx: unknown, scope: ReceivedScope, receivedId: string): Promise<ReceivedWithZone | null> {
    this.reads += 1;
    const found = this.receivedRows.find((row) => same(row, scope) && row.id === receivedId);
    return found ? this.withZone(found) : null;
  }

  async establishment(_tx: unknown, scope: ReceivedScope, establishmentId: string): Promise<{ id: string; active: boolean } | null> {
    this.reads += 1;
    const found = await this.received.repository.establishment(undefined, scope, establishmentId);
    return found ? { id: found.id, active: found.active } : null;
  }

  async listManifestations(_tx: unknown, scope: ReceivedScope, receivedId: string): Promise<ManifestationRecord[]> {
    this.reads += 1;
    return this.manifestations.filter((row) => same(row, scope) && row.receivedId === receivedId).map((row) => structuredClone(row));
  }

  async findFinalByKey(_tx: unknown, scope: ReceivedScope, idempotencyKeyHash: string): Promise<ManifestationRecord | null> {
    const found = this.manifestations.find((row) => same(row, scope) && row.idempotencyKeyHash === idempotencyKeyHash
      && (row.result === 'registrado' || row.result === 'rejeitado'));
    return found ? structuredClone(found) : null;
  }

  async insertManifestation(_tx: unknown, record: ManifestationRecord): Promise<boolean> {
    if (record.actorKind !== 'pessoa' && !(record.kind === 'ciencia' && record.automatic)) {
      throw Object.assign(new Error('fiscal_received_manifestations_actor_check'), { code: '23514' });
    }
    if (record.result === 'registrado' && (record.protocol === null || record.registeredAt === null)) {
      throw Object.assign(new Error('fiscal_received_manifestations_proof_check'), { code: '23514' });
    }
    const final = record.result === 'registrado' || record.result === 'rejeitado';
    const conflict = this.manifestations.some((row) => same(row, record) && (
      (record.result === 'registrado' && row.result === 'registrado' && row.receivedId === record.receivedId && row.eventType === record.eventType
        && row.sequence === record.sequence)
      || (final && (row.result === 'registrado' || row.result === 'rejeitado') && row.idempotencyKeyHash === record.idempotencyKeyHash)));
    if (conflict) return false;
    this.manifestations.push(structuredClone(record));
    return true;
  }

  async setManifestationStatus(_tx: unknown, scope: ReceivedScope, receivedId: string, status: ReceivedManifestationStatus): Promise<void> {
    this.received.repository.setManifestationStatus(scope, receivedId, status);
  }

  async toManifest(_tx: unknown, scope: ReceivedScope): Promise<ReceivedWithZone[]> {
    return this.receivedRows
      .filter((row) => same(row, scope) && row.model === 'nfe' && row.providerStatus === 'autorizada'
        && (row.manifestationStatus === 'sem_manifestacao' || row.manifestationStatus === 'ciencia'))
      .sort((left, right) => (left.manifestationDeadline ?? '9999').localeCompare(right.manifestationDeadline ?? '9999') || left.id.localeCompare(right.id))
      .map((row) => this.withZone(row));
  }

  async listAlerts(_tx: unknown, scope: ReceivedScope, receivedId?: string): Promise<ManifestationAlertListItem[]> {
    this.reads += 1;
    return this.alerts.filter((row) => same(row, scope) && (receivedId === undefined || row.receivedId === receivedId)).map((row) => {
      const received = this.receivedRows.find((item) => same(item, scope) && item.id === row.receivedId);
      return { ...structuredClone(row), accessKey: received?.accessKey ?? '', issuerName: received?.issuerName ?? null };
    });
  }

  async listActiveAlerts(_tx: unknown, scope: ReceivedScope, input: { at: string; limit: number }): Promise<{ count: number; items: ManifestationAlertListItem[] }> {
    this.reads += 1;
    const toManifest = new Map((await this.toManifest(undefined, scope)).map((row) => [row.id, row]));
    const active = this.alerts.filter((row) => {
      const received = same(row, scope) ? toManifest.get(row.receivedId) : undefined;
      return received !== undefined && row.dueDate >= civilDate(input.at, received.timeZone);
    }).sort((left, right) => left.dueDate.localeCompare(right.dueDate) || left.thresholdDays - right.thresholdDays
      || right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
    return {
      count: active.length,
      items: active.slice(0, input.limit).map((row) => {
        const received = toManifest.get(row.receivedId)!;
        return { ...structuredClone(row), accessKey: received.accessKey, issuerName: received.issuerName };
      }),
    };
  }

  async insertAlert(_tx: unknown, row: ManifestationAlertRow): Promise<boolean> {
    if (this.alerts.some((item) => same(item, row) && item.receivedId === row.receivedId && item.dueDate === row.dueDate && item.thresholdDays === row.thresholdDays)) return false;
    this.alerts.push(structuredClone(row));
    return true;
  }

  async settings(_tx: unknown, scope: ReceivedScope, establishmentId: string): Promise<ReceivedSettings | null> {
    this.reads += 1;
    const found = this.settingsRows.find((row) => same(row, scope) && row.establishmentId === establishmentId);
    if (!found) return null;
    const { tenantId: _tenant, companyId: _company, ...settings } = found;
    return structuredClone(settings);
  }

  async enabledSettings(_tx: unknown, scope: ReceivedScope): Promise<ReceivedSettings[]> {
    return this.settingsRows.filter((row) => same(row, scope) && row.autoAcknowledge).map(({ tenantId: _tenant, companyId: _company, ...settings }) => structuredClone(settings));
  }

  async saveSettings(_tx: unknown, scope: ReceivedScope, settings: ReceivedSettings & { decidedBy: string; decidedAt: string }): Promise<void> {
    const found = this.settingsRows.find((row) => same(row, scope) && row.establishmentId === settings.establishmentId);
    if (found) Object.assign(found, structuredClone(settings));
    else this.settingsRows.push({ ...structuredClone(settings), tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async registeredWithoutXml(_tx: unknown, scope: ReceivedScope, limit: number): Promise<ManifestationRecord[]> {
    const files = this.received.repository.eventFiles;
    return this.manifestations.filter((row) => same(row, scope) && row.result === 'registrado'
      && !files.some((file) => same(file, scope) && file.receivedId === row.receivedId && file.eventId === row.id))
      .slice(0, limit).map((row) => structuredClone(row));
  }

  async eventFiles(_tx: unknown, scope: ReceivedScope, receivedId: string): Promise<Map<string, string>> {
    return new Map(this.received.repository.eventFiles.filter((file) => same(file, scope) && file.receivedId === receivedId)
      .map((file) => [file.eventId ?? '', file.id]));
  }

  async insertEventFile(_tx: unknown, row: FiscalFileRow): Promise<boolean> {
    const files = this.received.repository.eventFiles;
    if (files.some((file) => same(file, row) && file.receivedId === row.receivedId && file.eventId === row.eventId && file.sha256 === row.sha256)) return false;
    const manifestation = this.manifestations.find((item) => same(item, row) && item.id === row.eventId && item.receivedId === row.receivedId);
    if (!manifestation) throw Object.assign(new Error('fiscal_document_files_manifestation_fkey'), { code: '23503' });
    files.push(structuredClone(row));
    return true;
  }

  async retentionPolicyVersion(): Promise<number> {
    return 1;
  }
}

export type InMemoryFiscalManifestationBackend = FiscalManifestationBackend<unknown> & { repository: InMemoryFiscalManifestationRepository };

export function inMemoryFiscalManifestationBackend(received: InMemoryFiscalReceivedBackend): InMemoryFiscalManifestationBackend {
  return { repository: new InMemoryFiscalManifestationRepository(received), transaction: async (_scope, work) => work(undefined) };
}
