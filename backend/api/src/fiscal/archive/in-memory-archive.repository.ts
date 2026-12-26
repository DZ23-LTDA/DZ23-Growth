/**
 * F4-G1: arquivo fiscal em memória (testes e app de teste sem banco). Lê as notas do repositório em memória da D4 e
 * imita o que o banco garante: só-inserção, chave de idempotência (nota, tipo, evento, sha256), carimbo pela nota
 * (estabelecimento, ambiente, chave, origem, competência, versão da política) e "só os seus" pelo dono da origem.
 */

import { DEFAULT_BUSINESS_TIME_ZONE } from '../../../../shared/src/business-date.js';
import { CONSERVATIVE_RETENTION_POLICY } from './archive.repository.js';
import { ARCHIVED_EVENT_KINDS, LEGACY_ARCHIVED_EVENT_KINDS } from './archive.types.js';

import type { FiscalArchiveAttempt, FiscalArchiveBackend, FiscalArchiveRepository, FiscalPendingArchive, FiscalStoredFileKey } from './archive.repository.js';
import type { FiscalArchiveDocument, FiscalArchiveEventRef, FiscalArchiveNumberVoid, FiscalFileRow, FiscalRetentionPolicy } from './archive.types.js';
import type { FiscalDocumentRow, FiscalScope, InMemoryFiscalIssuanceBackend } from '../issuance/index.js';
import type { NumberVoidRow } from '../events/void-numbers.repository.js';

/** FIX-DS-B (item 3): as inutilizações do mesmo armazenamento em memória (`inMemoryNumberVoidBackend().memory`). */
export interface InMemoryNumberVoidSource {
  voids(): NumberVoidRow[];
}

const AUTHORIZED_FAMILY = ['autorizada', 'cancelamento_pendente', 'cancelada'];

function toArchiveDocument(row: FiscalDocumentRow): FiscalArchiveDocument {
  return {
    id: row.id, type: row.type, status: row.status, environment: row.environment, providerId: row.providerId, establishmentId: row.establishmentId,
    reference: row.reference, accessKey: row.accessKey, number: row.number, verificationCode: row.verificationCode, protocol: row.protocol,
    factDate: row.factDate, authorizedAt: row.authorizedAt, updatedAt: row.updatedAt, origin: { ...row.origin }, originOwnerId: row.originOwnerId,
  };
}

const same = (row: { tenantId: string; companyId: string }, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const attemptKey = (target: FiscalArchiveAttempt['target'], fileKind: string) => `${'documentId' in target ? target.documentId : target.numberVoidId}|${fileKind}`;

export class InMemoryFiscalArchiveRepository implements FiscalArchiveRepository<unknown> {
  readonly files: FiscalFileRow[] = [];
  /** FIX-DS-B (B-01): tentativas da rotina por `<alvo>|<tipo>`. */
  readonly attempts = new Map<string, FiscalArchiveAttempt>();

  constructor(
    private readonly issuance: InMemoryFiscalIssuanceBackend,
    private readonly establishments: Readonly<Record<string, string>>,
    private readonly policy: FiscalRetentionPolicy = CONSERVATIVE_RETENTION_POLICY,
    private readonly voids?: InMemoryNumberVoidSource,
  ) {}

  private async document(scope: FiscalScope, id: string, owner?: string): Promise<FiscalDocumentRow | null> {
    return this.issuance.repository.findById(undefined, scope, id, owner);
  }

  async findDocument(_tx: unknown, scope: FiscalScope, documentId: string, owner?: string): Promise<FiscalArchiveDocument | null> {
    const row = await this.document(scope, documentId, owner);
    return row ? toArchiveDocument(row) : null;
  }

  async establishmentCnpj(_tx: unknown, _scope: FiscalScope, establishmentId: string): Promise<string | null> {
    return this.establishments[establishmentId] ?? null;
  }

  async findEvent(_tx: unknown, scope: FiscalScope, documentId: string, eventId: string): Promise<FiscalArchiveEventRef | null> {
    const events = await this.issuance.repository.listEvents(undefined, scope, documentId);
    const event = events.find((item) => item.id === eventId && item.documentId === documentId);
    return event ? { id: event.id, documentId: event.documentId, kind: event.kind, sequence: event.sequence, result: event.result } : null;
  }

  async findStored(_tx: unknown, scope: FiscalScope, key: FiscalStoredFileKey): Promise<FiscalFileRow | null> {
    const found = this.files.find((file) => same(file, scope) && file.documentId === key.documentId && file.kind === key.kind
      && file.eventId === key.eventId && file.sha256 === key.sha256);
    return found ? structuredClone(found) : null;
  }

  async insertFile(_tx: unknown, row: FiscalFileRow): Promise<boolean> {
    const scope = { tenantId: row.tenantId, companyId: row.companyId };
    if (row.documentId && await this.findStored(undefined, scope, { documentId: row.documentId, kind: row.kind, eventId: row.eventId, sha256: row.sha256 })) return false;
    if (row.numberVoidId && await this.findStoredVoid(undefined, scope, { numberVoidId: row.numberVoidId, sha256: row.sha256 })) return false;
    if (this.files.some((file) => file.objectKey === row.objectKey)) return false;
    // Carimbo pela nota, como o gatilho do banco.
    const document = row.documentId ? await this.document(scope, row.documentId) : null;
    if (row.documentId && !document) throw Object.assign(new Error('FISCAL_FILE_DOCUMENT_NOT_FOUND'), { code: 'P0001' });
    const stamped: FiscalFileRow = document
      ? {
        ...row, establishmentId: document.establishmentId, environment: document.environment, accessKey: document.accessKey, origin: { ...document.origin },
        competence: document.factDate.slice(0, 7), originOwnerId: document.originOwnerId, retentionClass: 'nota_fiscal', retentionPolicyVersion: this.policy.version,
      }
      : { ...row, retentionClass: 'nota_fiscal', retentionPolicyVersion: this.policy.version };
    this.files.push(structuredClone(stamped));
    return true;
  }

  async getFile(_tx: unknown, scope: FiscalScope, fileId: string, owner?: string): Promise<FiscalFileRow | null> {
    const found = this.files.find((file) => same(file, scope) && file.id === fileId && (owner === undefined || file.originOwnerId === owner));
    return found ? structuredClone(found) : null;
  }

  async listFiles(_tx: unknown, scope: FiscalScope, documentId: string): Promise<FiscalFileRow[]> {
    return this.files.filter((file) => same(file, scope) && file.documentId === documentId).map((file) => structuredClone(file));
  }

  async findNumberVoid(_tx: unknown, scope: FiscalScope, numberVoidId: string): Promise<FiscalArchiveNumberVoid | null> {
    const row = this.voids?.voids().find((item) => same(item, scope) && item.id === numberVoidId);
    return row ? {
      id: row.id, model: row.model, series: row.series, from: row.from, to: row.to, state: row.state, protocol: row.protocol, providerId: row.providerId,
      environment: row.environment, establishmentId: row.establishmentId, registeredAt: row.registeredAt, timeZone: DEFAULT_BUSINESS_TIME_ZONE,
    } : null;
  }

  async findStoredVoid(_tx: unknown, scope: FiscalScope, key: { numberVoidId: string; sha256: string }): Promise<FiscalFileRow | null> {
    const found = this.files.find((file) => same(file, scope) && file.numberVoidId === key.numberVoidId && file.sha256 === key.sha256);
    return found ? structuredClone(found) : null;
  }

  async recordAttempt(_tx: unknown, _scope: FiscalScope, attempt: FiscalArchiveAttempt): Promise<void> {
    this.attempts.set(attemptKey(attempt.target, attempt.fileKind), structuredClone(attempt));
  }

  /** Pode tentar agora? (sem tentativa anterior, ou não desistida e com a próxima marcada já passada). */
  private due(target: FiscalArchiveAttempt['target'], fileKind: FiscalArchiveAttempt['fileKind'], now: string): { due: boolean; attempts: number } {
    const attempt = this.attempts.get(attemptKey(target, fileKind));
    if (!attempt) return { due: true, attempts: 0 };
    return { due: !attempt.unavailable && attempt.nextAttemptAt <= now, attempts: attempt.attempts };
  }

  async pending(_tx: unknown, scope: FiscalScope, limit: number, now: string): Promise<FiscalPendingArchive[]> {
    const { rows } = await this.issuance.repository.list(undefined, scope, { limit: 100 });
    const result: FiscalPendingArchive[] = [];
    for (const row of rows) {
      if (!AUTHORIZED_FAMILY.includes(row.status)) continue;
      const document = toArchiveDocument(row);
      if (!this.files.some((file) => same(file, scope) && file.documentId === row.id && file.kind === 'xml_autorizado')) {
        result.push({ document, missing: 'xml_autorizado' });
      }
      const events = await this.issuance.repository.listEvents(undefined, scope, row.id);
      // F4-FIX-O7 (item 1): também os eventos do MDF-e e do CT-e registrados com protocolo (como o banco).
      const archivable = (event: (typeof events)[number]) => LEGACY_ARCHIVED_EVENT_KINDS.includes(event.kind)
        ? ['registrado', 'sucesso'].includes(event.result)
        : Object.hasOwn(ARCHIVED_EVENT_KINDS, event.kind) && event.result === 'registrado' && event.protocol !== null;
      for (const event of events) {
        if (!archivable(event)) continue;
        if (this.files.some((file) => same(file, scope) && file.documentId === row.id && file.kind === 'xml_evento' && file.eventId === event.id)) continue;
        // F4-E2: a carta de correção (`cce` na linha do tempo) é `carta_correcao` para o provedor. Número: o nSeqEvento gravado
        // com o evento; sem ele, o da linha do tempo (cancelamento, CC-e) ou a ordem do registrado do mesmo tipo (os novos).
        const ordinal = events.filter((other) => other.kind === event.kind && other.result === 'registrado' && other.protocol !== null && other.sequence <= event.sequence).length;
        const sequence = this.issuance.memory.eventProviderSequence(event.id) ?? (LEGACY_ARCHIVED_EVENT_KINDS.includes(event.kind) ? event.sequence : ordinal);
        result.push({ document, missing: 'xml_evento', event: { id: event.id, kind: ARCHIVED_EVENT_KINDS[event.kind]!, sequence } });
      }
    }
    // FIX-DS-B (B-01): PDF da nota autorizada que já tem o XML (com recuo e desistência).
    for (const row of rows) {
      if (!AUTHORIZED_FAMILY.includes(row.status)) continue;
      const files = this.files.filter((file) => same(file, scope) && file.documentId === row.id);
      if (!files.some((file) => file.kind === 'xml_autorizado') || files.some((file) => file.kind === 'pdf')) continue;
      const state = this.due({ documentId: row.id }, 'pdf', now);
      if (state.due) result.push({ document: toArchiveDocument(row), missing: 'pdf', attempts: state.attempts });
    }
    // FIX-DS-B (item 3): XML da inutilização homologada.
    for (const row of this.voids?.voids() ?? []) {
      if (!same(row, scope) || row.state !== 'homologada' || this.files.some((file) => same(file, scope) && file.numberVoidId === row.id)) continue;
      const state = this.due({ numberVoidId: row.id }, 'xml_inutilizacao', now);
      const numberVoid = await this.findNumberVoid(undefined, scope, row.id);
      if (state.due && numberVoid) result.push({ numberVoid, missing: 'xml_inutilizacao', attempts: state.attempts });
    }
    return result.slice(0, limit);
  }

  async retentionFacts(_tx: unknown, scope: FiscalScope, target: { objectKey: string; sha256: string }): Promise<string[]> {
    const facts: string[] = [];
    for (const file of this.files) {
      if (!same(file, scope) || (file.objectKey !== target.objectKey && file.sha256 !== target.sha256)) continue;
      const document = file.documentId ? await this.document(scope, file.documentId) : null;
      facts.push(document?.factDate ?? file.createdAt.slice(0, 10));
    }
    return facts;
  }

  async currentPolicy(): Promise<FiscalRetentionPolicy> {
    return { ...this.policy };
  }
}

export type InMemoryFiscalArchiveBackend = FiscalArchiveBackend<unknown> & { repository: InMemoryFiscalArchiveRepository };

export function inMemoryFiscalArchiveBackend(options: {
  issuance: InMemoryFiscalIssuanceBackend;
  establishments: Readonly<Record<string, string>>;
  policy?: FiscalRetentionPolicy;
  /** FIX-DS-B (item 3): inutilizações em memória (o XML da homologada vai ao arquivo). */
  voids?: InMemoryNumberVoidSource;
}): InMemoryFiscalArchiveBackend {
  const repository = new InMemoryFiscalArchiveRepository(options.issuance, options.establishments, options.policy, options.voids);
  return { repository, transaction: async (_scope, work) => work(undefined) };
}
