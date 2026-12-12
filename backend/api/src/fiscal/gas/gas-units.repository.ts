/**
 * F4-M6: gravação da unidade consumidora e das leituras (migração 20261210001401: `fiscal_gas_units` e
 * `fiscal_gas_readings`, esta só-inserção) e a linha digitável da cobrança do ciclo (F3). Roda na transação de quem chama
 * (`withTenantScope`, dz23_app com a RLS da empresa). A edição da unidade confere a versão.
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { postgresBillingCode } from '../telecom/nfcom-profile.repository.js';
import { gasConsumptionDec, normalizeDec } from './nfgas.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { GasCatalogItemType, GasConsumerUnit, GasReading, GasScope, GasUnitInput } from './nfgas.types.js';

export type GasUnitValues = Omit<GasUnitInput, 'expectedRowVersion'>;
export type GasReadingRow = GasReading & { keyHash: string; requestHash: string };
export type GasUpsertOutcome = { outcome: 'inserted' | 'updated'; row: GasConsumerUnit } | { outcome: 'version_conflict' };
export type GasReadingInsert = 'inserted' | 'key_conflict' | 'date_conflict';
export interface GasListQuery { limit?: number | undefined; offset?: number | undefined }

export interface GasRepository<Tx = unknown> {
  findUnit(tx: Tx, scope: GasScope, id: string): Promise<GasConsumerUnit | null>;
  findUnitByContract(tx: Tx, scope: GasScope, contractId: string): Promise<GasConsumerUnit | null>;
  listUnits(tx: Tx, scope: GasScope, query: GasListQuery): Promise<{ rows: GasConsumerUnit[]; total: number }>;
  upsertUnit(tx: Tx, scope: GasScope, values: GasUnitValues, expectedRowVersion: number | null, actorId: string): Promise<GasUpsertOutcome>;
  /** Leituras da unidade, da mais antiga para a mais nova. */
  readingsOf(tx: Tx, scope: GasScope, unitId: string): Promise<GasReading[]>;
  findReadingByKey(tx: Tx, scope: GasScope, keyHash: string): Promise<GasReadingRow | null>;
  insertReading(tx: Tx, scope: GasScope, row: GasReadingRow, actorId: string): Promise<GasReadingInsert>;
  /** Tipo do item do catálogo desta empresa (`catalog_items.type`), ou `null` se não existe (ou foi apagado). FIX-O15 (7). */
  productType(tx: Tx, scope: GasScope, id: string): Promise<GasCatalogItemType | null>;
  contractExists(tx: Tx, scope: GasScope, id: string): Promise<boolean>;
  billingCode(tx: Tx, scope: GasScope, salesDocumentId: string): Promise<string | null>;
}

export interface GasBackend<Tx = unknown> {
  readonly repository: GasRepository<Tx>;
  transaction<T>(scope: GasScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const day = (column: string) => sql.raw(`pg_catalog.to_char(${column}, 'YYYY-MM-DD')`);

type UnitDb = { id: string; contract_id: string; product_id: string; unit_code: string; installation_type: string; consumption_class: string; class_description: string | null;
  service_city_ibge: string; cclass: string; equipment_type: string; meter_type: string | null; meter_serial: string; row_version: number; created_at: string; updated_at: string };
type ReadingDb = { id: string; unit_id: string; previous_read_on: string; previous_value: string; read_on: string; current_value: string; correction_factor: string | null;
  next_read_on: string; idempotency_key_hash: string; request_hash: string; created_at: string };

const UNIT_SELECT = sql`SELECT u.id::text AS id, u.contract_id::text AS contract_id, u.product_id::text AS product_id, u.unit_code, u.installation_type,
  u.consumption_class, u.class_description, u.service_city_ibge, u.cclass, u.equipment_type, u.meter_type, u.meter_serial, u.row_version,
  ${iso('u.created_at')} AS created_at, ${iso('u.updated_at')} AS updated_at FROM public.fiscal_gas_units AS u`;
const READING_SELECT = sql`SELECT r.id::text AS id, r.unit_id::text AS unit_id, ${day('r.previous_read_on')} AS previous_read_on, r.previous_value::text AS previous_value,
  ${day('r.read_on')} AS read_on, r.current_value::text AS current_value, r.correction_factor::text AS correction_factor, ${day('r.next_read_on')} AS next_read_on,
  r.idempotency_key_hash, r.request_hash, ${iso('r.created_at')} AS created_at FROM public.fiscal_gas_readings AS r`;

const unitOf = (row: UnitDb): GasConsumerUnit => ({
  id: row.id, contractId: row.contract_id, productId: row.product_id, unitCode: row.unit_code, installationType: row.installation_type as GasConsumerUnit['installationType'],
  consumptionClass: row.consumption_class as GasConsumerUnit['consumptionClass'], classDescription: row.class_description, serviceAddressCityIbge: row.service_city_ibge,
  cClass: row.cclass, meter: { equipmentType: row.equipment_type as GasConsumerUnit['meter']['equipmentType'], meterType: row.meter_type as GasConsumerUnit['meter']['meterType'],
    serial: row.meter_serial }, rowVersion: Number(row.row_version), createdAt: row.created_at, updatedAt: row.updated_at,
});
const readingOf = (row: ReadingDb): GasReadingRow => {
  const previousDec = normalizeDec(row.previous_value);
  const currentDec = normalizeDec(row.current_value);
  return {
    id: row.id, unitId: row.unit_id, previousReadOn: row.previous_read_on, previousDec, readOn: row.read_on, currentDec, consumptionDec: gasConsumptionDec(previousDec, currentDec),
    correctionFactorDec: row.correction_factor === null ? null : normalizeDec(row.correction_factor), nextReadOn: row.next_read_on, createdAt: row.created_at,
    keyHash: row.idempotency_key_hash, requestHash: row.request_hash,
  };
};
const publicReading = ({ keyHash: _key, requestHash: _request, ...reading }: GasReadingRow): GasReading => reading;

const scopeOf = (alias: string, scope: GasScope) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;

function uniqueViolation(error: unknown, constraint: string): boolean {
  const value = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return (value?.code ?? value?.cause?.code) === '23505' && (value?.constraint ?? value?.cause?.constraint) === constraint;
}

export class PostgresGasRepository implements GasRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async findUnit(tx: DatabaseTransaction, scope: GasScope, id: string): Promise<GasConsumerUnit | null> {
    if (!UUID.test(id)) return null;
    const found = await this.rows<UnitDb>(tx, sql`${UNIT_SELECT} WHERE ${scopeOf('u', scope)} AND u.id = ${id}::uuid LIMIT 1`);
    return found[0] ? unitOf(found[0]) : null;
  }

  async findUnitByContract(tx: DatabaseTransaction, scope: GasScope, contractId: string): Promise<GasConsumerUnit | null> {
    if (!UUID.test(contractId)) return null;
    const found = await this.rows<UnitDb>(tx, sql`${UNIT_SELECT} WHERE ${scopeOf('u', scope)} AND u.contract_id = ${contractId}::uuid LIMIT 1`);
    return found[0] ? unitOf(found[0]) : null;
  }

  async listUnits(tx: DatabaseTransaction, scope: GasScope, query: GasListQuery): Promise<{ rows: GasConsumerUnit[]; total: number }> {
    const rows = await this.rows<UnitDb>(tx, sql`${UNIT_SELECT} WHERE ${scopeOf('u', scope)} ORDER BY u.unit_code, u.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.fiscal_gas_units AS u WHERE ${scopeOf('u', scope)}`);
    return { rows: rows.map(unitOf), total: Number(total[0]?.total ?? 0) };
  }

  async upsertUnit(tx: DatabaseTransaction, scope: GasScope, values: GasUnitValues, expectedRowVersion: number | null, actorId: string): Promise<GasUpsertOutcome> {
    try {
      if (expectedRowVersion === null) {
        const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_gas_units (id, tenant_id, company_id, contract_id, product_id, unit_code,
            installation_type, consumption_class, class_description, service_city_ibge, cclass, equipment_type, meter_type, meter_serial, created_by, updated_by)
          VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.contractId}::uuid, ${values.productId}::uuid, ${values.unitCode},
            ${values.installationType}, ${values.consumptionClass}, ${values.classDescription}, ${values.serviceAddressCityIbge}, ${values.cClass},
            ${values.meter.equipmentType}, ${values.meter.meterType}, ${values.meter.serial}, ${actorId}, ${actorId})
          ON CONFLICT ON CONSTRAINT fiscal_gas_units_contract_key DO NOTHING RETURNING id::text AS id`);
        if (inserted.length === 0) return { outcome: 'version_conflict' };
        return { outcome: 'inserted', row: (await this.findUnitByContract(tx, scope, values.contractId))! };
      }
      const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_gas_units AS u SET product_id = ${values.productId}::uuid, unit_code = ${values.unitCode},
          installation_type = ${values.installationType}, consumption_class = ${values.consumptionClass}, class_description = ${values.classDescription},
          service_city_ibge = ${values.serviceAddressCityIbge}, cclass = ${values.cClass}, equipment_type = ${values.meter.equipmentType}, meter_type = ${values.meter.meterType},
          meter_serial = ${values.meter.serial}, row_version = u.row_version + 1, updated_by = ${actorId}
        WHERE ${scopeOf('u', scope)} AND u.contract_id = ${values.contractId}::uuid AND u.row_version = ${expectedRowVersion} RETURNING u.id::text AS id`);
      if (updated.length === 0) return { outcome: 'version_conflict' };
      return { outcome: 'updated', row: (await this.findUnitByContract(tx, scope, values.contractId))! };
    } catch (error) {
      if (uniqueViolation(error, 'fiscal_gas_units_code_key')) return { outcome: 'version_conflict' };
      throw error;
    }
  }

  async readingsOf(tx: DatabaseTransaction, scope: GasScope, unitId: string): Promise<GasReading[]> {
    if (!UUID.test(unitId)) return [];
    return (await this.rows<ReadingDb>(tx, sql`${READING_SELECT} WHERE ${scopeOf('r', scope)} AND r.unit_id = ${unitId}::uuid ORDER BY r.read_on, r.id`))
      .map((row) => publicReading(readingOf(row)));
  }

  async findReadingByKey(tx: DatabaseTransaction, scope: GasScope, keyHash: string): Promise<GasReadingRow | null> {
    const found = await this.rows<ReadingDb>(tx, sql`${READING_SELECT} WHERE ${scopeOf('r', scope)} AND r.idempotency_key_hash = ${keyHash} LIMIT 1`);
    return found[0] ? readingOf(found[0]) : null;
  }

  async insertReading(tx: DatabaseTransaction, scope: GasScope, row: GasReadingRow, actorId: string): Promise<GasReadingInsert> {
    try {
      const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_gas_readings (id, tenant_id, company_id, unit_id, previous_read_on, previous_value,
          read_on, current_value, correction_factor, next_read_on, idempotency_key_hash, request_hash, created_by)
        VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.unitId}::uuid, ${row.previousReadOn}::date, ${row.previousDec}::numeric,
          ${row.readOn}::date, ${row.currentDec}::numeric, ${row.correctionFactorDec}::numeric, ${row.nextReadOn}::date, ${row.keyHash}, ${row.requestHash}, ${actorId})
        ON CONFLICT ON CONSTRAINT fiscal_gas_readings_idempotency_key DO NOTHING RETURNING id::text AS id`);
      return inserted.length > 0 ? 'inserted' : 'key_conflict';
    } catch (error) {
      if (uniqueViolation(error, 'fiscal_gas_readings_unit_date_key')) return 'date_conflict';
      throw error;
    }
  }

  async productType(tx: DatabaseTransaction, scope: GasScope, id: string): Promise<GasCatalogItemType | null> {
    if (!UUID.test(id)) return null;
    const rows = await this.rows<{ type: GasCatalogItemType }>(tx, sql`SELECT c.type FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${id}::uuid AND c.deleted_at IS NULL LIMIT 1`);
    return rows[0]?.type ?? null;
  }

  async contractExists(tx: DatabaseTransaction, scope: GasScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.sales_contracts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${id}::uuid) AS found`);
    return rows[0]?.found === true;
  }

  async billingCode(tx: DatabaseTransaction, scope: GasScope, salesDocumentId: string): Promise<string | null> {
    return postgresBillingCode((query) => this.rows(tx, query), scope, salesDocumentId);
  }
}

export function postgresGasBackend(database: { withTenantScope<T>(scope: GasScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }): GasBackend<DatabaseTransaction> {
  return { repository: new PostgresGasRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): mesmo contrato — escopo por empresa, uma unidade por contrato, leitura só-inserção.
 * ---------------------------------------------------------------------------------------------- */

const same = (a: GasScope, b: GasScope) => a.tenantId === b.tenantId && a.companyId === b.companyId;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const STAMP = '2026-12-10T12:00:00.000Z';

export interface InMemoryGasSeed {
  /** Itens do catálogo por id; sem `type`, o item é `produto` (como o gás da NFGas). */
  products?: Record<string, GasScope & { type?: GasCatalogItemType }>;
  contracts?: Record<string, GasScope>;
}

export class InMemoryGasRepository implements GasRepository<unknown> {
  readonly units: Array<GasConsumerUnit & GasScope> = [];
  readonly readings: Array<GasReadingRow & GasScope> = [];
  readonly billingCodes: Array<GasScope & { salesDocumentId: string; code: string }> = [];

  constructor(readonly seed: InMemoryGasSeed = {}) {}

  seedUnit(scope: GasScope, values: GasUnitValues): GasConsumerUnit {
    const row = { ...scope, ...clone(values), contractId: values.contractId.toLowerCase(), id: randomUUID(), rowVersion: 1, createdAt: STAMP, updatedAt: STAMP };
    this.units.push(row);
    return strip(row);
  }

  seedReading(scope: GasScope, values: Omit<GasReading, 'id' | 'createdAt' | 'consumptionDec'>): GasReading {
    const previousDec = normalizeDec(values.previousDec);
    const currentDec = normalizeDec(values.currentDec);
    const row: GasReadingRow & GasScope = { ...scope, ...values, previousDec, currentDec, consumptionDec: gasConsumptionDec(previousDec, currentDec),
      correctionFactorDec: values.correctionFactorDec === null ? null : normalizeDec(values.correctionFactorDec), id: randomUUID(), createdAt: STAMP,
      keyHash: randomUUID().replace(/-/gu, '').padEnd(64, '0'), requestHash: '0'.repeat(64) };
    this.readings.push(row);
    return publicReading(strip(row));
  }

  seedBillingCode(scope: GasScope, salesDocumentId: string, code: string): void {
    this.billingCodes.push({ ...scope, salesDocumentId: salesDocumentId.toLowerCase(), code });
  }

  async findUnit(_tx: unknown, scope: GasScope, id: string): Promise<GasConsumerUnit | null> {
    const found = this.units.find((row) => same(row, scope) && row.id === id.toLowerCase());
    return found ? strip(found) : null;
  }

  async findUnitByContract(_tx: unknown, scope: GasScope, contractId: string): Promise<GasConsumerUnit | null> {
    const found = this.units.find((row) => same(row, scope) && row.contractId === contractId.toLowerCase());
    return found ? strip(found) : null;
  }

  async listUnits(_tx: unknown, scope: GasScope, query: GasListQuery): Promise<{ rows: GasConsumerUnit[]; total: number }> {
    const all = this.units.filter((row) => same(row, scope));
    return { rows: all.slice(query.offset ?? 0, (query.offset ?? 0) + (query.limit ?? 50)).map(strip), total: all.length };
  }

  async upsertUnit(_tx: unknown, scope: GasScope, values: GasUnitValues, expectedRowVersion: number | null): Promise<GasUpsertOutcome> {
    const current = this.units.find((row) => same(row, scope) && row.contractId === values.contractId.toLowerCase());
    const codeTaken = this.units.some((row) => same(row, scope) && row.unitCode === values.unitCode && row !== current);
    if (codeTaken) return { outcome: 'version_conflict' };
    if (expectedRowVersion === null) return current ? { outcome: 'version_conflict' } : { outcome: 'inserted', row: this.seedUnit(scope, values) };
    if (!current || current.rowVersion !== expectedRowVersion) return { outcome: 'version_conflict' };
    Object.assign(current, clone(values), { contractId: current.contractId, rowVersion: current.rowVersion + 1 });
    return { outcome: 'updated', row: strip(current) };
  }

  async readingsOf(_tx: unknown, scope: GasScope, unitId: string): Promise<GasReading[]> {
    return this.readings.filter((row) => same(row, scope) && row.unitId === unitId.toLowerCase())
      .sort((a, b) => (a.readOn < b.readOn ? -1 : a.readOn > b.readOn ? 1 : 0)).map((row) => publicReading(strip(row)));
  }

  async findReadingByKey(_tx: unknown, scope: GasScope, keyHash: string): Promise<GasReadingRow | null> {
    const found = this.readings.find((row) => same(row, scope) && row.keyHash === keyHash);
    return found ? strip(found) : null;
  }

  async insertReading(_tx: unknown, scope: GasScope, row: GasReadingRow): Promise<GasReadingInsert> {
    if (this.readings.some((entry) => same(entry, scope) && entry.keyHash === row.keyHash)) return 'key_conflict';
    if (this.readings.some((entry) => same(entry, scope) && entry.unitId === row.unitId && entry.readOn === row.readOn)) return 'date_conflict';
    this.readings.push({ ...scope, ...clone(row) });
    return 'inserted';
  }

  async productType(_tx: unknown, scope: GasScope, id: string): Promise<GasCatalogItemType | null> {
    if (!this.seed.products) return 'produto';
    const owner = this.seed.products[id.toLowerCase()];
    return owner !== undefined && same(owner, scope) ? owner.type ?? 'produto' : null;
  }

  async contractExists(_tx: unknown, scope: GasScope, id: string): Promise<boolean> {
    if (!this.seed.contracts) return true;
    const owner = this.seed.contracts[id.toLowerCase()];
    return owner !== undefined && same(owner, scope);
  }

  async billingCode(_tx: unknown, scope: GasScope, salesDocumentId: string): Promise<string | null> {
    return this.billingCodes.find((row) => same(row, scope) && row.salesDocumentId === salesDocumentId.toLowerCase())?.code ?? null;
  }
}

function strip<T extends GasScope>(row: T): Omit<T, keyof GasScope> {
  const { tenantId: _tenant, companyId: _company, ...rest } = clone(row);
  return rest;
}
