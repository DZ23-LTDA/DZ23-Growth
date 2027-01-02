/**
 * F4-M3: manifestos em memória (testes e app de teste). Mesmo contrato do Postgres: escopo por empresa, "só os seus"
 * pelo dono, versão conferida na edição, recusa de edição com MDF-e vivo (como o gatilho do banco), alerta único por
 * MDF-e por dia. O "MDF-e vivo" vem do repositório de documentos da D4 em memória (quando ligado) ou de `markLive`.
 */
import { inMemoryFleetBackend } from '../fleet/fleet.repository.js';
import { ManifestError } from './manifest.types.js';

import type { FiscalDocumentRepository } from '../issuance/fiscal-document.repository.js';
import type { CarrierRntrcFlags } from '../transport/carrier-settings.js';
import type { InMemoryFleetRepository, InMemoryFleetSeed } from '../fleet/fleet.repository.js';
import type {
  ManifestBackend,
  ManifestDfeInclusion,
  ManifestEmitterSnapshot,
  ManifestMunicipalityNames,
  ManifestPartySnapshot,
  ManifestRepository,
  OpenManifestAlert,
} from './manifest.repository.js';
import type { ManifestListQuery, ManifestRow, ManifestScope } from './manifest.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

export interface InMemoryManifestSeed {
  establishments?: Record<string, ManifestEmitterSnapshot & ManifestScope>;
  /** partyId → pessoa da empresa (com CPF/CNPJ). */
  parties?: Record<string, ManifestPartySnapshot & ManifestScope>;
  /** establishmentId → RNTRC no cofre do emissor (`rntrcConfigured`) e no cadastro do DZ23 (`rntrcRegistered`). */
  carrier?: Record<string, CarrierRntrcFlags>;
  /** Código IBGE → nome (tabela oficial em memória). */
  municipalities?: Record<string, string>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const same = (a: ManifestScope, b: ManifestScope) => a.tenantId === b.tenantId && a.companyId === b.companyId;

export class InMemoryManifestRepository implements ManifestRepository<unknown> {
  readonly rows = new Map<string, ManifestRow>();
  readonly liveOrigins = new Set<string>();
  readonly eventDriverRows: Array<ManifestScope & { manifestId: string; documentId: string; driverId: string }> = [];
  readonly alerts: Array<ManifestScope & OpenManifestAlert> = [];
  readonly dfeRows: Array<ManifestScope & ManifestDfeInclusion> = [];
  /** Documentos da D4 em memória: "MDF-e vivo" de verdade. */
  documents: FiscalDocumentRepository<unknown> | null = null;

  constructor(readonly seed: InMemoryManifestSeed = {}) {}

  markLive(scope: ManifestScope, id: string, live = true): void {
    const key = `${scope.companyId}|${id}`;
    if (live) this.liveOrigins.add(key);
    else this.liveOrigins.delete(key);
  }

  async findByIdempotencyKey(_tx: unknown, scope: ManifestScope, keyHash: string): Promise<ManifestRow | null> {
    const found = [...this.rows.values()].find((row) => same(row, scope) && row.createIdempotencyKeyHash === keyHash);
    return found ? clone(found) : null;
  }

  async findById(_tx: unknown, scope: ManifestScope, id: string, owner?: string): Promise<ManifestRow | null> {
    const row = this.rows.get(id);
    if (!row || !same(row, scope) || (owner !== undefined && row.ownerId !== owner)) return null;
    return clone(row);
  }

  async insert(_tx: unknown, scope: ManifestScope, row: ManifestRow): Promise<boolean> {
    if (this.rows.has(row.id) || [...this.rows.values()].some((item) => same(item, scope) && item.createIdempotencyKeyHash === row.createIdempotencyKeyHash)) return false;
    this.rows.set(row.id, clone(row));
    return true;
  }

  async update(tx: unknown, scope: ManifestScope, row: ManifestRow, expectedRowVersion: number): Promise<ManifestRow | null> {
    const current = this.rows.get(row.id);
    if (!current || !same(current, scope) || current.rowVersion !== expectedRowVersion) return null;
    if (await this.hasLiveFiscalDocument(tx, scope, row.id)) throw new ManifestError('FISCAL_ORIGIN_LOCKED');
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async list(_tx: unknown, scope: ManifestScope, query: ManifestListQuery, owner?: string): Promise<{ rows: ManifestRow[]; total: number }> {
    const all = [...this.rows.values()]
      .filter((row) => same(row, scope) && (owner === undefined || row.ownerId === owner))
      .filter((row) => (!query.establishmentId || row.establishmentId === query.establishmentId) && (!query.from || row.factDate >= query.from)
        && (!query.to || row.factDate <= query.to))
      .sort((a, b) => (a.factDate === b.factDate ? (a.createdAt < b.createdAt ? 1 : -1) : a.factDate < b.factDate ? 1 : -1));
    const offset = query.offset ?? 0;
    return { rows: all.slice(offset, offset + (query.limit ?? 50)).map(clone), total: all.length };
  }

  async hasLiveFiscalDocument(tx: unknown, scope: ManifestScope, id: string): Promise<boolean> {
    if (this.liveOrigins.has(`${scope.companyId}|${id}`)) return true;
    if (!this.documents) return false;
    return (await this.documents.findLiveByOrigin(tx, scope, { originKind: 'manifesto', originId: id, type: 'mdfe', purpose: 'normal' })) !== null;
  }

  async liveFiscalDocumentOrigins(tx: unknown, scope: ManifestScope, ids: readonly string[]): Promise<Set<string>> {
    const live = new Set(ids.filter((id) => this.liveOrigins.has(`${scope.companyId}|${id}`)));
    if (!this.documents) return live;
    for (const id of ids) {
      if (await this.documents.findLiveByOrigin(tx, scope, { originKind: 'manifesto', originId: id, type: 'mdfe', purpose: 'normal' })) live.add(id);
    }
    return live;
  }

  async mdfesWithPendingEvents(tx: unknown, scope: ManifestScope, limit: number): Promise<string[]> {
    if (!this.documents) return [];
    const marker = (message: string | null) => /idem:([0-9a-f]{32})/u.exec(message ?? '')?.[1] ?? null;
    const out: string[] = [];
    for (let offset = 0; out.length < limit; offset += 100) {
      const page = await this.documents.list(tx, scope, { type: 'mdfe', status: 'autorizada', limit: 100, offset });
      for (const row of page.rows) {
        const events = (await this.documents.listEvents(tx, scope, row.id)).filter((event) => ['encerramento', 'inclusao_condutor', 'inclusao_dfe'].includes(event.kind));
        const pending = events.some((event) => ['processando', 'situacao_incerta'].includes(event.result)
          && !events.some((other) => other.kind === event.kind && ['registrado', 'rejeitado'].includes(other.result) && marker(other.message) === marker(event.message)));
        if (pending && out.length < limit) out.push(row.id);
      }
      if (page.rows.length < 100) break;
    }
    return out.sort();
  }

  async openMdfes(tx: unknown, scope: ManifestScope): Promise<string[]> {
    if (!this.documents) return [];
    const out: string[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await this.documents.list(tx, scope, { type: 'mdfe', status: 'autorizada', limit: 100, offset });
      for (const row of page.rows) {
        if (row.origin.kind !== 'manifesto' || !row.authorizedAt || row.providerStatus === 'encerrado') continue;
        const closed = (await this.documents.listEvents(tx, scope, row.id))
          .some((event) => event.kind === 'encerramento' && event.result === 'registrado' && /^\d{15}$/u.test(event.protocol ?? ''));
        if (!closed) out.push(row.id);
      }
      if (page.rows.length < 100) return out;
    }
  }

  async establishmentExists(_tx: unknown, scope: ManifestScope, id: string): Promise<boolean> {
    const found = this.seed.establishments?.[id];
    return Boolean(found && same(found, scope));
  }

  async missingParties(_tx: unknown, scope: ManifestScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]> {
    return ids.filter((id) => {
      const party = this.seed.parties?.[id];
      return !party || !same(party, scope) || !party.documentValue || reaches?.({ id }) === false;
    });
  }

  async partySnapshots(_tx: unknown, scope: ManifestScope, ids: readonly string[]): Promise<ManifestPartySnapshot[]> {
    return ids.flatMap((id) => {
      const party = this.seed.parties?.[id];
      if (!party || !same(party, scope)) return [];
      const { tenantId: _t, companyId: _c, ...snapshot } = party;
      return [clone(snapshot)];
    });
  }

  async emitter(_tx: unknown, scope: ManifestScope, establishmentId: string): Promise<ManifestEmitterSnapshot | null> {
    const found = this.seed.establishments?.[establishmentId];
    if (!found || !same(found, scope)) return null;
    const { tenantId: _t, companyId: _c, ...snapshot } = found;
    return clone(snapshot);
  }

  async carrierSettings(_tx: unknown, _scope: ManifestScope, establishmentId: string): Promise<CarrierRntrcFlags> {
    return this.seed.carrier?.[establishmentId] ?? { rntrcConfigured: false };
  }

  async addEventDriver(_tx: unknown, scope: ManifestScope, input: { manifestId: string; documentId: string; driverId: string }): Promise<void> {
    this.eventDriverRows.push({ ...scope, manifestId: input.manifestId, documentId: input.documentId, driverId: input.driverId });
  }

  async eventDrivers(_tx: unknown, scope: ManifestScope, manifestId: string, documentId: string): Promise<string[]> {
    return this.eventDriverRows.filter((row) => same(row, scope) && row.manifestId === manifestId && row.documentId === documentId).map((row) => row.driverId);
  }

  async insertDfeInclusion(_tx: unknown, scope: ManifestScope, inclusion: ManifestDfeInclusion): Promise<boolean> {
    if (this.dfeRows.some((row) => same(row, scope) && row.documentId === inclusion.documentId && row.marker === inclusion.marker)) return false;
    this.dfeRows.push({ ...scope, ...clone(inclusion) });
    return true;
  }

  async dfeInclusions(_tx: unknown, scope: ManifestScope, documentId: string): Promise<ManifestDfeInclusion[]> {
    return this.dfeRows.filter((row) => same(row, scope) && row.documentId === documentId).map(({ tenantId: _t, companyId: _c, ...row }) => clone(row));
  }

  async insertOpenAlert(_tx: unknown, scope: ManifestScope, alert: OpenManifestAlert): Promise<boolean> {
    if (this.alerts.some((row) => same(row, scope) && row.documentId === alert.documentId && row.alertDate === alert.alertDate)) return false;
    this.alerts.push({ ...scope, ...clone(alert) });
    return true;
  }

  async listOpenAlerts(_tx: unknown, scope: ManifestScope, query: { from?: string; documentId?: string } = {}, owner?: string): Promise<OpenManifestAlert[]> {
    const ownedBy = (manifestId: string) => {
      const manifest = this.rows.get(manifestId);
      return manifest !== undefined && same(manifest, scope) && manifest.ownerId === owner;
    };
    return this.alerts.filter((row) => same(row, scope) && (!query.from || row.alertDate >= query.from) && (!query.documentId || row.documentId === query.documentId)
      && (owner === undefined || ownedBy(row.manifestId)))
      .map(({ tenantId: _t, companyId: _c, ...alert }) => clone(alert));
  }
}

export type InMemoryManifestBackend = ManifestBackend<unknown> & { repository: InMemoryManifestRepository; fleet: InMemoryFleetRepository };

export function inMemoryMunicipalityNames(names: Record<string, string> = {}): ManifestMunicipalityNames {
  return { async nameOf(_scope, cityIbge) { return names[cityIbge] ?? null; } };
}

export function inMemoryManifestBackend(seed: InMemoryManifestSeed = {}, fleetSeed: InMemoryFleetSeed = {}): InMemoryManifestBackend {
  const repository = new InMemoryManifestRepository(seed);
  const fleet = inMemoryFleetBackend(fleetSeed).fleet;
  return { repository, fleet, municipalities: inMemoryMunicipalityNames(seed.municipalities), transaction: async (_scope, work) => work(undefined) };
}
