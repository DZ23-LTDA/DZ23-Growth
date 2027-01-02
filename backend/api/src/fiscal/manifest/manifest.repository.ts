/**
 * F4-M3: gravação dos manifestos (migração 20261210000720). Roda na transação de quem chama, aberta por
 * `withTenantScope` (dz23_app com a RLS da empresa).
 *
 * - `public.fiscal_manifests` guarda o manifesto na versão atual (`row_version`); as listas (descarregamentos com as
 *   chaves, reboques, condutores e contratantes) ficam em tabelas só-inserção com a VERSÃO do manifesto: editar grava um
 *   conjunto novo e a leitura pega o da versão atual — o histórico fica e nada é apagado.
 * - O condutor incluído pelo evento 110114 entra em `fiscal_manifest_drivers` com `source = 'evento'` e o id do MDF-e
 *   (o manifesto está travado pelo MDF-e vivo: a versão não muda).
 * - Pedidos de inclusão de DF-e (110115) em `fiscal_manifest_dfe_inclusions` (um por marca do evento; a NF-e conta só com o
 *   evento registrado com protocolo).
 * - Alertas de manifesto aberto em `fiscal_manifest_open_alerts` (um por MDF-e por dia — índice único).
 * - Pessoas, emitente e "RNTRC configurado" vêm das mesmas leituras da prestação de transporte (M1), sem duplicar SQL.
 */
import { sql } from 'drizzle-orm';

import { PostgresFleetRepository } from '../fleet/fleet.repository.js';
import { PostgresTransportServiceRepository } from '../transport/transport-service.repository.js';
import { ManifestError } from './manifest.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FleetRepository } from '../fleet/fleet.repository.js';
import type { CarrierRntrcFlags } from '../transport/carrier-settings.js';
import type { TransportEmitterSnapshot, TransportPartySnapshot } from '../transport/transport-service.repository.js';
import type { ManifestInsurance, ManifestListQuery, ManifestRow, ManifestScope, ManifestUnloading } from './manifest.types.js';
import type { PartyReach } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';

export type ManifestPartySnapshot = TransportPartySnapshot;
export type ManifestEmitterSnapshot = TransportEmitterSnapshot;

/** Alerta "manifesto aberto há N dias" (fonte do sino, I7). */
export interface OpenManifestAlert {
  manifestId: string;
  documentId: string;
  /** Dia do alerta (AAAA-MM-DD, fuso de Brasília). */
  alertDate: string;
  openDays: number;
  authorizedAt: string;
  accessKey: string | null;
}

/** Pedido de inclusão de DF-e (evento 110115) de um MDF-e com carregamento posterior. */
export interface ManifestDfeInclusion {
  manifestId: string;
  manifestVersion: number;
  documentId: string;
  /** Marca de idempotência do evento (32 hex): liga o pedido ao evento da linha do tempo. */
  marker: string;
  loadingCityIbge: string;
  unloadingCityIbge: string;
  keys: string[];
}

export interface ManifestRepository<Tx = unknown> {
  findByIdempotencyKey(tx: Tx, scope: ManifestScope, keyHash: string): Promise<ManifestRow | null>;
  findById(tx: Tx, scope: ManifestScope, id: string, owner?: string, options?: { forUpdate?: boolean }): Promise<ManifestRow | null>;
  /** `false` = conflito da chave de idempotência (quem chama relê). */
  insert(tx: Tx, scope: ManifestScope, row: ManifestRow, actorId: string): Promise<boolean>;
  /** `null` = a versão mudou desde a leitura. */
  update(tx: Tx, scope: ManifestScope, row: ManifestRow, expectedRowVersion: number, actorId: string): Promise<ManifestRow | null>;
  list(tx: Tx, scope: ManifestScope, query: ManifestListQuery, owner?: string): Promise<{ rows: ManifestRow[]; total: number }>;
  /** Há MDF-e vivo (enviando, processando, autorizado, incerto, em contingência...) deste manifesto? */
  hasLiveFiscalDocument(tx: Tx, scope: ManifestScope, id: string): Promise<boolean>;
  /** F4-FIX-DS-C (C-10): dos manifestos pedidos, os que têm MDF-e vivo — uma consulta para a página inteira. */
  liveFiscalDocumentOrigins(tx: Tx, scope: ManifestScope, ids: readonly string[]): Promise<Set<string>>;
  /**
   * F4-FIX-DS-C (C-07): MDF-e autorizados com evento da M3 (encerramento, inclusão de condutor ou de DF-e) ainda sem
   * resultado (`processando`/`situacao_incerta` sem `registrado`/`rejeitado` da mesma marca) — só eles, até `limit`.
   */
  mdfesWithPendingEvents(tx: Tx, scope: ManifestScope, limit: number): Promise<string[]>;
  /**
   * F4-FIX-DS-C (C-07): MDF-e autorizados de manifesto que ainda não estão encerrados (sem 110112 registrado com protocolo
   * nem estado `encerrado` do emissor) — todos, numa consulta, sem o teto da listagem paginada.
   */
  openMdfes(tx: Tx, scope: ManifestScope): Promise<string[]>;
  establishmentExists(tx: Tx, scope: ManifestScope, id: string): Promise<boolean>;
  /** Ids de pessoa que NÃO existem nesta empresa (apagadas, anonimizadas ou sem CPF/CNPJ). */
  missingParties(tx: Tx, scope: ManifestScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]>;
  partySnapshots(tx: Tx, scope: ManifestScope, ids: readonly string[]): Promise<ManifestPartySnapshot[]>;
  emitter(tx: Tx, scope: ManifestScope, establishmentId: string): Promise<ManifestEmitterSnapshot | null>;
  carrierSettings(tx: Tx, scope: ManifestScope, establishmentId: string): Promise<CarrierRntrcFlags>;
  /** Condutor incluído pelo evento 110114 (registrado com protocolo). */
  addEventDriver(tx: Tx, scope: ManifestScope, input: { manifestId: string; manifestVersion: number; documentId: string; driverId: string; actorId: string }): Promise<void>;
  eventDrivers(tx: Tx, scope: ManifestScope, manifestId: string, documentId: string): Promise<string[]>;
  /** `false` = a marca já tinha pedido gravado (o mesmo pedido de novo). */
  insertDfeInclusion(tx: Tx, scope: ManifestScope, inclusion: ManifestDfeInclusion, actorId: string): Promise<boolean>;
  dfeInclusions(tx: Tx, scope: ManifestScope, documentId: string): Promise<ManifestDfeInclusion[]>;
  /** `false` = já havia alerta deste MDF-e neste dia. */
  insertOpenAlert(tx: Tx, scope: ManifestScope, alert: OpenManifestAlert): Promise<boolean>;
  /** `owner` ("só os seus", F4-FIX-DS-D A7): só os alertas de manifesto desse dono. */
  listOpenAlerts(tx: Tx, scope: ManifestScope, query?: { from?: string; documentId?: string }, owner?: string): Promise<OpenManifestAlert[]>;
}

/** Nome do município pelo código IBGE (tabela oficial `ibge_municipio` da B1); `null` = desconhecido. */
export interface ManifestMunicipalityNames {
  /** FIX-O18: com `tx` (o leitor de origem, na transação da emissão), lê na MESMA transação (nenhuma conexão a mais do pool). */
  nameOf(scope: ManifestScope, cityIbge: string, factDate: string, tx?: unknown): Promise<string | null>;
}

export interface ManifestBackend<Tx = unknown> {
  readonly repository: ManifestRepository<Tx>;
  readonly fleet: FleetRepository<Tx>;
  readonly municipalities: ManifestMunicipalityNames;
  transaction<T>(scope: ManifestScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; emitter_type: string; carrier_type: string | null; later_loading: boolean; start_uf: string;
  end_uf: string; route_ufs: string[]; loading_cities: string[]; vehicle_id: string; cargo_value_cents: string; cargo_quantity: string; cargo_unit: string;
  cargo_product: string | null; cargo_type: string | null; cargo_ncm: string | null; insurance: ManifestInsurance[]; fact_date: string; status: string;
  owner_id: string; row_version: number; create_idempotency_key_hash: string; create_request_hash: string; last_update_key_hash: string | null;
  last_update_request_hash: string | null; created_at: string; updated_at: string;
};

const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SELECT = sql`SELECT m.id::text AS id, m.tenant_id, m.company_id, m.establishment_id::text AS establishment_id, m.emitter_type, m.carrier_type, m.later_loading, m.start_uf,
  m.end_uf, m.route_ufs, m.loading_cities, m.vehicle_id::text AS vehicle_id, m.cargo_value_cents::text AS cargo_value_cents,
  m.cargo_quantity::text AS cargo_quantity, m.cargo_unit, m.cargo_product, m.cargo_type, m.cargo_ncm, m.insurance, m.fact_date::text AS fact_date, m.status,
  m.owner_id, m.row_version, m.create_idempotency_key_hash, m.create_request_hash, m.last_update_key_hash, m.last_update_request_hash,
  ${iso('m.created_at')} AS created_at, ${iso('m.updated_at')} AS updated_at FROM public.fiscal_manifests AS m`;

const scopeWhere = (scope: ManifestScope) => sql`m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}`;
const ownerWhere = (owner?: string) => (owner === undefined ? sql`` : sql` AND m.owner_id = ${owner}`);
const LIVE_SQL = sql.raw(`ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia']`);
const textArray = (values: readonly string[]) => sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
const emptyOr = (values: readonly string[]) => (values.length === 0 ? sql`ARRAY[]::text[]` : textArray(values));

function pgHint(error: unknown): string | undefined {
  const value = error as { hint?: string; cause?: { hint?: string } };
  return value?.hint ?? value?.cause?.hint;
}

/** Erro do banco com tradução estável (MDF-e vivo no gatilho). */
export function translateManifestError(error: unknown): unknown {
  if (pgHint(error) === 'DZ23_FISCAL_ORIGIN_LOCKED') return new ManifestError('FISCAL_ORIGIN_LOCKED');
  return error;
}

export class PostgresManifestRepository implements ManifestRepository<DatabaseTransaction> {
  private readonly shared = new PostgresTransportServiceRepository();

  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  private async hydrate(tx: DatabaseTransaction, rows: DbRow[]): Promise<ManifestRow[]> {
    if (rows.length === 0) return [];
    const pairs = sql.join(rows.map((row) => sql`(${row.id}::uuid, ${row.row_version}::integer)`), sql`, `);
    const unloadings = await this.rows<{ mid: string; city_ibge: string; cte_keys: string[]; nfe_keys: string[] }>(tx, sql`
      SELECT u.manifest_id::text AS mid, u.city_ibge, u.cte_keys, u.nfe_keys FROM public.fiscal_manifest_unloadings AS u
       WHERE (u.manifest_id, u.manifest_version) IN (${pairs}) ORDER BY u.manifest_id, u.position`);
    const trailers = await this.rows<{ mid: string; vehicle_id: string }>(tx, sql`
      SELECT t.manifest_id::text AS mid, t.vehicle_id::text AS vehicle_id FROM public.fiscal_manifest_trailers AS t
       WHERE (t.manifest_id, t.manifest_version) IN (${pairs}) ORDER BY t.manifest_id, t.position`);
    const drivers = await this.rows<{ mid: string; driver_id: string }>(tx, sql`
      SELECT d.manifest_id::text AS mid, d.driver_id::text AS driver_id FROM public.fiscal_manifest_drivers AS d
       WHERE (d.manifest_id, d.manifest_version) IN (${pairs}) AND d.source = 'manifesto' ORDER BY d.manifest_id, d.position`);
    const contractors = await this.rows<{ mid: string; party_id: string }>(tx, sql`
      SELECT c.manifest_id::text AS mid, c.party_id::text AS party_id FROM public.fiscal_manifest_contractors AS c
       WHERE (c.manifest_id, c.manifest_version) IN (${pairs}) ORDER BY c.manifest_id, c.position`);
    return rows.map((row) => ({
      id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id,
      emitterType: row.emitter_type as ManifestRow['emitterType'], carrierType: row.carrier_type as ManifestRow['carrierType'], laterLoading: row.later_loading === true,
      startUf: row.start_uf,
      endUf: row.end_uf, route: row.route_ufs ?? [], loadingCities: row.loading_cities ?? [],
      unloading: unloadings.filter((item) => item.mid === row.id).map((item): ManifestUnloading => ({ cityIbge: item.city_ibge, cteKeys: item.cte_keys ?? [], nfeKeys: item.nfe_keys ?? [] })),
      vehicleId: row.vehicle_id, trailerIds: trailers.filter((item) => item.mid === row.id).map((item) => item.vehicle_id),
      driverIds: drivers.filter((item) => item.mid === row.id).map((item) => item.driver_id),
      contractorPartyIds: contractors.filter((item) => item.mid === row.id).map((item) => item.party_id),
      cargo: {
        valueCents: Number(row.cargo_value_cents), quantityDec: row.cargo_quantity, unit: row.cargo_unit as ManifestRow['cargo']['unit'],
        predominantProduct: row.cargo_product, cargoType: row.cargo_type as ManifestRow['cargo']['cargoType'], ncm: row.cargo_ncm,
      },
      insurance: row.insurance ?? [], factDate: row.fact_date, status: row.status as ManifestRow['status'], ownerId: row.owner_id, rowVersion: row.row_version,
      createIdempotencyKeyHash: row.create_idempotency_key_hash, createRequestHash: row.create_request_hash, lastUpdateKeyHash: row.last_update_key_hash,
      lastUpdateRequestHash: row.last_update_request_hash, createdAt: row.created_at, updatedAt: row.updated_at,
    }));
  }

  private async one(tx: DatabaseTransaction, query: SQL): Promise<ManifestRow | null> {
    return (await this.hydrate(tx, await this.rows<DbRow>(tx, query)))[0] ?? null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: ManifestScope, keyHash: string): Promise<ManifestRow | null> {
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND m.create_idempotency_key_hash = ${keyHash} LIMIT 1`);
  }

  async findById(tx: DatabaseTransaction, scope: ManifestScope, id: string, owner?: string, options: { forUpdate?: boolean } = {}): Promise<ManifestRow | null> {
    if (!UUID.test(id)) return null;
    const lock = options.forUpdate ? sql` FOR UPDATE` : sql``;
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND m.id = ${id}::uuid${ownerWhere(owner)} LIMIT 1${lock}`);
  }

  private async insertChildren(tx: DatabaseTransaction, scope: ManifestScope, row: ManifestRow, actorId: string): Promise<void> {
    const executor = tx as unknown as Executor;
    const base = (index: number) => sql`${scope.tenantId}, ${scope.companyId}, ${row.id}::uuid, ${row.rowVersion}, ${index + 1}`;
    if (row.unloading.length > 0) {
      await executor.execute(sql`INSERT INTO public.fiscal_manifest_unloadings
        (tenant_id, company_id, manifest_id, manifest_version, position, city_ibge, cte_keys, nfe_keys, created_by) VALUES ${sql.join(row.unloading.map((item, index) =>
          sql`(${base(index)}, ${item.cityIbge}, ${emptyOr(item.cteKeys)}, ${emptyOr(item.nfeKeys)}, ${actorId})`), sql`, `)}`);
    }
    if (row.trailerIds.length > 0) {
      await executor.execute(sql`INSERT INTO public.fiscal_manifest_trailers (tenant_id, company_id, manifest_id, manifest_version, position, vehicle_id, created_by)
        VALUES ${sql.join(row.trailerIds.map((id, index) => sql`(${base(index)}, ${id}::uuid, ${actorId})`), sql`, `)}`);
    }
    if (row.driverIds.length > 0) {
      await executor.execute(sql`INSERT INTO public.fiscal_manifest_drivers (tenant_id, company_id, manifest_id, manifest_version, position, driver_id, source, created_by)
        VALUES ${sql.join(row.driverIds.map((id, index) => sql`(${base(index)}, ${id}::uuid, 'manifesto', ${actorId})`), sql`, `)}`);
    }
    if (row.contractorPartyIds.length > 0) {
      await executor.execute(sql`INSERT INTO public.fiscal_manifest_contractors (tenant_id, company_id, manifest_id, manifest_version, position, party_id, created_by)
        VALUES ${sql.join(row.contractorPartyIds.map((id, index) => sql`(${base(index)}, ${id}::uuid, ${actorId})`), sql`, `)}`);
    }
  }

  async insert(tx: DatabaseTransaction, scope: ManifestScope, row: ManifestRow, actorId: string): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_manifests
      (id, tenant_id, company_id, establishment_id, emitter_type, carrier_type, later_loading, start_uf, end_uf, route_ufs, loading_cities, vehicle_id, cargo_value_cents,
       cargo_quantity, cargo_unit, cargo_product, cargo_type, cargo_ncm, insurance, fact_date, status, owner_id, row_version, create_idempotency_key_hash,
       create_request_hash, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.emitterType}, ${row.carrierType}, ${row.laterLoading}, ${row.startUf},
       ${row.endUf}, ${emptyOr(row.route)}, ${emptyOr(row.loadingCities)}, ${row.vehicleId}::uuid, ${row.cargo.valueCents}, ${row.cargo.quantityDec}::numeric,
       ${row.cargo.unit}, ${row.cargo.predominantProduct}, ${row.cargo.cargoType}, ${row.cargo.ncm}, ${JSON.stringify(row.insurance)}::jsonb, ${row.factDate}::date,
       ${row.status}, ${row.ownerId}, ${row.rowVersion}, ${row.createIdempotencyKeyHash}, ${row.createRequestHash}, ${actorId}, ${actorId})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    if (inserted.length === 0) return false;
    await this.insertChildren(tx, scope, row, actorId);
    return true;
  }

  async update(tx: DatabaseTransaction, scope: ManifestScope, row: ManifestRow, expectedRowVersion: number, actorId: string): Promise<ManifestRow | null> {
    try {
      const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_manifests AS m SET
          emitter_type = ${row.emitterType}, carrier_type = ${row.carrierType}, later_loading = ${row.laterLoading}, start_uf = ${row.startUf}, end_uf = ${row.endUf}, route_ufs = ${emptyOr(row.route)},
          loading_cities = ${emptyOr(row.loadingCities)}, vehicle_id = ${row.vehicleId}::uuid, cargo_value_cents = ${row.cargo.valueCents},
          cargo_quantity = ${row.cargo.quantityDec}::numeric, cargo_unit = ${row.cargo.unit}, cargo_product = ${row.cargo.predominantProduct},
          cargo_type = ${row.cargo.cargoType}, cargo_ncm = ${row.cargo.ncm}, insurance = ${JSON.stringify(row.insurance)}::jsonb, fact_date = ${row.factDate}::date,
          status = ${row.status}, row_version = ${row.rowVersion}, last_update_key_hash = ${row.lastUpdateKeyHash},
          last_update_request_hash = ${row.lastUpdateRequestHash}, updated_by = ${actorId}
        WHERE ${scopeWhere(scope)} AND m.id = ${row.id}::uuid AND m.row_version = ${expectedRowVersion} RETURNING m.id::text AS id`);
      if (updated.length === 0) return null;
      await this.insertChildren(tx, scope, row, actorId);
    } catch (error) {
      throw translateManifestError(error);
    }
    return this.findById(tx, scope, row.id);
  }

  async list(tx: DatabaseTransaction, scope: ManifestScope, query: ManifestListQuery, owner?: string): Promise<{ rows: ManifestRow[]; total: number }> {
    const filters: SQL[] = [scopeWhere(scope)];
    if (owner !== undefined) filters.push(sql`m.owner_id = ${owner}`);
    if (query.establishmentId) filters.push(sql`m.establishment_id = ${query.establishmentId}::uuid`);
    if (query.from) filters.push(sql`m.fact_date >= ${query.from}::date`);
    if (query.to) filters.push(sql`m.fact_date <= ${query.to}::date`);
    const where = sql.join(filters, sql` AND `);
    const rows = await this.rows<DbRow>(tx, sql`${SELECT} WHERE ${where} ORDER BY m.fact_date DESC, m.created_at DESC, m.id
      LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.fiscal_manifests AS m WHERE ${where}`);
    return { rows: await this.hydrate(tx, rows), total: Number(total[0]?.total ?? 0) };
  }

  async hasLiveFiscalDocument(tx: DatabaseTransaction, scope: ManifestScope, id: string): Promise<boolean> {
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.fiscal_documents AS d
       WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
         AND d.origin_kind = 'manifesto' AND d.origin_id = ${id} AND d.canonical_status = ANY (${LIVE_SQL})) AS found`);
    return rows[0]?.found === true;
  }

  async liveFiscalDocumentOrigins(tx: DatabaseTransaction, scope: ManifestScope, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.rows<{ origin_id: string }>(tx, sql`SELECT DISTINCT d.origin_id FROM public.fiscal_documents AS d
       WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
         AND d.origin_kind = 'manifesto' AND d.origin_id = ANY (${textArray(ids)}) AND d.canonical_status = ANY (${LIVE_SQL})`);
    return new Set(rows.map((row) => row.origin_id));
  }

  async mdfesWithPendingEvents(tx: DatabaseTransaction, scope: ManifestScope, limit: number): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(tx, sql`SELECT DISTINCT d.id::text AS id FROM public.fiscal_documents AS d
       JOIN public.fiscal_document_events AS e ON e.tenant_id = d.tenant_id AND e.company_id = d.company_id AND e.document_id = d.id
      WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2 AND d.type = 'mdfe'
        AND d.canonical_status = 'autorizada'
        AND e.kind = ANY (ARRAY['encerramento', 'inclusao_condutor', 'inclusao_dfe']) AND e.result = ANY (ARRAY['processando', 'situacao_incerta'])
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_events AS f
             WHERE f.tenant_id = e.tenant_id AND f.company_id = e.company_id AND f.document_id = e.document_id AND f.kind = e.kind
               AND f.result = ANY (ARRAY['registrado', 'rejeitado'])
               AND substring(f.message from 'idem:([0-9a-f]{32})') = substring(e.message from 'idem:([0-9a-f]{32})'))
      ORDER BY 1 LIMIT ${limit}`);
    return rows.map((row) => row.id);
  }

  async openMdfes(tx: DatabaseTransaction, scope: ManifestScope): Promise<string[]> {
    const rows = await this.rows<{ id: string }>(tx, sql`SELECT d.id::text AS id FROM public.fiscal_documents AS d
      WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2 AND d.type = 'mdfe'
        AND d.canonical_status = 'autorizada' AND d.origin_kind = 'manifesto' AND d.authorized_at IS NOT NULL AND d.provider_status <> 'encerrado'
        AND NOT EXISTS (SELECT 1 FROM public.fiscal_document_events AS e
             WHERE e.tenant_id = d.tenant_id AND e.company_id = d.company_id AND e.document_id = d.id AND e.kind = 'encerramento'
               AND e.result = 'registrado' AND e.protocol ~ '^[0-9]{15}$')
      ORDER BY d.authorized_at, d.id`);
    return rows.map((row) => row.id);
  }

  async establishmentExists(tx: DatabaseTransaction, scope: ManifestScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return this.shared.establishmentExists(tx, scope, id);
  }

  async missingParties(tx: DatabaseTransaction, scope: ManifestScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]> {
    const valid = ids.filter((id) => UUID.test(id));
    const invalid = ids.filter((id) => !UUID.test(id));
    if (valid.length === 0) return invalid;
    const found = await this.rows<{ id: string; roles: PartyRole[]; owner_id: string }>(tx, sql`SELECT p.id::text AS id, p.roles, p.owner_id FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         AND p.document_kind IN ('cpf', 'cnpj') AND p.document_value IS NOT NULL
         AND p.id IN (${sql.join(valid.map((id) => sql`${id}::uuid`), sql`, `)})`);
    const present = new Set(found.filter((row) => reaches?.({ id: row.id, roles: row.roles, ownerId: row.owner_id }) !== false).map((row) => row.id));
    return [...invalid, ...valid.filter((id) => !present.has(id))];
  }

  partySnapshots(tx: DatabaseTransaction, scope: ManifestScope, ids: readonly string[]): Promise<ManifestPartySnapshot[]> {
    return this.shared.partySnapshots(tx, scope, ids.filter((id) => UUID.test(id)));
  }

  emitter(tx: DatabaseTransaction, scope: ManifestScope, establishmentId: string): Promise<ManifestEmitterSnapshot | null> {
    return this.shared.emitter(tx, scope, establishmentId);
  }

  async carrierSettings(tx: DatabaseTransaction, scope: ManifestScope, establishmentId: string): Promise<CarrierRntrcFlags> {
    const settings = await this.shared.carrierSettings(tx, scope, establishmentId);
    return { rntrcConfigured: settings.rntrcConfigured, rntrcRegistered: settings.rntrcRegistered === true };
  }

  async addEventDriver(tx: DatabaseTransaction, scope: ManifestScope, input: { manifestId: string; manifestVersion: number; documentId: string; driverId: string; actorId: string }): Promise<void> {
    await (tx as unknown as Executor).execute(sql`INSERT INTO public.fiscal_manifest_drivers
        (tenant_id, company_id, manifest_id, manifest_version, position, driver_id, source, fiscal_document_id, created_by)
      SELECT ${scope.tenantId}, ${scope.companyId}, ${input.manifestId}::uuid, ${input.manifestVersion},
             COALESCE(pg_catalog.max(d.position), 0) + 1, ${input.driverId}::uuid, 'evento', ${input.documentId}::uuid, ${input.actorId}
        FROM public.fiscal_manifest_drivers AS d
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.manifest_id = ${input.manifestId}::uuid
         AND d.manifest_version = ${input.manifestVersion}`);
  }

  async eventDrivers(tx: DatabaseTransaction, scope: ManifestScope, manifestId: string, documentId: string): Promise<string[]> {
    const rows = await this.rows<{ driver_id: string }>(tx, sql`SELECT d.driver_id::text AS driver_id FROM public.fiscal_manifest_drivers AS d
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.manifest_id = ${manifestId}::uuid AND d.source = 'evento'
         AND d.fiscal_document_id = ${documentId}::uuid ORDER BY d.position`);
    return rows.map((row) => row.driver_id);
  }

  async insertDfeInclusion(tx: DatabaseTransaction, scope: ManifestScope, inclusion: ManifestDfeInclusion, actorId: string): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_manifest_dfe_inclusions
        (tenant_id, company_id, manifest_id, manifest_version, fiscal_document_id, event_marker, loading_city_ibge, unloading_city_ibge, nfe_keys, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${inclusion.manifestId}::uuid, ${inclusion.manifestVersion}, ${inclusion.documentId}::uuid, ${inclusion.marker},
        ${inclusion.loadingCityIbge}, ${inclusion.unloadingCityIbge}, ${textArray(inclusion.keys)}, ${actorId})
      ON CONFLICT ON CONSTRAINT fiscal_manifest_dfe_inclusions_marker_key DO NOTHING RETURNING id::text AS id`);
    return inserted.length > 0;
  }

  async dfeInclusions(tx: DatabaseTransaction, scope: ManifestScope, documentId: string): Promise<ManifestDfeInclusion[]> {
    if (!UUID.test(documentId)) return [];
    const rows = await this.rows<{ manifest_id: string; manifest_version: number; event_marker: string; loading_city_ibge: string; unloading_city_ibge: string;
      nfe_keys: string[] }>(tx, sql`SELECT i.manifest_id::text AS manifest_id, i.manifest_version, i.event_marker, i.loading_city_ibge, i.unloading_city_ibge, i.nfe_keys
        FROM public.fiscal_manifest_dfe_inclusions AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.fiscal_document_id = ${documentId}::uuid ORDER BY i.created_at, i.id`);
    return rows.map((row) => ({
      manifestId: row.manifest_id, manifestVersion: row.manifest_version, documentId, marker: row.event_marker, loadingCityIbge: row.loading_city_ibge,
      unloadingCityIbge: row.unloading_city_ibge, keys: row.nfe_keys,
    }));
  }

  async insertOpenAlert(tx: DatabaseTransaction, scope: ManifestScope, alert: OpenManifestAlert): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_manifest_open_alerts
        (tenant_id, company_id, manifest_id, fiscal_document_id, alert_date, open_days, authorized_at, access_key)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${alert.manifestId}::uuid, ${alert.documentId}::uuid, ${alert.alertDate}::date, ${alert.openDays},
        ${alert.authorizedAt}::timestamptz, ${alert.accessKey})
      ON CONFLICT ON CONSTRAINT fiscal_manifest_open_alerts_day_key DO NOTHING RETURNING id::text AS id`);
    return inserted.length > 0;
  }

  async listOpenAlerts(tx: DatabaseTransaction, scope: ManifestScope, query: { from?: string; documentId?: string } = {}, owner?: string): Promise<OpenManifestAlert[]> {
    const filters: SQL[] = [sql`a.tenant_id = ${scope.tenantId} AND a.company_id = ${scope.companyId}`];
    if (owner !== undefined) {
      filters.push(sql`EXISTS (SELECT 1 FROM public.fiscal_manifests AS m
        WHERE m.tenant_id = a.tenant_id AND m.company_id = a.company_id AND m.id = a.manifest_id AND m.owner_id = ${owner})`);
    }
    if (query.from) filters.push(sql`a.alert_date >= ${query.from}::date`);
    if (query.documentId) filters.push(sql`a.fiscal_document_id = ${query.documentId}::uuid`);
    const rows = await this.rows<{ manifest_id: string; document_id: string; alert_date: string; open_days: number; authorized_at: string; access_key: string | null }>(tx,
      sql`SELECT a.manifest_id::text AS manifest_id, a.fiscal_document_id::text AS document_id, a.alert_date::text AS alert_date, a.open_days,
          ${iso('a.authorized_at')} AS authorized_at, a.access_key FROM public.fiscal_manifest_open_alerts AS a
        WHERE ${sql.join(filters, sql` AND `)} ORDER BY a.alert_date DESC, a.fiscal_document_id LIMIT 500`);
    return rows.map((row) => ({
      manifestId: row.manifest_id, documentId: row.document_id, alertDate: row.alert_date, openDays: row.open_days, authorizedAt: row.authorized_at, accessKey: row.access_key,
    }));
  }
}

/** Manifesto, frota e nomes de município no Postgres (a transação é a da empresa). */
export function postgresManifestBackend(
  database: { withTenantScope<T>(scope: ManifestScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> },
  municipalities: ManifestMunicipalityNames,
): ManifestBackend<DatabaseTransaction> {
  return {
    repository: new PostgresManifestRepository(),
    fleet: new PostgresFleetRepository(),
    municipalities,
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}
