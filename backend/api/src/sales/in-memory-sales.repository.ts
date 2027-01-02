import { randomUUID } from 'node:crypto';

import { DEFAULT_SALES_SETTINGS, SALES_CANCELLED_STATUSES } from '../../../shared/src/sales.js';

import { versionAt } from '../database/row-version.js';
import { SalesError } from './sales.errors.js';
import {
  checkActor,
  checkEventReason,
  checkScope,
  defined,
  isUuid,
  listPage,
  mergeSalesPatch,
  normalizeSalesSearch,
  prepareSalesDocument,
  prepareSettings,
  salesSearchTokens,
  summarize,
} from './sales-prepare.js';
import { assertTransition } from './sales-state.js';

import type {
  SalesDocument,
  SalesDocumentEvent,
  SalesDocumentKind,
  SalesDocumentStatus,
  SalesSettings,
} from '../../../shared/src/sales.js';
import type { PreparedSalesDocument } from './sales-prepare.js';
import type {
  Change,
  SalesDocumentDraft,
  SalesDocumentPatch,
  SalesListQuery,
  SalesListResult,
  SalesRepository,
  SalesScope,
  SalesSettingsPatch,
} from './sales.types.js';

/** Transação em memória: só vale enquanto `InMemorySalesRepository.transaction` roda. */
export type InMemorySalesTransaction = { readonly id: number };

type StoredDocument = { scopeKey: string; doc: SalesDocument; legacySource?: string | undefined };
type StoredEvent = { scopeKey: string; event: SalesDocumentEvent };

type State = {
  documents: Map<string, StoredDocument>;
  events: StoredEvent[];
  settings: Map<string, SalesSettings>;
};

const cancelled = new Set<string>(SALES_CANCELLED_STATUSES);
const KIND_LABEL: Record<SalesDocumentKind, string> = { orcamento: 'orçamento', pedido: 'pedido', venda: 'venda' };

/**
 * F2-C2: documentos de venda em memória (app de teste e desenvolvimento sem banco), com o contrato
 * do Postgres: totais calculados na gravação, número único por empresa e tipo, uma conversão ativa
 * por origem e tipo, transições da tabela, documento travado, histórico de estado e isolamento por
 * empresa. Não confere a existência de pessoa, item, vendedor e tabela de preço (o banco confere por
 * FK; a C4 confere antes de gravar). A busca por texto olha tipo, número e observações (o banco
 * também olha o nome do cliente). As transações rodam em série e a que falha desfaz o que gravou.
 */
export class InMemorySalesRepository implements SalesRepository<InMemorySalesTransaction> {
  private state: State = { documents: new Map(), events: [], settings: new Map() };
  private queue: Promise<unknown> = Promise.resolve();
  private transactionCount = 0;
  private clock = 0;

  /** `now`: o relógio do servidor; sem ele, um instante fixo que só cresce. */
  constructor(private readonly options: { now?: () => Date } = {}) {}

  transaction<T>(work: (tx: InMemorySalesTransaction) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.transactionCount += 1;
      const tx: InMemorySalesTransaction = Object.freeze({ id: this.transactionCount });
      const snapshot = structuredClone(this.state);
      try {
        return await work(tx);
      } catch (error) {
        this.state = snapshot;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async create(_tx: InMemorySalesTransaction, scope: SalesScope, draft: SalesDocumentDraft, actorId: string): Promise<SalesDocument> {
    const key = scopeKey(scope);
    const actor = checkActor(actorId);
    const prepared = prepareSalesDocument(draft);
    const id = prepared.id ?? randomUUID();
    if (this.state.documents.has(id)) throw new SalesError('SALES_ID_DUPLICATE');
    const stored = [...this.state.documents.values()].filter((row) => row.scopeKey === key);
    if (stored.some((row) => row.doc.kind === prepared.kind && row.doc.number === prepared.number)) throw new SalesError('SALES_NUMBER_DUPLICATE');
    if (prepared.sourceDocumentId !== undefined) {
      if (!stored.some((row) => row.doc.id === prepared.sourceDocumentId)) throw new SalesError('SALES_SOURCE_NOT_FOUND');
      if (!cancelled.has(prepared.status) && stored.some((row) => row.doc.sourceDocumentId === prepared.sourceDocumentId
        && row.doc.kind === prepared.kind && !cancelled.has(row.doc.status))) {
        throw new SalesError('SALES_SOURCE_ALREADY_CONVERTED');
      }
    }
    // F5-E4: uma venda viva por OS (como o índice uq_sales_documents_service_order).
    if (prepared.serviceOrderId !== undefined && !cancelled.has(prepared.status)
      && stored.some((row) => row.doc.serviceOrderId === prepared.serviceOrderId && !cancelled.has(row.doc.status))) {
      throw new SalesError('SALES_SERVICE_ORDER_ALREADY_BILLED');
    }
    const now = this.tick();
    const doc = materialize(prepared, id, now, now, actor);
    this.state.documents.set(id, { scopeKey: key, doc, legacySource: prepared.legacySource });
    this.recordEvent(key, id, undefined, doc.status, actor, undefined, now);
    return structuredClone(doc);
  }

  async get(scope: SalesScope, id: string): Promise<SalesDocument | null> {
    const row = this.alive(scope, id);
    return row ? structuredClone(row.doc) : null;
  }

  async getMany(scope: SalesScope, ids: readonly string[]): Promise<Map<string, SalesDocument>> {
    const found = new Map<string, SalesDocument>();
    for (const id of ids) {
      const row = this.alive(scope, id);
      if (row) found.set(row.doc.id, structuredClone(row.doc));
    }
    return found;
  }

  async lock(_tx: InMemorySalesTransaction, scope: SalesScope, id: string): Promise<SalesDocument | null> {
    return this.get(scope, id);
  }

  async findActiveBySource(scope: SalesScope, sourceDocumentId: string, kind: SalesDocumentKind): Promise<SalesDocument | null> {
    const key = scopeKey(scope);
    if (!isUuid(sourceDocumentId)) return null;
    const source = sourceDocumentId.toLowerCase();
    const row = [...this.state.documents.values()].find((candidate) => candidate.scopeKey === key
      && candidate.doc.sourceDocumentId === source && candidate.doc.kind === kind && !cancelled.has(candidate.doc.status));
    return row ? structuredClone(row.doc) : null;
  }

  async findActiveByServiceOrder(scope: SalesScope, serviceOrderId: string): Promise<SalesDocument | null> {
    const key = scopeKey(scope);
    if (!isUuid(serviceOrderId)) return null;
    const order = serviceOrderId.toLowerCase();
    const row = [...this.state.documents.values()].find((candidate) => candidate.scopeKey === key
      && candidate.doc.serviceOrderId === order && !cancelled.has(candidate.doc.status));
    return row ? structuredClone(row.doc) : null;
  }

  async list(scope: SalesScope, query: SalesListQuery): Promise<SalesListResult> {
    const key = scopeKey(scope);
    const { page, pageSize } = listPage(query);
    const statuses = query.status === undefined || query.status.length === 0 ? null : new Set<string>(typeof query.status === 'string' ? [query.status] : query.status);
    const owners = query.ownerIds === undefined ? null : new Set(query.ownerIds);
    const search = query.search?.trim() ?? '';
    const byNumber = /^\d{1,15}$/u.test(search);
    const tokens = salesSearchTokens(search).map(normalizeSalesSearch);
    const rows = [...this.state.documents.values()]
      .filter((row) => row.scopeKey === key)
      .map((row) => row.doc)
      .filter((doc) => (query.kind === undefined || doc.kind === query.kind)
        && (query.origin === undefined || doc.origin === query.origin)
        && (statuses === null || statuses.has(doc.status))
        && (query.partyId === undefined || doc.partyId === query.partyId.toLowerCase())
        && (query.salespersonId === undefined || doc.salespersonId === query.salespersonId.toLowerCase())
        && (owners === null || owners.has(doc.ownerId))
        && (query.issuedFrom === undefined || doc.issueDate >= query.issuedFrom)
        && (query.issuedTo === undefined || doc.issueDate <= query.issuedTo)
        && (query.includeDemo !== false || !doc.isDemo)
        && (search.length === 0 || (byNumber
          ? doc.number === Number(search)
          : tokens.every((token) => normalizeSalesSearch(`${KIND_LABEL[doc.kind]} ${doc.number} ${doc.notes ?? ''}`).includes(token)))))
      .sort(compareDocuments);
    return {
      total: rows.length,
      items: rows.slice((page - 1) * pageSize, page * pageSize).map((doc) => summarize(structuredClone(doc))),
    };
  }

  async update(_tx: InMemorySalesTransaction, scope: SalesScope, id: string, patch: SalesDocumentPatch, actorId: string): Promise<Change<SalesDocument>> {
    const actor = checkActor(actorId);
    const row = this.alive(scope, id);
    if (!row) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    const prepared = mergeSalesPatch(row.doc, patch, row.legacySource);
    const before = structuredClone(row.doc);
    const keepLines = patch.items === undefined ? row.doc.items.map((item) => item.id) : undefined;
    row.doc = materialize(prepared, row.doc.id, row.doc.createdAt, this.tick(), actor, keepLines);
    return { before, after: structuredClone(row.doc) };
  }

  async transition(_tx: InMemorySalesTransaction, scope: SalesScope, id: string, to: SalesDocumentStatus, actorId: string, reason?: string): Promise<Change<SalesDocument>> {
    const actor = checkActor(actorId);
    const checkedReason = checkEventReason(reason);
    const row = this.alive(scope, id);
    if (!row) throw new SalesError('SALES_DOCUMENT_NOT_FOUND');
    assertTransition(row.doc.kind, row.doc.status, to);
    const before = structuredClone(row.doc);
    const now = this.tick();
    row.doc = { ...row.doc, status: to, updatedAt: now, version: versionAt(now), updatedBy: actor };
    this.recordEvent(row.scopeKey, row.doc.id, before.status, to, actor, checkedReason, now);
    return { before, after: structuredClone(row.doc) };
  }

  async listEvents(scope: SalesScope, id: string): Promise<SalesDocumentEvent[]> {
    const key = scopeKey(scope);
    return this.state.events
      .filter((stored) => stored.scopeKey === key && stored.event.documentId === id)
      .map((stored) => structuredClone(stored.event));
  }

  async getSettings(scope: SalesScope): Promise<SalesSettings> {
    return { ...(this.state.settings.get(scopeKey(scope)) ?? DEFAULT_SALES_SETTINGS) };
  }

  async saveSettings(_tx: InMemorySalesTransaction, scope: SalesScope, patch: SalesSettingsPatch, actorId: string): Promise<Change<SalesSettings>> {
    checkActor(actorId);
    const before = await this.getSettings(scope);
    const after = prepareSettings(before, patch);
    this.state.settings.set(scopeKey(scope), after);
    return { before, after: { ...after } };
  }

  private alive(scope: SalesScope, id: string): StoredDocument | null {
    const key = scopeKey(scope);
    if (!isUuid(id)) return null;
    const row = this.state.documents.get(id.toLowerCase());
    return row && row.scopeKey === key ? row : null;
  }

  private recordEvent(key: string, documentId: string, from: SalesDocumentStatus | undefined, to: SalesDocumentStatus, actorId: string, reason: string | undefined, at: string): void {
    const event = defined<SalesDocumentEvent>({ id: randomUUID(), documentId, fromStatus: from, toStatus: to, reason, actorId, createdAt: at });
    this.state.events.push({ scopeKey: key, event });
  }

  private tick(): string {
    this.clock += 1;
    return new Date((this.options.now?.().getTime() ?? Date.UTC(2026, 11, 2, 12, 0, 0)) + this.clock).toISOString();
  }
}

/** Ordem da lista: emissão mais nova primeiro, depois o maior número, depois o id. */
export function compareDocuments(left: SalesDocument, right: SalesDocument): number {
  if (left.issueDate !== right.issueDate) return right.issueDate.localeCompare(left.issueDate);
  if (left.number !== right.number) return right.number - left.number;
  return left.id.localeCompare(right.id);
}

function materialize(prepared: PreparedSalesDocument, id: string, createdAt: string, updatedAt: string, updatedBy: string, keepLineIds?: readonly string[]): SalesDocument {
  const { legacySource: _legacy, id: _id, ...rest } = prepared;
  return {
    ...rest,
    id,
    items: prepared.items.map((item, index) => ({ ...item, id: item.id ?? keepLineIds?.[index] ?? randomUUID() })),
    createdAt,
    updatedAt,
    version: versionAt(updatedAt),
    updatedBy,
  };
}

function scopeKey(scope: SalesScope): string {
  const checked = checkScope(scope);
  return `${checked.tenantId}\u0000${checked.companyId}`;
}
