import { randomUUID } from 'node:crypto';

import { compactSearchTerm } from '../search/search-text.js';
import {
  buildPartySearchText,
  buildPartySearchTextWithoutDocument,
  canonicalDocument,
  clampPage,
  dropUndefined,
  duplicate,
  mergePartyPatch,
  normalizePartyInput,
  normalizePartySearchTerm,
  partyDocumentSearchAllowed,
} from './parties.repository.js';
import { PARTY_ROLES, PartiesRepositoryError } from './parties.types.js';

import type { NormalizedParty } from './parties.repository.js';
import type {
  PartiesRepository,
  Party,
  PartyDocument,
  PartyInput,
  PartyListQuery,
  PartyListResult,
  PartyPatch,
  PartyScope,
} from './parties.types.js';

type StoredParty = {
  scopeKey: string;
  party: Party;
  deletedAt: string | null;
  legacySource: string | null;
  searchText: string;
};

/**
 * F2-B1: pessoas em memória (app de teste e desenvolvimento sem banco), com o contrato do Postgres:
 * isolamento por empresa, papéis válidos, documento único entre os cadastros vivos da empresa,
 * exclusão lógica, busca normalizada (mesma regra da coluna search_text) e id único global (PK).
 *
 * `tx` é aceito e ignorado: fora de `transaction()` cada escrita vale na hora; dentro, a que falhar
 * desfaz tudo o que a unidade de trabalho gravou (como o ROLLBACK). Transações rodam em série;
 * não chame `transaction()` dentro de outra.
 */
export class InMemoryPartiesRepository implements PartiesRepository<unknown> {
  private readonly rows = new Map<string, StoredParty>();
  private readonly referenced = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private clock = 0;

  transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const snapshot = new Map([...this.rows].map(([id, row]) => [id, structuredClone(row)]));
      try {
        return await work({});
      } catch (error) {
        this.rows.clear();
        for (const [id, row] of snapshot) this.rows.set(id, row);
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  /** Simula uma venda, contrato ou oportunidade apontando para a pessoa (teste do 409 PARTY_IN_USE). */
  setReferenced(scope: PartyScope, id: string, referenced = true): void {
    const key = refKey(scope, id);
    if (referenced) this.referenced.add(key);
    else this.referenced.delete(key);
  }

  /** F2-FIX7: simula a anonimização (LGPD, `anonymized_at`) para os testes da recusa de escrita. */
  markAnonymized(scope: PartyScope, id: string, at = this.now()): void {
    const row = this.alive(scope, id);
    if (!row) throw notFound();
    row.party = { ...row.party, anonymizedAt: at };
  }

  async list(scope: PartyScope, query: PartyListQuery): Promise<PartyListResult> {
    const { pageSize, offset } = clampPage(query);
    const roles = query.roles && query.roles.length > 0 ? PARTY_ROLES.filter((role) => query.roles!.includes(role)) : null;
    const search = query.search?.trim().replace(/\s+/gu, ' ') ?? '';
    const term = search === '' ? null : normalizePartySearchTerm(search);
    const compact = search === '' ? null : compactSearchTerm(search);
    const tag = query.tag?.trim() ?? '';
    const matches = [...this.rows.values()]
      .filter((row) => row.scopeKey === scopeKey(scope) && row.deletedAt === null)
      .filter((row) => !roles || row.party.roles.some((role) => roles.includes(role)))
      .filter((row) => tag === '' || row.party.tags.includes(tag))
      .filter((row) => query.active === undefined || row.party.active === query.active)
      .filter((row) => query.ownerId === undefined || row.party.ownerId === query.ownerId)
      .filter((row) => term === null || (term !== '' && matchesSearch(row.searchText, term, compact)))
      // F2-FIX2: para quem não vê o CPF da pessoa, a busca vale só fora do documento.
      .filter((row) => term === null || partyDocumentSearchAllowed(query.documentSearch, row.party)
        || matchesSearch(buildPartySearchTextWithoutDocument(row.party), term, compact))
      .sort((left, right) => compareText(normalizePartySearchTerm(left.party.name), normalizePartySearchTerm(right.party.name))
        || compareText(left.party.name, right.party.name) || compareText(left.party.id, right.party.id));
    return { items: matches.slice(offset, offset + pageSize).map((row) => structuredClone(row.party)), total: matches.length };
  }

  async get(scope: PartyScope, id: string): Promise<Party | null> {
    const row = this.alive(scope, id);
    return row ? structuredClone(row.party) : null;
  }

  async namesOf(scope: PartyScope, ids: readonly string[]): Promise<Map<string, string>> {
    return new Map(ids.flatMap((id) => {
      const row = this.alive(scope, id);
      return row ? [[row.party.id, row.party.name] as const] : [];
    }));
  }

  async findByDocument(scope: PartyScope, document: PartyDocument): Promise<Party | null> {
    let canonical: PartyDocument;
    try {
      canonical = canonicalDocument(document);
    } catch {
      return null;
    }
    const row = this.aliveByDocument(scope, canonical);
    return row ? structuredClone(row.party) : null;
  }

  async create(_tx: unknown, scope: PartyScope, input: PartyInput, actorId: string): Promise<Party> {
    const party = normalizePartyInput(input, actorId);
    if (party.document) {
      const existing = this.aliveByDocument(scope, party.document);
      if (existing) throw duplicate(existing.party.id);
    }
    const id = party.id ?? randomUUID();
    if (this.rows.has(id)) throw new PartiesRepositoryError('PARTY_ID_CONFLICT', 'Já existe um cadastro com este identificador.');
    const now = this.now();
    const stored: StoredParty = {
      scopeKey: scopeKey(scope),
      party: toParty(id, party, now, now),
      deletedAt: null,
      legacySource: party.legacySource,
      searchText: '',
    };
    stored.searchText = buildPartySearchText(stored.party);
    this.rows.set(id, stored);
    return structuredClone(stored.party);
  }

  async update(_tx: unknown, scope: PartyScope, id: string, patch: PartyPatch, actorId: string): Promise<{ before: Party; after: Party }> {
    const row = this.alive(scope, id);
    if (!row) throw notFound();
    const before = structuredClone(row.party);
    const party = normalizePartyInput(mergePartyPatch(before, patch), actorId);
    if (party.document) {
      const existing = this.aliveByDocument(scope, party.document);
      if (existing && existing.party.id !== id) throw duplicate(existing.party.id);
    }
    const next = toParty(id, { ...party, importBatchId: before.importBatchId ?? null, isDemo: before.isDemo, retentionUntil: before.retentionUntil ?? null }, before.createdAt, this.now());
    // Endereços e contatos só mudam quando vêm no patch (lista inteira); senão ficam os mesmos ids.
    if (patch.addresses === undefined) next.addresses = before.addresses;
    if (patch.contacts === undefined) next.contacts = before.contacts;
    if (before.anonymizedAt !== undefined) next.anonymizedAt = before.anonymizedAt;
    row.party = next;
    row.searchText = buildPartySearchText(next);
    return { before, after: structuredClone(next) };
  }

  async softDelete(_tx: unknown, scope: PartyScope, id: string, _actorId: string): Promise<void> {
    const row = this.alive(scope, id);
    if (!row) throw notFound();
    row.deletedAt = this.now();
  }

  async isReferenced(scope: PartyScope, id: string, _tx?: unknown): Promise<boolean> {
    return this.referenced.has(refKey(scope, id));
  }

  private alive(scope: PartyScope, id: string): StoredParty | null {
    const row = this.rows.get(id);
    return row && row.scopeKey === scopeKey(scope) && row.deletedAt === null ? row : null;
  }

  private aliveByDocument(scope: PartyScope, document: PartyDocument): StoredParty | null {
    for (const row of this.rows.values()) {
      if (row.scopeKey === scopeKey(scope) && row.deletedAt === null && row.party.anonymizedAt === undefined
        && row.party.document?.value === document.value) return row;
    }
    return null;
  }

  /** Relógio estritamente crescente (o banco carimba updated_at; aqui também nunca empata). */
  private now(): string {
    this.clock = Math.max(this.clock + 1, Date.now());
    return new Date(this.clock).toISOString();
  }
}

function toParty(id: string, party: NormalizedParty, createdAt: string, updatedAt: string): Party {
  return dropUndefined<Party>({
    id,
    kind: party.kind,
    roles: [...party.roles],
    name: party.name,
    tradeName: party.tradeName ?? undefined,
    document: party.document ? { ...party.document } : undefined,
    stateRegistration: party.stateRegistration ?? undefined,
    stateRegistrationUf: party.stateRegistrationUf ?? undefined,
    municipalRegistration: party.municipalRegistration ?? undefined,
    foreignTaxId: party.foreignTaxId ?? undefined,
    foreignTaxIdAbsenceReason: party.foreignTaxIdAbsenceReason ?? undefined,
    buyerType: party.buyerType ?? undefined,
    taxpayerIndicator: party.taxpayerIndicator,
    email: party.email ?? undefined,
    phone: party.phone ?? undefined,
    mobile: party.mobile ?? undefined,
    birthDate: party.birthDate ?? undefined,
    notes: party.notes ?? undefined,
    tags: [...party.tags],
    addresses: party.addresses.map((address) => dropUndefined({
      id: address.id ?? randomUUID(),
      kind: address.kind,
      postalCode: address.postalCode ?? undefined,
      street: address.street ?? undefined,
      number: address.number ?? undefined,
      complement: address.complement ?? undefined,
      district: address.district ?? undefined,
      city: address.city ?? undefined,
      cityIbge: address.cityIbge ?? undefined,
      state: address.state ?? undefined,
      country: address.country,
      countryBacen: address.countryBacen ?? undefined,
    })),
    contacts: party.contacts.map((contact) => dropUndefined({
      id: contact.id ?? randomUUID(),
      name: contact.name,
      role: contact.role ?? undefined,
      email: contact.email ?? undefined,
      phone: contact.phone ?? undefined,
      isBilling: contact.isBilling,
    })),
    creditLimitCents: party.creditLimitCents,
    creditStatus: party.creditStatus,
    defaultPriceListId: party.defaultPriceListId ?? undefined,
    defaultSalespersonId: party.defaultSalespersonId ?? undefined,
    paymentTermsDays: party.paymentTermsDays ?? undefined,
    active: party.active,
    ownerId: party.ownerId,
    importBatchId: party.importBatchId ?? undefined,
    isDemo: party.isDemo,
    anonymizedAt: undefined,
    retentionUntil: party.retentionUntil ?? undefined,
    createdAt,
    updatedAt,
  });
}

function scopeKey(scope: PartyScope): string {
  return JSON.stringify([scope.tenantId, scope.companyId]);
}

function refKey(scope: PartyScope, id: string): string {
  return JSON.stringify([scope.tenantId, scope.companyId, id]);
}

/** O mesmo LIKE do banco: termo normalizado ou a forma compacta (documento/telefone com máscara). */
function matchesSearch(text: string, term: string, compact: string | null): boolean {
  return text.includes(term) || (compact !== null && text.includes(compact));
}

/** Ordem por código de ponto, como o ORDER BY ... COLLATE "C" do banco. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function notFound(): PartiesRepositoryError {
  return new PartiesRepositoryError('PARTY_NOT_FOUND', 'Cadastro não encontrado.');
}
