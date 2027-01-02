/**
 * F4-G2: envio e exportação em memória (testes e app de teste sem banco). Lê as notas do repositório em memória da D4 e os
 * arquivos do arquivo em memória da G1, e imita o que o banco garante: só-inserção com chave de idempotência, carimbo pela
 * nota (estabelecimento, ambiente, validade fiscal), uma exportação ativa por pedido e "só os seus" pelo dono da origem.
 */

import { inMemoryQueue } from '../../database/transaction/in-memory-queue.js';
import { AUTO_SEND_PDF_GRACE_MS } from './delivery.types.js';

import type { FiscalDocumentRow, FiscalScope, InMemoryFiscalIssuanceBackend } from '../issuance/index.js';
import type { InMemoryFiscalArchiveBackend } from '../archive/index.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type { FiscalDeliveryBackend, FiscalDeliveryLinkTarget, FiscalDeliveryRepository } from './delivery.repository.js';
import type {
  FiscalAutoCandidate,
  FiscalBatchExportRow,
  FiscalDeliveryDocument,
  FiscalDeliveryEstablishment,
  FiscalDeliveryFiles,
  FiscalDeliveryKind,
  FiscalDeliveryRow,
  FiscalDeliverySettings,
  FiscalExportFile,
  FiscalExportQuery,
  FiscalSelection,
  FiscalSelectionFile,
} from './delivery.types.js';

const same = (row: { tenantId: string; companyId: string }, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const AUTHORIZED = 'autorizada';

function toDocument(row: FiscalDocumentRow): FiscalDeliveryDocument {
  return {
    id: row.id, type: row.type, status: row.status, environment: row.environment, establishmentId: row.establishmentId, number: row.number, series: row.series,
    accessKey: row.accessKey, documentCents: row.totals.documentCents, authorizedAt: row.authorizedAt, recipientPartyId: row.recipientPartyId, originOwnerId: row.originOwnerId,
  };
}

export class InMemoryFiscalDeliveryRepository implements FiscalDeliveryRepository<unknown> {
  readonly deliveries: FiscalDeliveryRow[] = [];
  readonly settings = new Map<string, FiscalDeliverySettings & FiscalScope>();
  readonly exports: FiscalBatchExportRow[] = [];
  private readonly emails = new Map<string, string | null>();
  private readonly received = new Map<string, { providerStatus: string; totalCents: number | null }>();

  constructor(
    private readonly issuance: InMemoryFiscalIssuanceBackend,
    private readonly archive: InMemoryFiscalArchiveBackend,
    private readonly establishments: Readonly<Record<string, FiscalDeliveryEstablishment>>,
  ) {}

  /** E-mail do cliente da nota (as fixtures de emissão não têm cadastro de pessoa). */
  seedRecipientEmail(documentId: string, email: string | null): void {
    this.emails.set(documentId, email);
  }

  seedReceived(receivedId: string, data: { providerStatus: string; totalCents: number | null }): void {
    this.received.set(receivedId, data);
  }

  /** Muda a situação da nota (o ciclo de vida é da D4/E1; aqui só a fixture). */
  markDocumentStatus(documentId: string, status: FiscalDocumentRow['status']): void {
    const row = this.issuance.memory.documents().find((item) => item.id === documentId);
    if (!row) throw new Error('nota inexistente na fixture');
    this.issuance.memory.put({ ...row, status });
  }

  private documents(scope: FiscalScope): FiscalDocumentRow[] {
    return this.issuance.memory.documents().filter((row) => same(row, scope));
  }

  async findDocument(_tx: unknown, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalDeliveryDocument | null> {
    const row = this.documents(scope).find((item) => item.id === documentId && (owner === undefined || item.originOwnerId === owner));
    return row ? toDocument(row) : null;
  }

  async establishment(_tx: unknown, _scope: FiscalScope, establishmentId: string): Promise<FiscalDeliveryEstablishment | null> {
    return this.establishments[establishmentId] ?? null;
  }

  async storedFiles(_tx: unknown, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryFiles> {
    const files = this.archive.repository.files.filter((file) => same(file, scope) && file.documentId === documentId);
    const latest = (kind: string) => {
      const row = files.filter((file) => file.kind === kind).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      return row ? { id: row.id, objectKey: row.objectKey } : null;
    };
    return { xml: latest('xml_autorizado'), pdf: latest('pdf') };
  }

  async selection(_tx: unknown, scope: FiscalScope, query: { documentIds: readonly string[]; owner?: string }): Promise<FiscalSelection> {
    const wanted = new Set(query.documentIds);
    const documents = this.documents(scope).filter((item) => wanted.has(item.id) && (query.owner === undefined || item.originOwnerId === query.owner)).map(toDocument);
    const visible = new Set(documents.map((item) => item.id));
    const files = this.archive.repository.files
      .filter((file) => same(file, scope) && file.documentId !== null && visible.has(file.documentId) && ['xml_autorizado', 'xml_evento', 'pdf'].includes(file.kind))
      .sort((a, b) => (a.documentId ?? '').localeCompare(b.documentId ?? '') || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((file) => ({
        fileId: file.id, documentId: file.documentId!, kind: file.kind as FiscalSelectionFile['kind'], eventId: file.eventId, sha256: file.sha256,
        sizeBytes: file.sizeBytes, objectKey: file.objectKey,
      }));
    return {
      documents: documents.map((document) => ({ id: document.id, type: document.type, status: document.status, environment: document.environment,
        accessKey: document.accessKey, number: document.number, series: document.series, documentCents: document.documentCents })),
      files,
    };
  }

  async customerEmail(_tx: unknown, _scope: FiscalScope, _partyId: string | null, documentId: string): Promise<string | null> {
    return this.emails.get(documentId) ?? null;
  }

  async getSettings(_tx: unknown, scope: FiscalScope, establishmentId: string): Promise<FiscalDeliverySettings | null> {
    const found = this.settings.get(`${scope.tenantId}|${scope.companyId}|${establishmentId}`);
    if (!found) return null;
    const { tenantId: _tenant, companyId: _company, ...view } = found;
    return structuredClone(view);
  }

  async putSettings(_tx: unknown, scope: FiscalScope, settings: FiscalDeliverySettings): Promise<FiscalDeliverySettings> {
    this.settings.set(`${scope.tenantId}|${scope.companyId}|${settings.establishmentId}`, { ...structuredClone(settings), tenantId: scope.tenantId, companyId: scope.companyId });
    return structuredClone(settings);
  }

  async findDelivery(_tx: unknown, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind; idempotencyKey: string }): Promise<FiscalDeliveryRow | null> {
    const found = this.deliveries.find((row) => same(row, scope) && row.documentId === key.documentId && row.recipientKind === key.kind && row.idempotencyKey === key.idempotencyKey);
    return found ? structuredClone(found) : null;
  }

  async findSentDelivery(_tx: unknown, scope: FiscalScope, key: { documentId: string; kind: FiscalDeliveryKind }): Promise<FiscalDeliveryRow | null> {
    const found = this.deliveries.find((row) => same(row, scope) && row.documentId === key.documentId && row.recipientKind === key.kind && (row.outcome === 'enviado' || row.outcome === 'incerto'));
    return found ? structuredClone(found) : null;
  }

  async insertDelivery(_tx: unknown, row: FiscalDeliveryRow): Promise<boolean> {
    const scope = { tenantId: row.tenantId, companyId: row.companyId };
    if (await this.findDelivery(undefined, scope, { documentId: row.documentId, kind: row.recipientKind, idempotencyKey: row.idempotencyKey })) return false;
    const document = this.documents(scope).find((item) => item.id === row.documentId);
    if (!document) throw Object.assign(new Error('FISCAL_DELIVERY_DOCUMENT_NOT_FOUND'), { code: '23503' });
    const sent = row.outcome === 'enviado' || row.outcome === 'incerto';
    if (sent && document.status !== AUTHORIZED) throw Object.assign(new Error('FISCAL_DELIVERY_DOCUMENT_NOT_AUTHORIZED'), { code: '23514' });
    if (sent && row.recipientKind === 'contador' && document.environment !== 'producao') throw Object.assign(new Error('FISCAL_DELIVERY_NOT_LEGALLY_VALID'), { code: '23514' });
    // Carimbo pela nota, como o gatilho do banco.
    this.deliveries.push(structuredClone({ ...row, establishmentId: document.establishmentId, environment: document.environment, legallyValid: document.environment === 'producao' }));
    return true;
  }

  async listDeliveries(_tx: unknown, scope: FiscalScope, documentId: string): Promise<FiscalDeliveryRow[]> {
    return this.deliveries.filter((row) => same(row, scope) && row.documentId === documentId).map((row) => structuredClone(row));
  }

  async linkTarget(_tx: unknown, scope: FiscalScope, deliveryId: string): Promise<FiscalDeliveryLinkTarget | null> {
    const delivery = this.deliveries.find((row) => same(row, scope) && row.id === deliveryId);
    if (!delivery) return null;
    const document = this.documents(scope).find((item) => item.id === delivery.documentId);
    if (!document) return null;
    const file = (id: string | null) => {
      const found = id ? this.archive.repository.files.find((item) => same(item, scope) && item.id === id && item.documentId === delivery.documentId) : undefined;
      return found ? { id: found.id, objectKey: found.objectKey } : null;
    };
    return { delivery: structuredClone(delivery), documentStatus: document.status, files: { xml: file(delivery.xmlFileId), pdf: file(delivery.pdfFileId) } };
  }

  async autoCandidates(_tx: unknown, scope: FiscalScope, now: Date, limit: number): Promise<FiscalAutoCandidate[]> {
    const out: FiscalAutoCandidate[] = [];
    const files = this.archive.repository.files.filter((file) => same(file, scope));
    const rows = this.documents(scope)
      .filter((row) => row.status === AUTHORIZED && row.environment === 'producao' && row.authorizedAt !== null)
      .sort((a, b) => (a.authorizedAt ?? '').localeCompare(b.authorizedAt ?? '') || a.id.localeCompare(b.id));
    for (const row of rows) {
      const settings = this.settings.get(`${scope.tenantId}|${scope.companyId}|${row.establishmentId}`);
      if (!settings || !(settings.autoSendCustomer || settings.autoSendAccountant)) continue;
      const own = files.filter((file) => file.documentId === row.id);
      if (!own.some((file) => file.kind === 'xml_autorizado')) continue;
      if (!own.some((file) => file.kind === 'pdf') && Date.parse(row.authorizedAt!) > now.getTime() - AUTO_SEND_PDF_GRACE_MS) continue;
      const done = (kind: FiscalDeliveryKind) => this.deliveries.some((delivery) => same(delivery, scope) && delivery.documentId === row.id && delivery.recipientKind === kind
        && (delivery.trigger === 'automatico' || delivery.outcome === 'enviado' || delivery.outcome === 'incerto'));
      if (settings.autoSendCustomer && settings.autoCustomerSince !== null && row.authorizedAt! >= settings.autoCustomerSince && !done('cliente')) out.push({ document: toDocument(row), kind: 'cliente' });
      if (settings.autoSendAccountant && settings.accountantEmail !== null && settings.autoAccountantSince !== null && row.authorizedAt! >= settings.autoAccountantSince && !done('contador')) out.push({ document: toDocument(row), kind: 'contador' });
    }
    return out.slice(0, limit);
  }

  /* ------------------------------------------------ exportação ------------------------------------------------ */

  async findActiveExport(_tx: unknown, scope: FiscalScope, key: { establishmentId: string; competence: string; environment: FiscalEnvironment; ownerScope: string | null }): Promise<FiscalBatchExportRow | null> {
    const found = this.exports.find((row) => same(row, scope) && row.establishmentId === key.establishmentId && row.competence === key.competence
      && row.environment === key.environment && row.ownerScope === key.ownerScope && (row.status === 'pendente' || row.status === 'gerando'));
    return found ? structuredClone(found) : null;
  }

  async insertExport(_tx: unknown, row: FiscalBatchExportRow): Promise<boolean> {
    const scope = { tenantId: row.tenantId, companyId: row.companyId };
    if (await this.findActiveExport(undefined, scope, row)) return false;
    this.exports.push(structuredClone(row));
    return true;
  }

  async getExport(_tx: unknown, scope: FiscalScope, exportId: string, ownerScope?: string): Promise<FiscalBatchExportRow | null> {
    const found = this.exports.find((row) => same(row, scope) && row.id === exportId && (ownerScope === undefined || row.ownerScope === ownerScope));
    return found ? structuredClone(found) : null;
  }

  async listExports(_tx: unknown, scope: FiscalScope, query: { ownerScope?: string; limit: number }): Promise<FiscalBatchExportRow[]> {
    return this.exports.filter((row) => same(row, scope) && (query.ownerScope === undefined || row.ownerScope === query.ownerScope))
      .sort((a, b) => b.requestedAt.localeCompare(a.requestedAt) || a.id.localeCompare(b.id)).slice(0, query.limit).map((row) => structuredClone(row));
  }

  async claimExport(_tx: unknown, scope: FiscalScope, now: Date, leaseMs: number, skipIds: readonly string[] = []): Promise<FiscalBatchExportRow | null> {
    const lease = now.getTime() - leaseMs;
    const found = this.exports.filter((row) => same(row, scope) && !skipIds.includes(row.id) && (row.status === 'pendente' || (row.status === 'gerando' && Date.parse(row.startedAt ?? '') < lease)))
      .sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id))[0];
    if (!found) return null;
    found.status = 'gerando';
    found.startedAt = now.toISOString();
    found.attempts += 1;
    return structuredClone(found);
  }

  async exportFiles(_tx: unknown, scope: FiscalScope, query: FiscalExportQuery): Promise<FiscalExportFile[]> {
    const documents = this.documents(scope);
    const out: FiscalExportFile[] = [];
    const files = this.archive.repository.files
      .filter((file) => same(file, scope) && file.establishmentId === query.establishmentId && file.competence === query.competence
        && file.environment === query.environment && file.kind !== 'pdf')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    for (const file of files) {
      const document = file.documentId ? documents.find((item) => item.id === file.documentId) : undefined;
      if (query.ownerScope !== null && (!document || document.originOwnerId !== query.ownerScope)) continue;
      let status = 'desconhecida';
      let valueCents: number | null = null;
      if (file.kind === 'xml_autorizado' && document) {
        status = document.status;
        valueCents = document.totals.documentCents;
      } else if (file.kind === 'xml_evento' && document) {
        const event = (await this.issuance.repository.listEvents(undefined, scope, document.id)).find((item) => item.id === file.eventId);
        status = event ? `${event.kind}:${event.result}` : 'desconhecida';
      } else if (file.kind === 'xml_inutilizacao') {
        status = 'homologada';
      } else if (file.kind === 'xml_recebido' && file.receivedId) {
        const info = this.received.get(file.receivedId);
        status = info?.providerStatus ?? 'desconhecida';
        valueCents = info?.totalCents ?? null;
      }
      out.push({
        fileId: file.id, kind: file.kind as FiscalExportFile['kind'], sha256: file.sha256, objectKey: file.objectKey, accessKey: file.accessKey, documentId: file.documentId,
        receivedId: file.receivedId, eventId: file.eventId, status, valueCents,
      });
    }
    return out.slice(0, query.limit);
  }

  async finishExport(_tx: unknown, scope: FiscalScope, exportId: string, done: { objectKey: string; sha256: string; sizeBytes: number; fileCount: number; finishedAt: string; expiresAt: string }): Promise<boolean> {
    const found = this.exports.find((row) => same(row, scope) && row.id === exportId && row.status === 'gerando');
    if (!found) return false;
    Object.assign(found, { status: 'pronta', objectKey: done.objectKey, sha256: done.sha256, sizeBytes: done.sizeBytes, fileCount: done.fileCount, finishedAt: done.finishedAt, expiresAt: done.expiresAt, errorCode: null });
    return true;
  }

  async expiredExports(_tx: unknown, scope: FiscalScope, now: Date, limit: number): Promise<FiscalBatchExportRow[]> {
    return this.exports.filter((row) => same(row, scope) && row.status === 'pronta' && row.objectPurgedAt === null && row.objectKey !== null && Date.parse(row.expiresAt ?? '') < now.getTime())
      .slice(0, limit).map((row) => structuredClone(row));
  }

  async markExportPurged(_tx: unknown, scope: FiscalScope, exportId: string, at: string): Promise<boolean> {
    const found = this.exports.find((row) => same(row, scope) && row.id === exportId && row.status === 'pronta' && row.objectPurgedAt === null);
    if (!found) return false;
    found.objectPurgedAt = at;
    return true;
  }

  async failExport(_tx: unknown, scope: FiscalScope, exportId: string, failure: { status: 'pendente' | 'falhou'; errorCode: string; finishedAt: string }): Promise<boolean> {
    const found = this.exports.find((row) => same(row, scope) && row.id === exportId && row.status === 'gerando');
    if (!found) return false;
    Object.assign(found, { status: failure.status, errorCode: failure.errorCode, finishedAt: failure.status === 'falhou' ? failure.finishedAt : null });
    return true;
  }
}

export type InMemoryFiscalDeliveryBackend = FiscalDeliveryBackend<unknown> & { repository: InMemoryFiscalDeliveryRepository };

export function inMemoryFiscalDeliveryBackend(options: {
  issuance: InMemoryFiscalIssuanceBackend;
  archive: InMemoryFiscalArchiveBackend;
  establishments: Readonly<Record<string, FiscalDeliveryEstablishment>>;
}): InMemoryFiscalDeliveryBackend {
  const repository = new InMemoryFiscalDeliveryRepository(options.issuance, options.archive, options.establishments);
  const inTurn = inMemoryQueue();
  return { repository, transaction: async (_scope, work) => work(undefined), transactionThen: (_scope, decide, act) => inTurn(async (queue) => act(await decide(undefined, queue))) };
}
