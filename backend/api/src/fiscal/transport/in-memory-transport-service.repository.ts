/**
 * F4-M1: prestações de transporte em memória (testes e app de teste). Mesmo contrato do Postgres: escopo por empresa,
 * "só os seus" pelo dono, versão conferida na edição, recusa de edição com nota viva (como o gatilho do banco).
 */
import { TransportServiceError } from './transport-service.types.js';

import type {
  TransportCarrierSettings,
  TransportEmitterSnapshot,
  TransportPartySnapshot,
  TransportServiceRepository,
} from './transport-service.repository.js';
import type { TransportServiceBackend } from './transport-service.service.js';
import type { TransportScope, TransportServiceListQuery, TransportServiceRow } from './transport-service.types.js';
import type { PartyReach } from '../../parties/party-reach.js';

export interface InMemoryTransportSeed {
  /** establishmentId → emitente (estabelecimento ativo da empresa). */
  establishments?: Record<string, TransportEmitterSnapshot & TransportScope>;
  /** partyId → pessoa da empresa. */
  parties?: Record<string, TransportPartySnapshot & TransportScope>;
  carrier?: Record<string, TransportCarrierSettings>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sameScope = (a: TransportScope, b: TransportScope) => a.tenantId === b.tenantId && a.companyId === b.companyId;

export class InMemoryTransportServiceRepository implements TransportServiceRepository<unknown> {
  readonly rows = new Map<string, TransportServiceRow>();
  /** `${companyId}|${serviceId}` com nota viva (o teste liga e desliga; a D4 é quem cria a nota). */
  readonly liveOrigins = new Set<string>();

  constructor(readonly seed: InMemoryTransportSeed = {}) {}

  markLive(scope: TransportScope, id: string, live = true): void {
    const key = `${scope.companyId}|${id}`;
    if (live) this.liveOrigins.add(key);
    else this.liveOrigins.delete(key);
  }

  async findByIdempotencyKey(_tx: unknown, scope: TransportScope, keyHash: string): Promise<TransportServiceRow | null> {
    const found = [...this.rows.values()].find((row) => sameScope(row, scope) && row.createIdempotencyKeyHash === keyHash);
    return found ? clone(found) : null;
  }

  async findById(_tx: unknown, scope: TransportScope, id: string, owner?: string): Promise<TransportServiceRow | null> {
    const row = this.rows.get(id);
    if (!row || !sameScope(row, scope) || (owner !== undefined && row.ownerId !== owner)) return null;
    return clone(row);
  }

  async insert(_tx: unknown, scope: TransportScope, row: TransportServiceRow): Promise<boolean> {
    if (this.rows.has(row.id) || [...this.rows.values()].some((item) => sameScope(item, scope) && item.createIdempotencyKeyHash === row.createIdempotencyKeyHash)) {
      return false;
    }
    this.rows.set(row.id, clone(row));
    return true;
  }

  async update(_tx: unknown, scope: TransportScope, row: TransportServiceRow, expectedRowVersion: number): Promise<TransportServiceRow | null> {
    const current = this.rows.get(row.id);
    if (!current || !sameScope(current, scope) || current.rowVersion !== expectedRowVersion) return null;
    if (this.liveOrigins.has(`${scope.companyId}|${row.id}`)) throw new TransportServiceError('FISCAL_ORIGIN_LOCKED');
    this.rows.set(row.id, clone(row));
    return clone(row);
  }

  async list(_tx: unknown, scope: TransportScope, query: TransportServiceListQuery, owner?: string): Promise<{ rows: TransportServiceRow[]; total: number }> {
    const all = [...this.rows.values()]
      .filter((row) => sameScope(row, scope) && (owner === undefined || row.ownerId === owner))
      .filter((row) => (!query.kind || row.kind === query.kind) && (!query.establishmentId || row.establishmentId === query.establishmentId)
        && (!query.from || row.factDate >= query.from) && (!query.to || row.factDate <= query.to))
      .sort((a, b) => (a.factDate === b.factDate ? (a.createdAt < b.createdAt ? 1 : -1) : a.factDate < b.factDate ? 1 : -1));
    const offset = query.offset ?? 0;
    return { rows: all.slice(offset, offset + (query.limit ?? 50)).map(clone), total: all.length };
  }

  async hasLiveFiscalDocument(_tx: unknown, scope: TransportScope, id: string): Promise<boolean> {
    return this.liveOrigins.has(`${scope.companyId}|${id}`);
  }

  async liveFiscalDocumentOrigins(_tx: unknown, scope: TransportScope, ids: readonly string[]): Promise<Set<string>> {
    return new Set(ids.filter((id) => this.liveOrigins.has(`${scope.companyId}|${id}`)));
  }

  async establishmentExists(_tx: unknown, scope: TransportScope, id: string): Promise<boolean> {
    const found = this.seed.establishments?.[id];
    return Boolean(found && sameScope(found, scope));
  }

  async missingParties(_tx: unknown, scope: TransportScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]> {
    return ids.filter((id) => {
      const party = this.seed.parties?.[id];
      return !party || !sameScope(party, scope) || reaches?.({ id }) === false;
    });
  }

  async partySnapshots(_tx: unknown, scope: TransportScope, ids: readonly string[]): Promise<TransportPartySnapshot[]> {
    return ids.flatMap((id) => {
      const party = this.seed.parties?.[id];
      if (!party || !sameScope(party, scope)) return [];
      const { tenantId: _t, companyId: _c, ...snapshot } = party;
      return [clone(snapshot)];
    });
  }

  async emitter(_tx: unknown, scope: TransportScope, establishmentId: string): Promise<TransportEmitterSnapshot | null> {
    const found = this.seed.establishments?.[establishmentId];
    if (!found || !sameScope(found, scope)) return null;
    const { tenantId: _t, companyId: _c, ...snapshot } = found;
    return clone(snapshot);
  }

  async carrierSettings(_tx: unknown, _scope: TransportScope, establishmentId: string): Promise<TransportCarrierSettings> {
    return this.seed.carrier?.[establishmentId] ?? { rntrcConfigured: false, osRegistrationConfigured: false };
  }
}

export type InMemoryTransportBackend = TransportServiceBackend<unknown> & { repository: InMemoryTransportServiceRepository };

export function inMemoryTransportServiceBackend(seed: InMemoryTransportSeed = {}): InMemoryTransportBackend {
  const repository = new InMemoryTransportServiceRepository(seed);
  return { repository, transaction: async (_scope, work) => work(undefined) };
}
