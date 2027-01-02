/**
 * F4-M3: gravação da frota (migração 20261210000720: `public.transport_vehicles` e `public.transport_drivers`). Roda na
 * transação de quem chama, aberta por `withTenantScope` (dz23_app com a RLS da empresa). Placa e CPF são únicos por
 * empresa (índice do banco); a edição confere a versão (`row_version`). Nenhuma leitura devolve o CPF para fora do
 * servidor: a API usa `toDriverView` (CPF mascarado).
 */
import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { DriverRow, FleetListQuery, FleetScope, VehicleRow } from './fleet.types.js';
import type { PartyReach } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';

export type FleetInsertResult = 'inserted' | 'key_conflict' | 'duplicate';

export interface FleetRepository<Tx = unknown> {
  findVehicleByKey(tx: Tx, scope: FleetScope, keyHash: string): Promise<VehicleRow | null>;
  findVehicle(tx: Tx, scope: FleetScope, id: string, options?: { forUpdate?: boolean }): Promise<VehicleRow | null>;
  vehiclesByIds(tx: Tx, scope: FleetScope, ids: readonly string[]): Promise<VehicleRow[]>;
  insertVehicle(tx: Tx, scope: FleetScope, row: VehicleRow, actorId: string): Promise<FleetInsertResult>;
  /** `null` = versão mudou; `'duplicate'` = placa de outro veículo. */
  updateVehicle(tx: Tx, scope: FleetScope, row: VehicleRow, expectedRowVersion: number, actorId: string): Promise<VehicleRow | null | 'duplicate'>;
  listVehicles(tx: Tx, scope: FleetScope, query: FleetListQuery): Promise<{ rows: VehicleRow[]; total: number }>;

  findDriverByKey(tx: Tx, scope: FleetScope, keyHash: string): Promise<DriverRow | null>;
  findDriver(tx: Tx, scope: FleetScope, id: string, options?: { forUpdate?: boolean }): Promise<DriverRow | null>;
  driversByIds(tx: Tx, scope: FleetScope, ids: readonly string[]): Promise<DriverRow[]>;
  insertDriver(tx: Tx, scope: FleetScope, row: DriverRow, actorId: string): Promise<FleetInsertResult>;
  updateDriver(tx: Tx, scope: FleetScope, row: DriverRow, expectedRowVersion: number, actorId: string): Promise<DriverRow | null>;
  listDrivers(tx: Tx, scope: FleetScope, query: FleetListQuery): Promise<{ rows: DriverRow[]; total: number }>;

  establishmentExists(tx: Tx, scope: FleetScope, id: string): Promise<boolean>;
  /** A pessoa existe nesta empresa (não apagada nem anonimizada) e tem CPF ou CNPJ. */
  partyHasDocument(tx: Tx, scope: FleetScope, id: string, reaches?: PartyReach): Promise<boolean>;
}

export interface FleetBackend<Tx = unknown> {
  readonly fleet: FleetRepository<Tx>;
  transaction<T>(scope: FleetScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

type VehicleDb = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; kind: string; plate: string; renavam: string | null; tare_kg: number;
  capacity_kg: number | null; capacity_m3: number | null; body_type: string; wheel_type: string | null; ownership: string; owner_party_id: string | null;
  owner_rntrc: string | null; owner_type: string | null; uf: string | null; active: boolean; row_version: number; create_idempotency_key_hash: string;
  create_request_hash: string; last_update_key_hash: string | null; last_update_request_hash: string | null; created_at: string; updated_at: string;
};
type DriverDb = {
  id: string; tenant_id: string; company_id: string; name: string; cpf: string; active: boolean; row_version: number; create_idempotency_key_hash: string;
  create_request_hash: string; last_update_key_hash: string | null; last_update_request_hash: string | null; created_at: string; updated_at: string;
};

const VEHICLE_SELECT = sql`SELECT v.id::text AS id, v.tenant_id, v.company_id, v.establishment_id::text AS establishment_id, v.kind, v.plate, v.renavam, v.tare_kg,
  v.capacity_kg, v.capacity_m3, v.body_type, v.wheel_type, v.ownership, v.owner_party_id::text AS owner_party_id, v.owner_rntrc, v.owner_type, v.uf, v.active,
  v.row_version, v.create_idempotency_key_hash, v.create_request_hash, v.last_update_key_hash, v.last_update_request_hash,
  ${iso('v.created_at')} AS created_at, ${iso('v.updated_at')} AS updated_at FROM public.transport_vehicles AS v`;
const DRIVER_SELECT = sql`SELECT d.id::text AS id, d.tenant_id, d.company_id, d.name, d.cpf, d.active, d.row_version, d.create_idempotency_key_hash,
  d.create_request_hash, d.last_update_key_hash, d.last_update_request_hash, ${iso('d.created_at')} AS created_at, ${iso('d.updated_at')} AS updated_at
  FROM public.transport_drivers AS d`;

function vehicleOf(row: VehicleDb): VehicleRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id, kind: row.kind as VehicleRow['kind'], plate: row.plate,
    renavam: row.renavam, tareKg: Number(row.tare_kg), capacityKg: row.capacity_kg === null ? null : Number(row.capacity_kg),
    capacityM3: row.capacity_m3 === null ? null : Number(row.capacity_m3), bodyType: row.body_type as VehicleRow['bodyType'],
    wheelType: row.wheel_type as VehicleRow['wheelType'], ownership: row.ownership as VehicleRow['ownership'], ownerPartyId: row.owner_party_id,
    ownerRntrc: row.owner_rntrc, ownerType: row.owner_type as VehicleRow['ownerType'], uf: row.uf, active: row.active, rowVersion: row.row_version,
    createKeyHash: row.create_idempotency_key_hash, createRequestHash: row.create_request_hash, lastUpdateKeyHash: row.last_update_key_hash,
    lastUpdateRequestHash: row.last_update_request_hash, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function driverOf(row: DriverDb): DriverRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, name: row.name, cpf: row.cpf, active: row.active, rowVersion: row.row_version,
    createKeyHash: row.create_idempotency_key_hash, createRequestHash: row.create_request_hash, lastUpdateKeyHash: row.last_update_key_hash,
    lastUpdateRequestHash: row.last_update_request_hash, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function uniqueViolation(error: unknown, constraint: string): boolean {
  const value = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (value?.code ?? value?.cause?.code) === '23505' && (value?.constraint ?? value?.cause?.constraint) === constraint;
}

const scopeV = (scope: FleetScope) => sql`v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId}`;
const scopeD = (scope: FleetScope) => sql`d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId}`;
const idList = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);

export class PostgresFleetRepository implements FleetRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async findVehicleByKey(tx: DatabaseTransaction, scope: FleetScope, keyHash: string): Promise<VehicleRow | null> {
    const found = await this.rows<VehicleDb>(tx, sql`${VEHICLE_SELECT} WHERE ${scopeV(scope)} AND v.create_idempotency_key_hash = ${keyHash} LIMIT 1`);
    return found[0] ? vehicleOf(found[0]) : null;
  }

  async findVehicle(tx: DatabaseTransaction, scope: FleetScope, id: string, options: { forUpdate?: boolean } = {}): Promise<VehicleRow | null> {
    if (!UUID.test(id)) return null;
    const lock = options.forUpdate ? sql` FOR UPDATE` : sql``;
    const found = await this.rows<VehicleDb>(tx, sql`${VEHICLE_SELECT} WHERE ${scopeV(scope)} AND v.id = ${id}::uuid LIMIT 1${lock}`);
    return found[0] ? vehicleOf(found[0]) : null;
  }

  async vehiclesByIds(tx: DatabaseTransaction, scope: FleetScope, ids: readonly string[]): Promise<VehicleRow[]> {
    const valid = ids.filter((id) => UUID.test(id));
    if (valid.length === 0) return [];
    return (await this.rows<VehicleDb>(tx, sql`${VEHICLE_SELECT} WHERE ${scopeV(scope)} AND v.id IN (${idList(valid)})`)).map(vehicleOf);
  }

  async insertVehicle(tx: DatabaseTransaction, scope: FleetScope, row: VehicleRow, actorId: string): Promise<FleetInsertResult> {
    try {
      const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.transport_vehicles (id, tenant_id, company_id, establishment_id, kind, plate, renavam,
          tare_kg, capacity_kg, capacity_m3, body_type, wheel_type, ownership, owner_party_id, owner_rntrc, owner_type, uf, active, row_version,
          create_idempotency_key_hash, create_request_hash, created_by, updated_by)
        VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.kind}, ${row.plate}, ${row.renavam}, ${row.tareKg},
          ${row.capacityKg}, ${row.capacityM3}, ${row.bodyType}, ${row.wheelType}, ${row.ownership}, ${row.ownerPartyId}::uuid, ${row.ownerRntrc}, ${row.ownerType},
          ${row.uf}, ${row.active}, ${row.rowVersion}, ${row.createKeyHash}, ${row.createRequestHash}, ${actorId}, ${actorId})
        ON CONFLICT ON CONSTRAINT transport_vehicles_idempotency_key DO NOTHING RETURNING id::text AS id`);
      return inserted.length > 0 ? 'inserted' : 'key_conflict';
    } catch (error) {
      if (uniqueViolation(error, 'transport_vehicles_plate_key')) return 'duplicate';
      throw error;
    }
  }

  async updateVehicle(tx: DatabaseTransaction, scope: FleetScope, row: VehicleRow, expectedRowVersion: number, actorId: string): Promise<VehicleRow | null | 'duplicate'> {
    try {
      const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.transport_vehicles AS v SET plate = ${row.plate}, renavam = ${row.renavam},
          tare_kg = ${row.tareKg}, capacity_kg = ${row.capacityKg}, capacity_m3 = ${row.capacityM3}, body_type = ${row.bodyType}, wheel_type = ${row.wheelType},
          ownership = ${row.ownership}, owner_party_id = ${row.ownerPartyId}::uuid, owner_rntrc = ${row.ownerRntrc}, owner_type = ${row.ownerType}, uf = ${row.uf},
          active = ${row.active}, row_version = ${row.rowVersion}, last_update_key_hash = ${row.lastUpdateKeyHash},
          last_update_request_hash = ${row.lastUpdateRequestHash}, updated_by = ${actorId}
        WHERE ${scopeV(scope)} AND v.id = ${row.id}::uuid AND v.row_version = ${expectedRowVersion} RETURNING v.id::text AS id`);
      if (updated.length === 0) return null;
    } catch (error) {
      if (uniqueViolation(error, 'transport_vehicles_plate_key')) return 'duplicate';
      throw error;
    }
    return this.findVehicle(tx, scope, row.id);
  }

  async listVehicles(tx: DatabaseTransaction, scope: FleetScope, query: FleetListQuery): Promise<{ rows: VehicleRow[]; total: number }> {
    const filters: SQL[] = [scopeV(scope)];
    if (query.establishmentId) filters.push(sql`v.establishment_id = ${query.establishmentId}::uuid`);
    if (query.kind) filters.push(sql`v.kind = ${query.kind}`);
    if (query.active !== undefined) filters.push(sql`v.active = ${query.active}`);
    const where = sql.join(filters, sql` AND `);
    const rows = await this.rows<VehicleDb>(tx, sql`${VEHICLE_SELECT} WHERE ${where} ORDER BY v.plate, v.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.transport_vehicles AS v WHERE ${where}`);
    return { rows: rows.map(vehicleOf), total: Number(total[0]?.total ?? 0) };
  }

  async findDriverByKey(tx: DatabaseTransaction, scope: FleetScope, keyHash: string): Promise<DriverRow | null> {
    const found = await this.rows<DriverDb>(tx, sql`${DRIVER_SELECT} WHERE ${scopeD(scope)} AND d.create_idempotency_key_hash = ${keyHash} LIMIT 1`);
    return found[0] ? driverOf(found[0]) : null;
  }

  async findDriver(tx: DatabaseTransaction, scope: FleetScope, id: string, options: { forUpdate?: boolean } = {}): Promise<DriverRow | null> {
    if (!UUID.test(id)) return null;
    const lock = options.forUpdate ? sql` FOR UPDATE` : sql``;
    const found = await this.rows<DriverDb>(tx, sql`${DRIVER_SELECT} WHERE ${scopeD(scope)} AND d.id = ${id}::uuid LIMIT 1${lock}`);
    return found[0] ? driverOf(found[0]) : null;
  }

  async driversByIds(tx: DatabaseTransaction, scope: FleetScope, ids: readonly string[]): Promise<DriverRow[]> {
    const valid = ids.filter((id) => UUID.test(id));
    if (valid.length === 0) return [];
    return (await this.rows<DriverDb>(tx, sql`${DRIVER_SELECT} WHERE ${scopeD(scope)} AND d.id IN (${idList(valid)})`)).map(driverOf);
  }

  async insertDriver(tx: DatabaseTransaction, scope: FleetScope, row: DriverRow, actorId: string): Promise<FleetInsertResult> {
    try {
      const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.transport_drivers (id, tenant_id, company_id, name, cpf, active, row_version,
          create_idempotency_key_hash, create_request_hash, created_by, updated_by)
        VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.name}, ${row.cpf}, ${row.active}, ${row.rowVersion}, ${row.createKeyHash},
          ${row.createRequestHash}, ${actorId}, ${actorId})
        ON CONFLICT ON CONSTRAINT transport_drivers_idempotency_key DO NOTHING RETURNING id::text AS id`);
      return inserted.length > 0 ? 'inserted' : 'key_conflict';
    } catch (error) {
      if (uniqueViolation(error, 'transport_drivers_cpf_key')) return 'duplicate';
      throw error;
    }
  }

  async updateDriver(tx: DatabaseTransaction, scope: FleetScope, row: DriverRow, expectedRowVersion: number, actorId: string): Promise<DriverRow | null> {
    const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.transport_drivers AS d SET name = ${row.name}, active = ${row.active},
        row_version = ${row.rowVersion}, last_update_key_hash = ${row.lastUpdateKeyHash}, last_update_request_hash = ${row.lastUpdateRequestHash}, updated_by = ${actorId}
      WHERE ${scopeD(scope)} AND d.id = ${row.id}::uuid AND d.row_version = ${expectedRowVersion} RETURNING d.id::text AS id`);
    if (updated.length === 0) return null;
    return this.findDriver(tx, scope, row.id);
  }

  async listDrivers(tx: DatabaseTransaction, scope: FleetScope, query: FleetListQuery): Promise<{ rows: DriverRow[]; total: number }> {
    const filters: SQL[] = [scopeD(scope)];
    if (query.active !== undefined) filters.push(sql`d.active = ${query.active}`);
    const where = sql.join(filters, sql` AND `);
    const rows = await this.rows<DriverDb>(tx, sql`${DRIVER_SELECT} WHERE ${where} ORDER BY d.name, d.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.transport_drivers AS d WHERE ${where}`);
    return { rows: rows.map(driverOf), total: Number(total[0]?.total ?? 0) };
  }

  async establishmentExists(tx: DatabaseTransaction, scope: FleetScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.company_establishments AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${id}::uuid AND e.active) AS found`);
    return rows[0]?.found === true;
  }

  async partyHasDocument(tx: DatabaseTransaction, scope: FleetScope, id: string, reaches?: PartyReach): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const party = (await this.rows<{ id: string; roles: PartyRole[]; owner_id: string }>(tx, sql`SELECT p.id::text AS id, p.roles, p.owner_id FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${id}::uuid AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         AND p.document_kind IN ('cpf', 'cnpj') AND p.document_value IS NOT NULL`))[0];
    return party !== undefined && reaches?.({ id: party.id, roles: party.roles, ownerId: party.owner_id }) !== false;
  }
}

export function postgresFleetBackend(database: { withTenantScope<T>(scope: FleetScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }): FleetBackend<DatabaseTransaction> {
  return { fleet: new PostgresFleetRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): mesmo contrato — escopo por empresa, placa/CPF únicos, versão conferida.
 * ---------------------------------------------------------------------------------------------- */

export interface InMemoryFleetSeed {
  /** establishmentId → empresa do estabelecimento ativo. */
  establishments?: Record<string, FleetScope>;
  /** partyId → empresa da pessoa com CPF/CNPJ. */
  partiesWithDocument?: Record<string, FleetScope>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const same = (a: FleetScope, b: FleetScope) => a.tenantId === b.tenantId && a.companyId === b.companyId;

export class InMemoryFleetRepository implements FleetRepository<unknown> {
  readonly vehicles = new Map<string, VehicleRow>();
  readonly drivers = new Map<string, DriverRow>();

  constructor(readonly seed: InMemoryFleetSeed = {}) {}

  async findVehicleByKey(_tx: unknown, scope: FleetScope, keyHash: string): Promise<VehicleRow | null> {
    const found = [...this.vehicles.values()].find((row) => same(row, scope) && row.createKeyHash === keyHash);
    return found ? clone(found) : null;
  }

  async findVehicle(_tx: unknown, scope: FleetScope, id: string): Promise<VehicleRow | null> {
    const row = this.vehicles.get(id);
    return row && same(row, scope) ? clone(row) : null;
  }

  async vehiclesByIds(_tx: unknown, scope: FleetScope, ids: readonly string[]): Promise<VehicleRow[]> {
    return ids.flatMap((id) => {
      const row = this.vehicles.get(id);
      return row && same(row, scope) ? [clone(row)] : [];
    });
  }

  async insertVehicle(_tx: unknown, scope: FleetScope, row: VehicleRow): Promise<FleetInsertResult> {
    const all = [...this.vehicles.values()].filter((item) => same(item, scope));
    if (this.vehicles.has(row.id) || all.some((item) => item.createKeyHash === row.createKeyHash)) return 'key_conflict';
    if (all.some((item) => item.plate === row.plate)) return 'duplicate';
    this.vehicles.set(row.id, clone(row));
    return 'inserted';
  }

  async updateVehicle(_tx: unknown, scope: FleetScope, row: VehicleRow, expectedRowVersion: number): Promise<VehicleRow | null | 'duplicate'> {
    const current = this.vehicles.get(row.id);
    if (!current || !same(current, scope) || current.rowVersion !== expectedRowVersion) return null;
    if ([...this.vehicles.values()].some((item) => same(item, scope) && item.id !== row.id && item.plate === row.plate)) return 'duplicate';
    this.vehicles.set(row.id, clone(row));
    return clone(row);
  }

  async listVehicles(_tx: unknown, scope: FleetScope, query: FleetListQuery): Promise<{ rows: VehicleRow[]; total: number }> {
    const all = [...this.vehicles.values()].filter((row) => same(row, scope)
      && (!query.establishmentId || row.establishmentId === query.establishmentId) && (!query.kind || row.kind === query.kind)
      && (query.active === undefined || row.active === query.active)).sort((a, b) => (a.plate < b.plate ? -1 : 1));
    const offset = query.offset ?? 0;
    return { rows: all.slice(offset, offset + (query.limit ?? 50)).map(clone), total: all.length };
  }

  async findDriverByKey(_tx: unknown, scope: FleetScope, keyHash: string): Promise<DriverRow | null> {
    const found = [...this.drivers.values()].find((row) => same(row, scope) && row.createKeyHash === keyHash);
    return found ? clone(found) : null;
  }

  async findDriver(_tx: unknown, scope: FleetScope, id: string): Promise<DriverRow | null> {
    const row = this.drivers.get(id);
    return row && same(row, scope) ? clone(row) : null;
  }

  async driversByIds(_tx: unknown, scope: FleetScope, ids: readonly string[]): Promise<DriverRow[]> {
    return ids.flatMap((id) => {
      const row = this.drivers.get(id);
      return row && same(row, scope) ? [clone(row)] : [];
    });
  }

  async insertDriver(_tx: unknown, scope: FleetScope, row: DriverRow): Promise<FleetInsertResult> {
    const all = [...this.drivers.values()].filter((item) => same(item, scope));
    if (this.drivers.has(row.id) || all.some((item) => item.createKeyHash === row.createKeyHash)) return 'key_conflict';
    if (all.some((item) => item.cpf === row.cpf)) return 'duplicate';
    this.drivers.set(row.id, clone(row));
    return 'inserted';
  }

  async updateDriver(_tx: unknown, scope: FleetScope, row: DriverRow, expectedRowVersion: number): Promise<DriverRow | null> {
    const current = this.drivers.get(row.id);
    if (!current || !same(current, scope) || current.rowVersion !== expectedRowVersion) return null;
    this.drivers.set(row.id, clone(row));
    return clone(row);
  }

  async listDrivers(_tx: unknown, scope: FleetScope, query: FleetListQuery): Promise<{ rows: DriverRow[]; total: number }> {
    const all = [...this.drivers.values()].filter((row) => same(row, scope) && (query.active === undefined || row.active === query.active))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const offset = query.offset ?? 0;
    return { rows: all.slice(offset, offset + (query.limit ?? 50)).map(clone), total: all.length };
  }

  async establishmentExists(_tx: unknown, scope: FleetScope, id: string): Promise<boolean> {
    const found = this.seed.establishments?.[id];
    return Boolean(found && same(found, scope));
  }

  async partyHasDocument(_tx: unknown, scope: FleetScope, id: string, reaches?: PartyReach): Promise<boolean> {
    const found = this.seed.partiesWithDocument?.[id];
    return Boolean(found && same(found, scope)) && reaches?.({ id }) !== false;
  }
}

export type InMemoryFleetBackend = FleetBackend<unknown> & { fleet: InMemoryFleetRepository };

export function inMemoryFleetBackend(seed: InMemoryFleetSeed = {}): InMemoryFleetBackend {
  return { fleet: new InMemoryFleetRepository(seed), transaction: async (_scope, work) => work(undefined) };
}
