/**
 * F4-D4: repositório em memória dos documentos fiscais v2 (testes e app de teste sem banco). Mesmas regras do Postgres:
 * chave de idempotência única, "uma viva por origem + tipo + finalidade", tentativa única, troca de estado só com a versão
 * da linha esperada (concorrência otimista), eventos só-inserção com sequência por (documento, tipo). A transação em
 * memória desfaz tudo se o trabalho lançar (o mesmo "tudo ou nada" do banco).
 */

import { normalizePartySearchTerm } from '../../parties/parties.repository.js';
import { otherEnvironments, totalsEnvironment } from './environment-totals.js';
import { reformTaxesOf } from './reform-taxes.js';
import { isLiveFiscalStatus, isPendingFiscalStatus } from './state-machine.js';

import type { AuthorityDivergence, AuthorityDivergenceRecord } from './authority-values.js';
import type {
  FiscalDocumentCounters,
  FiscalDocumentStatusGroup,
  FiscalReformTaxes,
  FiscalDocumentEvent,
  FiscalDocumentListQuery,
  FiscalDocumentOutcomePatch,
  FiscalDocumentRow,
  FiscalEnvironment,
  FiscalScope,
} from './fiscal-document.types.js';
import type {
  FiscalDocumentRepository,
  FiscalIssuanceBackend,
  FiscalOriginKey,
  FiscalProviderCallRecord,
  FiscalQuotaRefund,
  FiscalQuotaRefundReason,
  NewFiscalDocumentEvent,
} from './fiscal-document.repository.js';

/** F4-SRV-TELAS: cliente da nota para a busca pelo nome (o banco lê public.parties). */
export interface InMemoryFiscalParty extends FiscalScope {
  id: string;
  name: string;
  tradeName: string | null;
  /** Só para provar que a busca NUNCA casa o documento. */
  documentValue: string | null;
  anonymized: boolean;
  deleted: boolean;
}

/** F4-SRV-TELAS: de onde a memória lê o snapshot do cálculo (o banco junta `fiscal_tax_calculations`). */
export interface InMemoryCalculationReader {
  get(tx: unknown, scope: FiscalScope, id: string): Promise<{ result: { items?: unknown; totals: Record<string, unknown> } } | null>;
}

type State = {
  documents: Map<string, FiscalDocumentRow>;
  events: FiscalDocumentEvent[];
  calls: Array<FiscalProviderCallRecord & FiscalScope>;
  sequence: number;
  parties: Map<string, InMemoryFiscalParty>;
  calculations: InMemoryCalculationReader | null;
  /** F4-E5: corpo cifrado da 1ª transmissão, por nota — fora da linha (nenhuma leitura o devolve). */
  requests: Map<string, Record<string, unknown>>;
  /** FIX-CODEX-O6 (C9): obrigações de devolver a cota (as mesmas regras da tabela do banco). */
  refunds: Array<FiscalQuotaRefund & FiscalScope & { lastErrorCode: string | null; createdBy: string; updatedAt: string; updatedBy: string | null }>;
  /** F4-FIX-O7 (item 1): nSeqEvento do emissor por evento (a coluna `provider_sequence`); fora da linha do tempo. */
  providerSequences: Map<string, number | null>;
  /** F4-102: diferenças do valor da autoridade (a tabela `fiscal_authority_divergences`). */
  divergences: Array<AuthorityDivergenceRecord & FiscalScope & { documentId: string }>;
};

const sameScope = (row: FiscalScope, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const sameOrigin = (row: FiscalDocumentRow, key: FiscalOriginKey) =>
  row.origin.kind === key.originKind && row.origin.id === key.originId && row.type === key.type && row.purpose === key.purpose;
const clone = <T>(value: T): T => structuredClone(value);

/**
 * F4-SRV-TELAS (E): grupo de itens da nota de venda, contrato e PDV (o mesmo do índice `fiscal_documents_one_live_per_origin_group`,
 * migração 20261210001250): produto = NF-e/NFC-e; serviço = NFS-e/NFS-e Nacional. Outras origens/modelos: sem grupo.
 */
const SALES_ORIGINS: readonly string[] = ['venda', 'contrato_ciclo', 'pdv'];
function itemGroupOf(row: Pick<FiscalDocumentRow, 'origin' | 'type'>): 'produto' | 'servico' | null {
  if (!SALES_ORIGINS.includes(row.origin.kind)) return null;
  if (row.type === 'nfe' || row.type === 'nfce') return 'produto';
  if (row.type === 'nfse' || row.type === 'nfse_nacional') return 'servico';
  return null;
}
const sameItemGroup = (a: FiscalDocumentRow, b: FiscalDocumentRow) => {
  const group = itemGroupOf(a);
  return group !== null && group === itemGroupOf(b) && a.origin.kind === b.origin.kind && a.origin.id === b.origin.id && a.purpose === b.purpose;
};

function groupOf(status: FiscalDocumentRow['status']): FiscalDocumentStatusGroup | null {
  if (status === 'autorizada') return 'autorizadas';
  if (status === 'cancelada') return 'canceladas';
  if (status === 'rejeitada' || status === 'denegada' || status === 'erro_envio') return 'rejeitadas';
  if (isPendingFiscalStatus(status) || status === 'rascunho') return 'pendentes';
  return null;
}

/**
 * Quantidade e valor (centavos inteiros) por grupo; o IBS/CBS do período vem de quem chama. FIX-CODEX-O6 (D2): soma só as
 * linhas do ambiente escolhido (`environment`); `others` = ambientes com nota que ficaram fora.
 */
export function countersOf(
  rows: readonly Pick<FiscalDocumentRow, 'status' | 'totals' | 'environment'>[],
  reformTaxesCents: FiscalReformTaxes = { ibsCents: 0, cbsCents: 0 },
  environment: FiscalEnvironment | null = totalsEnvironment(undefined, rows.map((row) => row.environment)),
): FiscalDocumentCounters {
  const counters: FiscalDocumentCounters = {
    pendentes: 0, autorizadas: 0, canceladas: 0, rejeitadas: 0,
    amountsCents: { pendentes: 0, autorizadas: 0, canceladas: 0, rejeitadas: 0, total: 0 },
    reformTaxesCents: { ...reformTaxesCents },
    environment,
    otherEnvironments: otherEnvironments(environment, rows.map((row) => row.environment)),
  };
  for (const row of rows) {
    if (row.environment !== environment) continue;
    const group = groupOf(row.status);
    if (group === null) continue;
    counters[group] += 1;
    counters.amountsCents[group] += row.totals.documentCents;
    counters.amountsCents.total += row.totals.documentCents;
  }
  return counters;
}

/** Nome do cliente que a busca pode casar: nunca de pessoa anonimizada ou excluída, nunca o documento. */
export type PartyNameLookup = (scope: FiscalScope, partyId: string) => string | null;

/** Filtro da lista (o mesmo do Postgres): período pela data do fato, tipo(s), estado, estabelecimento, destinatário e busca. O ambiente fica com `list` (D2). */
export function matchesListQuery(row: FiscalDocumentRow, query: FiscalDocumentListQuery, includeStatus = true, partyName: PartyNameLookup = () => null): boolean {
  if (query.from && row.factDate < query.from) return false;
  if (query.to && row.factDate > query.to) return false;
  if (query.type && row.type !== query.type) return false;
  if (query.types && query.types.length > 0 && !query.types.includes(row.type)) return false;
  if (includeStatus && query.status && row.status !== query.status) return false;
  if (query.establishmentId && row.establishmentId !== query.establishmentId) return false;
  if (query.recipientPartyId && row.recipientPartyId !== query.recipientPartyId) return false;
  if (query.originKind && row.origin.kind !== query.originKind) return false;
  if (query.originId && row.origin.id !== query.originId) return false;
  if (query.search) {
    const needle = query.search.toLowerCase();
    const haystack = [row.reference, row.number ?? '', row.accessKey ?? '', row.origin.id].join(' ').toLowerCase();
    const name = row.recipientPartyId ? partyName(row, row.recipientPartyId) : null;
    const term = normalizePartySearchTerm(query.search);
    if (!haystack.includes(needle) && !(name !== null && term !== '' && normalizePartySearchTerm(name).includes(term))) return false;
  }
  return true;
}

export class InMemoryFiscalDocumentRepository implements FiscalDocumentRepository<unknown> {
  constructor(private readonly state: State) {}

  private visible(scope: FiscalScope, owner?: string) {
    return [...this.state.documents.values()].filter((row) => sameScope(row, scope) && (owner === undefined || row.originOwnerId === owner));
  }

  async findById(_tx: unknown, scope: FiscalScope, id: string, owner?: string): Promise<FiscalDocumentRow | null> {
    const row = this.state.documents.get(id);
    return row && sameScope(row, scope) && (owner === undefined || row.originOwnerId === owner) ? clone(row) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null> {
    const row = this.visible(scope).find((item) => item.issueIdempotencyKeyHash === keyHash);
    return row ? clone(row) : null;
  }

  async findByCancelKey(_tx: unknown, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null> {
    const row = this.visible(scope).find((item) => (item.cancelIdempotencyKeyHash ?? null) === keyHash);
    return row ? clone(row) : null;
  }

  async findLiveByOrigin(_tx: unknown, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null> {
    const row = this.visible(scope).find((item) => sameOrigin(item, key) && isLiveFiscalStatus(item.status));
    return row ? clone(row) : null;
  }

  async findLatestAttempt(_tx: unknown, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null> {
    const rows = this.visible(scope).filter((item) => sameOrigin(item, key)).sort((a, b) => b.attempt - a.attempt);
    return rows[0] ? clone(rows[0]) : null;
  }

  async insertReservation(_tx: unknown, row: FiscalDocumentRow): Promise<boolean> {
    const scoped = this.visible(row);
    const conflict = this.state.documents.has(row.id)
      || scoped.some((item) => item.issueIdempotencyKeyHash === row.issueIdempotencyKeyHash
        || (item.type === row.type && item.reference === row.reference)
        || (sameOrigin(item, { originKind: row.origin.kind, originId: row.origin.id, type: row.type, purpose: row.purpose })
          && (item.attempt === row.attempt || (isLiveFiscalStatus(item.status) && isLiveFiscalStatus(row.status))))
        || (sameItemGroup(item, row) && isLiveFiscalStatus(item.status) && isLiveFiscalStatus(row.status)));
    if (conflict) return false;
    const { providerRequest, ...stored } = row;
    this.state.documents.set(row.id, clone({ ...stored, providerRequestStored: Boolean(providerRequest) }));
    if (providerRequest) this.state.requests.set(row.id, clone(providerRequest));
    return true;
  }

  async applyOutcome(_tx: unknown, scope: FiscalScope, id: string, expectedRowVersion: number, patch: FiscalDocumentOutcomePatch, at: Date): Promise<FiscalDocumentRow | null> {
    const row = this.state.documents.get(id);
    if (!row || !sameScope(row, scope) || row.rowVersion !== expectedRowVersion) return null;
    if (isLiveFiscalStatus(patch.status) && !isLiveFiscalStatus(row.status)) {
      const key = { originKind: row.origin.kind, originId: row.origin.id, type: row.type, purpose: row.purpose };
      if (this.visible(scope).some((item) => item.id !== id && (sameOrigin(item, key) || sameItemGroup(item, row)) && isLiveFiscalStatus(item.status))) return null;
    }
    const next: FiscalDocumentRow = {
      ...row,
      status: patch.status, providerStatus: patch.providerStatus, providerHttpStatus: patch.providerHttpStatus, providerResponse: clone(patch.providerResponse),
      accessKey: patch.accessKey, number: patch.number, series: patch.series, verificationCode: patch.verificationCode, protocol: patch.protocol,
      authorizedAt: patch.authorizedAt, processedAt: patch.processedAt, authorityStatusCode: patch.authorityStatusCode,
      authorityEnvironment: patch.authorityEnvironment, rejection: patch.rejection ? { ...patch.rejection } : null,
      recheck: { pendingSince: patch.pendingSince, nextCheckAt: patch.nextCheckAt, checkCount: patch.checkCount, alertAt: patch.alertAt, lastCheckedAt: patch.lastCheckedAt },
      rowVersion: row.rowVersion + 1,
      updatedAt: at.toISOString(),
      // F4-E1: ausente no patch = mantém.
      cancelledAt: patch.cancelledAt !== undefined ? patch.cancelledAt : (row.cancelledAt ?? null),
      cancelIdempotencyKeyHash: patch.cancelRequest !== undefined ? (patch.cancelRequest?.keyHash ?? null) : (row.cancelIdempotencyKeyHash ?? null),
      cancelRequestHash: patch.cancelRequest !== undefined ? (patch.cancelRequest?.requestHash ?? null) : (row.cancelRequestHash ?? null),
      providerRequestStored: patch.clearProviderRequest === true ? false : (row.providerRequestStored ?? false),
    };
    if (patch.clearProviderRequest === true) this.state.requests.delete(id);
    this.state.documents.set(id, next);
    return clone(next);
  }

  private partyName: PartyNameLookup = (scope, partyId) => {
    const party = this.state.parties.get(partyId);
    if (!party || !sameScope(party, scope) || party.anonymized || party.deleted) return null;
    return [party.name, party.tradeName ?? ''].join(' ');
  };

  private async reformTaxes(tx: unknown, row: FiscalDocumentRow): Promise<FiscalReformTaxes | null> {
    const snapshot = this.state.calculations ? await this.state.calculations.get(tx, row, row.calculationId) : null;
    return reformTaxesOf(snapshot?.result ?? null);
  }

  async list(tx: unknown, scope: FiscalScope, query: FiscalDocumentListQuery, owner?: string) {
    // FIX-CODEX-O6 (D2): `anyEnvironment` = todos os filtros menos o ambiente e o estado; os contadores somam UM ambiente.
    const anyEnvironment = this.visible(scope, owner).filter((row) => matchesListQuery(row, query, false, this.partyName));
    const environment = totalsEnvironment(query.environment, anyEnvironment.map((row) => row.environment));
    const scoped = anyEnvironment.filter((row) => !query.environment || row.environment === query.environment);
    const filtered = scoped.filter((row) => !query.status || row.status === query.status)
      .sort((a, b) => b.factDate.localeCompare(a.factDate) || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 50;
    const period: FiscalReformTaxes = { ibsCents: 0, cbsCents: 0 };
    for (const row of anyEnvironment) {
      if (row.environment !== environment || (query.status && row.status !== query.status)) continue;
      const taxes = await this.reformTaxes(tx, row);
      period.ibsCents += taxes?.ibsCents ?? 0;
      period.cbsCents += taxes?.cbsCents ?? 0;
    }
    const page = await Promise.all(filtered.slice(offset, offset + limit).map(async (row) => ({ ...clone(row), reformTaxes: await this.reformTaxes(tx, row) })));
    return { rows: page, total: filtered.length, counters: countersOf(anyEnvironment, period, environment) };
  }

  async dueForRecheck(_tx: unknown, scope: FiscalScope, now: Date, limit: number): Promise<FiscalDocumentRow[]> {
    const at = now.toISOString();
    return this.visible(scope)
      .filter((row) => row.recheck.nextCheckAt !== null && row.recheck.nextCheckAt <= at && isPendingFiscalStatus(row.status))
      .sort((a, b) => (a.recheck.nextCheckAt ?? '').localeCompare(b.recheck.nextCheckAt ?? '') || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(clone);
  }

  async appendEvent(_tx: unknown, scope: FiscalScope, input: NewFiscalDocumentEvent): Promise<FiscalDocumentEvent> {
    const { providerSequence, ...event } = input;
    const sequence = this.state.events.filter((item) => item.documentId === event.documentId && item.kind === event.kind).length + 1;
    this.state.sequence += 1;
    const stored: FiscalDocumentEvent & FiscalScope = {
      ...event, id: `evento-${String(this.state.sequence).padStart(6, '0')}`, sequence, tenantId: scope.tenantId, companyId: scope.companyId,
    };
    this.state.events.push(stored);
    // F4-FIX-O7 (item 1): o nSeqEvento do emissor fica só na linha, como no banco (a linha do tempo não o mostra).
    this.state.providerSequences.set(stored.id, providerSequence ?? null);
    const { tenantId: _tenant, companyId: _company, ...view } = stored;
    return clone(view);
  }

  async recordAuthorityDivergences(_tx: unknown, scope: FiscalScope, documentId: string, divergences: readonly AuthorityDivergence[], at: Date): Promise<AuthorityDivergence[]> {
    const added = divergences.filter((item) => !this.divergencesOf(scope, documentId).some((stored) => stored.field === item.field));
    this.state.divergences.push(...added.map((item) => ({
      ...item, tenantId: scope.tenantId, companyId: scope.companyId, documentId, detectedAt: at.toISOString(), reviewedAt: null, reviewedBy: null,
    })));
    return added;
  }

  async listAuthorityDivergences(_tx: unknown, scope: FiscalScope, documentId: string): Promise<AuthorityDivergenceRecord[]> {
    return this.divergencesOf(scope, documentId).map(({ field, dz23Cents, authorityCents, detectedAt, reviewedAt, reviewedBy }) => ({
      field, dz23Cents, authorityCents, detectedAt, reviewedAt, reviewedBy,
    })).sort((a, b) => (a.field < b.field ? -1 : 1));
  }

  async reviewAuthorityDivergences(_tx: unknown, scope: FiscalScope, documentId: string, review: { by: string; at: Date }): Promise<number> {
    const open = this.divergencesOf(scope, documentId).filter((item) => item.reviewedAt === null);
    for (const item of open) Object.assign(item, { reviewedAt: review.at.toISOString(), reviewedBy: review.by });
    return open.length;
  }

  private divergencesOf(scope: FiscalScope, documentId: string) {
    return this.state.divergences.filter((item) => item.documentId === documentId && sameScope(item, scope));
  }

  async listEvents(_tx: unknown, scope: FiscalScope, documentId: string): Promise<FiscalDocumentEvent[]> {
    return this.state.events
      .filter((event) => event.documentId === documentId && sameScope(event as FiscalDocumentEvent & FiscalScope, scope))
      .map((event) => {
        const { tenantId: _tenant, companyId: _company, ...view } = event as FiscalDocumentEvent & FiscalScope;
        return clone(view);
      });
  }

  async recordProviderCall(_tx: unknown, scope: FiscalScope, call: FiscalProviderCallRecord): Promise<void> {
    this.state.calls.push({ ...call, tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async findProviderRequest(_tx: unknown, scope: FiscalScope, id: string): Promise<Record<string, unknown> | null> {
    const row = this.state.documents.get(id);
    const body = this.state.requests.get(id);
    return row && sameScope(row, scope) && body ? clone(body) : null;
  }

  async clearProviderRequest(_tx: unknown, scope: FiscalScope, id: string, expectedRowVersion: number, at: Date): Promise<boolean> {
    const row = this.state.documents.get(id);
    if (!row || !sameScope(row, scope) || row.rowVersion !== expectedRowVersion || !this.state.requests.has(id)) return false;
    this.state.requests.delete(id);
    this.state.documents.set(id, { ...row, providerRequestStored: false, rowVersion: row.rowVersion + 1, updatedAt: at.toISOString() });
    return true;
  }

  async staleProviderRequests(_tx: unknown, scope: FiscalScope, before: Date, limit: number): Promise<Array<{ id: string; rowVersion: number }>> {
    return [...this.state.documents.values()]
      .filter((row) => sameScope(row, scope) && this.state.requests.has(row.id) && Date.parse(row.createdAt) < before.getTime())
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((row) => ({ id: row.id, rowVersion: row.rowVersion }));
  }

  async recordQuotaRefund(_tx: unknown, scope: FiscalScope, input: { documentId: string; consumptionKey: string; reason: FiscalQuotaRefundReason; at: Date; actorId: string }): Promise<void> {
    const exists = this.state.refunds.some((item) => sameScope(item, scope) && item.documentId === input.documentId && item.consumptionKey === input.consumptionKey);
    if (exists) return;
    this.state.sequence += 1;
    this.state.refunds.push({
      id: `estorno-${String(this.state.sequence).padStart(6, '0')}`, tenantId: scope.tenantId, companyId: scope.companyId, documentId: input.documentId,
      consumptionKey: input.consumptionKey, reason: input.reason, attempts: 0, nextAttemptAt: input.at.toISOString(), refundedAt: null, lastErrorCode: null,
      createdBy: input.actorId, updatedAt: input.at.toISOString(), updatedBy: null,
    });
  }

  async claimQuotaRefunds(_tx: unknown, scope: FiscalScope, input: { now: Date; leaseUntil: Date; limit: number; documentId?: string; actorId: string }): Promise<FiscalQuotaRefund[]> {
    const now = input.now.toISOString();
    const due = this.state.refunds
      .filter((item) => sameScope(item, scope) && item.refundedAt === null && item.nextAttemptAt <= now && (input.documentId === undefined || item.documentId === input.documentId))
      .sort((a, b) => a.nextAttemptAt.localeCompare(b.nextAttemptAt) || a.id.localeCompare(b.id))
      .slice(0, input.limit);
    for (const item of due) {
      item.attempts += 1;
      item.nextAttemptAt = input.leaseUntil.toISOString();
      item.updatedAt = now;
      item.updatedBy = input.actorId;
    }
    return due.map(({ tenantId: _tenant, companyId: _company, lastErrorCode: _code, createdBy: _createdBy, updatedAt: _updatedAt, updatedBy: _updatedBy, ...view }) => clone(view));
  }

  async finishQuotaRefund(_tx: unknown, scope: FiscalScope, id: string,
    result: ({ refundedAt: Date } | { errorCode: string; nextAttemptAt: Date }) & { actorId: string; at: Date }): Promise<void> {
    const item = this.state.refunds.find((candidate) => candidate.id === id && sameScope(candidate, scope) && candidate.refundedAt === null);
    if (!item) return;
    item.updatedAt = result.at.toISOString();
    item.updatedBy = result.actorId;
    if ('refundedAt' in result) {
      item.refundedAt = result.refundedAt.toISOString();
      item.lastErrorCode = null;
    } else {
      item.nextAttemptAt = result.nextAttemptAt.toISOString();
      item.lastErrorCode = result.errorCode;
    }
  }
}

export type InMemoryFiscalIssuanceBackend = FiscalIssuanceBackend<unknown> & {
  readonly memory: {
    documents(): FiscalDocumentRow[];
    events(): FiscalDocumentEvent[];
    providerCalls(): Array<FiscalProviderCallRecord & FiscalScope>;
    /** Grava uma linha pronta (fixtures de teste). */
    put(row: FiscalDocumentRow): void;
    /** F4-SRV-TELAS: cliente (pessoa) da nota, para a busca pelo nome. */
    putParty(party: InMemoryFiscalParty): void;
    /** F4-FIX-O7 (item 1): o nSeqEvento do emissor gravado com o evento; `null` = não gravado. */
    eventProviderSequence(eventId: string): number | null;
  };
};

/** calculations: o snapshot do cálculo (C1) de onde sai o IBS/CBS destacado da lista; sem ele, nada destacado. */
export function inMemoryFiscalIssuanceBackend(options: { calculations?: InMemoryCalculationReader } = {}): InMemoryFiscalIssuanceBackend {
  const state: State = { documents: new Map(), events: [], calls: [], sequence: 0, parties: new Map(), calculations: options.calculations ?? null, requests: new Map(), refunds: [], providerSequences: new Map(), divergences: [] };
  const repository = new InMemoryFiscalDocumentRepository(state);
  return {
    repository,
    transaction: async (_scope, work) => {
      const snapshot = { documents: clone(state.documents), events: clone(state.events), calls: clone(state.calls), sequence: state.sequence, requests: clone(state.requests), refunds: clone(state.refunds), providerSequences: new Map(state.providerSequences), divergences: clone(state.divergences) };
      try {
        return await work(undefined);
      } catch (error) {
        state.documents = snapshot.documents;
        state.events = snapshot.events;
        state.calls = snapshot.calls;
        state.sequence = snapshot.sequence;
        state.requests = snapshot.requests;
        state.refunds = snapshot.refunds;
        state.providerSequences = snapshot.providerSequences;
        state.divergences = snapshot.divergences;
        throw error;
      }
    },
    memory: {
      documents: () => [...state.documents.values()].map(clone),
      events: () => state.events.map(clone),
      eventProviderSequence: (eventId) => state.providerSequences.get(eventId) ?? null,
      providerCalls: () => state.calls.map(clone),
      put: (row) => { state.documents.set(row.id, clone(row)); },
      putParty: (party) => { state.parties.set(party.id, clone(party)); },
    },
  };
}
