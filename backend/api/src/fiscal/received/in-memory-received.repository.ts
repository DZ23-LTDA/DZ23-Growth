/**
 * F4-F1: notas recebidas em memória (testes e app de teste sem banco). Imita o que o banco garante: chave única por
 * empresa, replay só atualiza o que o emissor informa e só no MESMO estabelecimento, cursor por estabelecimento e
 * provedor gravado só se ninguém andou antes, XML baixado não "desbaixa", sem apagar. O arquivo fiscal (G1) em memória
 * é lido para o `xml_recebido`.
 */

import { randomUUID } from 'node:crypto';

import { DEFAULT_BUSINESS_TIME_ZONE as DEFAULT_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { otherEnvironments, totalsEnvironment } from '../issuance/environment-totals.js';
import { civilDate } from './manifestation-rules.js';
import { addCivilDays, archiveReceivedOf, toReceivedView } from './received.repository.js';

import type { NoteAmountDue } from '../../../../shared/src/acquisition-reform.js';
import type { FiscalArchiveReceived, FiscalFileRow, FiscalReceivedArchivePort } from '../archive/archive.types.js';
import type { FiscalReformTaxes } from '../issuance/fiscal-document.types.js';
import type { FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalReceivedBackend, FiscalReceivedRepository, ReceivedStoredFile } from './received.repository.js';
import type {
  ReceivedCursor,
  ReceivedEstablishment,
  ReceivedFileView,
  ReceivedListQuery,
  ReceivedListResult,
  ReceivedRow,
  ReceivedScope,
  ReceivedSupplierTotal,
  ReceivedSupplierTotals,
  ReceivedSupplierTotalsQuery,
  ReceivedUpsertResult,
} from './received.types.js';

type ScopedEstablishment = Omit<ReceivedEstablishment, 'timeZone'> & ReceivedScope & { timeZone?: string };
type CursorRow = ReceivedCursor & ReceivedScope;

const same = (row: ReceivedScope, scope: ReceivedScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const isToManifest = (row: ReceivedRow) => row.model === 'nfe' && row.providerStatus === 'autorizada'
  && (row.manifestationStatus === 'sem_manifestacao' || row.manifestationStatus === 'ciencia');

export class InMemoryFiscalReceivedRepository implements FiscalReceivedRepository<unknown>, FiscalReceivedArchivePort<unknown> {
  readonly rows: ReceivedRow[] = [];
  readonly cursors: CursorRow[] = [];
  /** F4-F2: XML dos eventos de manifestação guardados (o arquivo fiscal da G1 em memória só conhece nota emitida). */
  readonly eventFiles: FiscalFileRow[] = [];
  /** Próxima gravação falha (teste: "o cursor só avança depois de gravar"). */
  failNextUpsert: Error | null = null;
  /** Quantas leituras chegaram ao repositório (teste: 403 antes de qualquer leitura). */
  reads = 0;
  /** FIX-O7 (G-05): chaves com entrada de estoque pela nota (`purchase_xml_entries` da F5-C3), por empresa. */
  readonly xmlEntries: Array<ReceivedScope & { accessKey: string }> = [];

  constructor(
    private readonly establishments: readonly ScopedEstablishment[],
    private readonly archiveFiles: () => readonly FiscalFileRow[] = () => [],
    private readonly productImports: ReadonlyArray<ReceivedScope & { accessKey: string; id: string }> = [],
  ) {}

  /** FIX-O7 (G-05): a mesma regra do Postgres — entrada pela nota da F5-C3 ou importação de produtos antiga, da mesma empresa. */
  private entered(row: ReceivedRow): boolean {
    return this.xmlEntries.some((item) => same(item, row) && item.accessKey === row.accessKey)
      || this.productImports.some((item) => same(item, row) && item.accessKey === row.accessKey);
  }

  private withImport(row: ReceivedRow): ReceivedRow {
    const imported = this.productImports.find((item) => same(item, row) && item.accessKey === row.accessKey);
    return structuredClone({ ...row, productImportId: imported?.id ?? null });
  }

  private view(item: ScopedEstablishment): ReceivedEstablishment {
    return { id: item.id, cnpj: item.cnpj, isHeadOffice: item.isHeadOffice, active: item.active, timeZone: item.timeZone ?? DEFAULT_TIME_ZONE };
  }

  /** Fuso do estabelecimento (padrão São Paulo quando o teste não informa). */
  timeZoneOf(scope: ReceivedScope, establishmentId: string): string {
    return this.establishments.find((item) => same(item, scope) && item.id === establishmentId)?.timeZone ?? DEFAULT_TIME_ZONE;
  }

  async establishment(_tx: unknown, scope: ReceivedScope, establishmentId: string): Promise<ReceivedEstablishment | null> {
    this.reads += 1;
    const found = this.establishments.find((item) => same(item, scope) && item.id === establishmentId);
    return found ? this.view(found) : null;
  }

  async activeEstablishments(_tx: unknown, scope: ReceivedScope): Promise<ReceivedEstablishment[]> {
    this.reads += 1;
    return this.establishments.filter((item) => same(item, scope) && item.active).map((item) => this.view(item));
  }

  private cursorRow(scope: ReceivedScope, establishmentId: string, providerId?: FiscalProviderId): CursorRow | undefined {
    return this.cursors.find((item) => same(item, scope) && item.establishmentId === establishmentId && (providerId === undefined || item.providerId === providerId));
  }

  async lockCursor(_tx: unknown, scope: ReceivedScope, establishmentId: string, providerId: FiscalProviderId): Promise<ReceivedCursor> {
    let row = this.cursorRow(scope, establishmentId, providerId);
    if (!row) {
      row = { ...scope, establishmentId, providerId, cursor: null, lastCheckedAt: null, nextAllowedAt: null, complete: false, gapCount: 0, lastErrorCode: null };
      this.cursors.push(row);
    }
    const { tenantId: _tenant, companyId: _company, ...cursor } = row;
    return structuredClone(cursor);
  }

  async findCursor(_tx: unknown, scope: ReceivedScope, establishmentId: string, providerId?: FiscalProviderId): Promise<ReceivedCursor | null> {
    this.reads += 1;
    const row = this.cursorRow(scope, establishmentId, providerId);
    if (!row) return null;
    const { tenantId: _tenant, companyId: _company, ...cursor } = row;
    return structuredClone(cursor);
  }

  async saveCursor(_tx: unknown, scope: ReceivedScope, cursor: ReceivedCursor, expected: string | null): Promise<boolean> {
    const row = this.cursorRow(scope, cursor.establishmentId, cursor.providerId);
    if (!row || row.cursor !== expected) return false;
    Object.assign(row, structuredClone(cursor));
    return true;
  }

  async upsert(_tx: unknown, row: ReceivedRow): Promise<ReceivedUpsertResult> {
    if (this.failNextUpsert) {
      const failure = this.failNextUpsert;
      this.failNextUpsert = null;
      throw failure;
    }
    const existing = this.rows.find((item) => same(item, row) && item.accessKey === row.accessKey);
    if (!existing) {
      this.rows.push(structuredClone({ ...row, id: row.id || randomUUID() }));
      return 'inserted';
    }
    if (existing.establishmentId !== row.establishmentId || existing.providerId !== row.providerId || existing.environment !== row.environment) return 'conflict';
    Object.assign(existing, {
      nsu: row.nsu ?? existing.nsu,
      issuerName: row.issuerName ?? existing.issuerName,
      recipientCnpj: row.recipientCnpj ?? existing.recipientCnpj,
      totalCents: row.totalCents ?? existing.totalCents,
      issuedAt: row.issuedAt ?? existing.issuedAt,
      providerStatus: row.providerStatus,
      payloadKind: existing.payloadKind === 'completo' ? 'completo' : row.payloadKind,
      manifestationStatus: row.manifestationStatus === 'sem_manifestacao' ? existing.manifestationStatus : row.manifestationStatus,
      manifestationDeadline: row.manifestationDeadline ?? existing.manifestationDeadline,
      lastSeenAt: row.lastSeenAt,
    });
    return 'updated';
  }

  async findByKey(_tx: unknown, scope: ReceivedScope, accessKey: string): Promise<ReceivedRow | null> {
    const found = this.rows.find((item) => same(item, scope) && item.accessKey === accessKey);
    return found ? this.withImport(found) : null;
  }

  async findById(_tx: unknown, scope: ReceivedScope, id: string): Promise<ReceivedRow | null> {
    this.reads += 1;
    const found = this.rows.find((item) => same(item, scope) && item.id === id);
    return found ? this.withImport(found) : null;
  }

  async markXmlDownloaded(_tx: unknown, scope: ReceivedScope, id: string): Promise<void> {
    const found = this.rows.find((item) => same(item, scope) && item.id === id);
    if (found) Object.assign(found, { xmlDownloaded: true, payloadKind: 'completo' });
  }

  async recordReformTaxes(_tx: unknown, scope: ReceivedScope, id: string, taxes: FiscalReformTaxes | null, at: string): Promise<void> {
    const found = this.rows.find((item) => same(item, scope) && item.id === id);
    if (found && !found.reformReadAt) Object.assign(found, { reformReadAt: at, reformRead: taxes ? { ...taxes } : null });
  }

  async recordAmountDue(_tx: unknown, scope: ReceivedScope, id: string, due: NoteAmountDue): Promise<void> {
    const found = this.rows.find((item) => same(item, scope) && item.id === id);
    if (found && !found.amountDueRead) found.amountDueRead = { ...due };
  }

  async supplierTotals(_tx: unknown, scope: ReceivedScope, query: ReceivedSupplierTotalsQuery): Promise<ReceivedSupplierTotals> {
    this.reads += 1;
    const issuedDate = (row: ReceivedRow) => (row.issuedAt ? civilDate(row.issuedAt, this.timeZoneOf(row, row.establishmentId)) : null);
    const anyEnvironment = this.rows.filter((row) => {
      if (!same(row, scope) || !row.xmlDownloaded || row.providerStatus !== 'autorizada') return false;
      if (query.establishmentId && row.establishmentId !== query.establishmentId) return false;
      const issued = issuedDate(row);
      if (query.from && (issued === null || issued < query.from)) return false;
      if (query.to && (issued === null || issued > query.to)) return false;
      return true;
    });
    // FIX-CODEX-O6 (D1): a soma é de UM ambiente só (o pedido, ou o mais real com recebida nos filtros).
    const present = anyEnvironment.map((row) => row.environment);
    const environment = totalsEnvironment(query.environment, present);
    const rows = anyEnvironment.filter((row) => row.environment === environment);
    const add = (into: Omit<ReceivedSupplierTotal, 'issuerCnpj' | 'issuerName'>, row: ReceivedRow) => {
      into.documents += 1;
      into.totalCents += row.totalCents ?? 0;
      into.ibsCents += row.reformRead?.ibsCents ?? 0;
      into.cbsCents += row.reformRead?.cbsCents ?? 0;
      if (!row.reformReadAt) into.unreadDocuments += 1;
    };
    const totals = { documents: 0, totalCents: 0, ibsCents: 0, cbsCents: 0, unreadDocuments: 0 };
    const bySupplier = new Map<string, ReceivedSupplierTotal & { latest: string }>();
    for (const row of rows) {
      add(totals, row);
      const entry = bySupplier.get(row.issuerCnpj) ?? { issuerCnpj: row.issuerCnpj, issuerName: null, documents: 0, totalCents: 0, ibsCents: 0, cbsCents: 0, unreadDocuments: 0, latest: '' };
      add(entry, row);
      if (row.issuerName && (row.issuedAt ?? '') >= entry.latest) {
        entry.issuerName = row.issuerName;
        entry.latest = row.issuedAt ?? '';
      }
      bySupplier.set(row.issuerCnpj, entry);
    }
    const items = [...bySupplier.values()]
      .sort((a, b) => (b.ibsCents + b.cbsCents) - (a.ibsCents + a.cbsCents) || a.issuerCnpj.localeCompare(b.issuerCnpj))
      .map(({ latest: _latest, ...item }) => item);
    return { items, totals, environment, otherEnvironments: otherEnvironments(environment, present), informative: true };
  }

  async pendingXml(_tx: unknown, scope: ReceivedScope, establishmentId: string, limit: number): Promise<ReceivedRow[]> {
    return this.rows.filter((item) => same(item, scope) && item.establishmentId === establishmentId && item.payloadKind === 'completo' && !item.xmlDownloaded)
      .slice(0, limit).map((item) => this.withImport(item));
  }

  async list(_tx: unknown, scope: ReceivedScope, query: ReceivedListQuery, now: string): Promise<ReceivedListResult> {
    this.reads += 1;
    // Hoje no fuso do estabelecimento de cada nota (F4-F2).
    const todayOf = (row: ReceivedRow) => civilDate(now, this.timeZoneOf(row, row.establishmentId));
    const isDue = (row: ReceivedRow) => {
      if (!isToManifest(row) || row.manifestationDeadline === null) return false;
      const today = todayOf(row);
      return row.manifestationDeadline >= today && row.manifestationDeadline <= addCivilDays(today, 7);
    };
    const issuedDate = (row: ReceivedRow) => (row.issuedAt ? civilDate(row.issuedAt, this.timeZoneOf(row, row.establishmentId)) : null);
    const mine = this.rows.filter((row) => same(row, scope));
    const search = query.search?.toLowerCase();
    const filtered = mine.filter((row) => {
      if (query.establishmentId && row.establishmentId !== query.establishmentId) return false;
      if (query.model && row.model !== query.model) return false;
      if (query.providerStatus && row.providerStatus !== query.providerStatus) return false;
      if (query.manifestation === 'a_manifestar' && !isToManifest(row)) return false;
      if (query.manifestation === 'vence_7_dias' && !isDue(row)) return false;
      if (query.manifestation && query.manifestation !== 'a_manifestar' && query.manifestation !== 'vence_7_dias' && row.manifestationStatus !== query.manifestation) return false;
      const issued = issuedDate(row);
      if (query.from && (issued === null || issued < query.from)) return false;
      if (query.to && (issued === null || issued > query.to)) return false;
      if (search && !row.accessKey.toLowerCase().includes(search) && !row.issuerCnpj.toLowerCase().includes(search)
        && !(row.issuerName ?? '').toLowerCase().includes(search)) return false;
      if (query.hasXml !== undefined && row.xmlDownloaded !== query.hasXml) return false;
      if (query.payable !== undefined && (row.payableDocumentId !== null) !== (query.payable === 'com')) return false;
      if (query.entered !== undefined && this.entered(row) !== (query.entered === 'sim')) return false;
      return true;
    }).sort((left, right) => (right.issuedAt ?? '').localeCompare(left.issuedAt ?? '') || right.firstSeenAt.localeCompare(left.firstSeenAt) || left.id.localeCompare(right.id));
    const offset = query.offset ?? 0;
    return {
      items: filtered.slice(offset, offset + (query.limit ?? 50)).map((row) => toReceivedView(this.withImport(row))),
      total: filtered.length,
      counters: { toManifest: mine.filter(isToManifest).length, dueIn7Days: mine.filter(isDue).length },
    };
  }

  private receivedFiles(scope: ReceivedScope, receivedId: string): FiscalFileRow[] {
    return [...this.archiveFiles(), ...this.eventFiles]
      .filter((file) => same(file, scope) && file.receivedId === receivedId && (file.kind === 'xml_recebido' || file.kind === 'xml_evento'));
  }

  async listFiles(_tx: unknown, scope: ReceivedScope, receivedId: string): Promise<ReceivedFileView[]> {
    return this.receivedFiles(scope, receivedId).map((file) => ({
      id: file.id, kind: file.kind as ReceivedFileView['kind'], eventId: file.eventId, sha256: file.sha256, sizeBytes: file.sizeBytes, createdAt: file.createdAt,
    }));
  }

  async findFile(_tx: unknown, scope: ReceivedScope, receivedId: string, fileId: string): Promise<ReceivedStoredFile | null> {
    this.reads += 1;
    const file = this.receivedFiles(scope, receivedId).find((item) => item.id === fileId);
    if (!file) return null;
    return {
      id: file.id, kind: file.kind as ReceivedFileView['kind'], eventId: file.eventId, sha256: file.sha256, sizeBytes: file.sizeBytes, createdAt: file.createdAt,
      objectKey: file.objectKey, accessKey: file.accessKey ?? '',
    };
  }

  /** F4-F2: a manifestação muda só o estado de manifestação da nota (o banco dá UPDATE nesta coluna). */
  setManifestationStatus(scope: ReceivedScope, id: string, status: ReceivedRow['manifestationStatus']): void {
    const found = this.rows.find((item) => same(item, scope) && item.id === id);
    if (found) found.manifestationStatus = status;
  }

  async findReceived(_tx: unknown, scope: ReceivedScope, receivedId: string): Promise<FiscalArchiveReceived | null> {
    const found = this.rows.find((item) => same(item, scope) && item.id === receivedId);
    return found ? archiveReceivedOf(found, this.timeZoneOf(found, found.establishmentId)) : null;
  }

  async findStoredReceived(_tx: unknown, scope: ReceivedScope, key: { receivedId: string; sha256: string }): Promise<FiscalFileRow | null> {
    const found = this.archiveFiles().find((file) => same(file, scope) && file.receivedId === key.receivedId && file.kind === 'xml_recebido' && file.sha256 === key.sha256);
    return found ? structuredClone(found) : null;
  }
}

export type InMemoryFiscalReceivedBackend = FiscalReceivedBackend<unknown> & { repository: InMemoryFiscalReceivedRepository };

export function inMemoryFiscalReceivedBackend(options: {
  /** `timeZone` opcional (padrão America/Sao_Paulo). */
  establishments: ReadonlyArray<ReceivedScope & { id: string; cnpj: string; isHeadOffice: boolean; active: boolean; timeZone?: string }>;
  /** Arquivo fiscal em memória da G1 (para o `xml_recebido`). */
  archive?: { files: readonly FiscalFileRow[] };
  productImports?: ReadonlyArray<ReceivedScope & { accessKey: string; id: string }>;
}): InMemoryFiscalReceivedBackend {
  const repository = new InMemoryFiscalReceivedRepository(options.establishments, () => options.archive?.files ?? [], options.productImports ?? []);
  return { repository, archivePort: repository, transaction: async (_scope, work) => work(undefined) };
}
