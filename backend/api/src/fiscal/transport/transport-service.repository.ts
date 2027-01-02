/**
 * F4-M1: gravação das prestações de transporte (migração 20261210000620). Roda na transação de quem chama, aberta por
 * `withTenantScope` (dz23_app com RLS da empresa).
 *
 * - `public.transport_services` guarda a prestação; as listas (pessoas, componentes, documentos e entregas) ficam em
 *   tabelas só-inserção com a VERSÃO da prestação (`service_version` = `row_version`): editar grava um conjunto novo e a
 *   leitura pega o da versão atual — o histórico fica e nada é apagado.
 * - A edição confere a versão esperada (`row_version`) e o banco recusa mudar prestação com nota viva (gatilho
 *   `transport_services_guard`, HINT DZ23_FISCAL_ORIGIN_LOCKED) — a mesma regra do serviço, conferida de novo.
 * - Leituras para o leitor de origem do CT-e (pessoas com endereço principal, emitente e "RNTRC configurado") ficam aqui
 *   para não espalhar SQL; nenhuma devolve segredo (o RNTRC é credencial do emissor, ONB-073: aqui só sim/não).
 */
import { sql } from 'drizzle-orm';

import { partyAddressFiscalRank } from '../party-address-order.js';
import { TransportServiceError } from './transport-service.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type {
  TransportCargo,
  TransportComponent,
  TransportDelivery,
  TransportParty,
  TransportScope,
  TransportServiceListQuery,
  TransportServiceRow,
} from './transport-service.types.js';
import type { PartyReach } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';

/**
 * Pessoa da prestação como o CT-e precisa (cadastro F2 + um endereço: principal → cobrança → entrega, FIX-O19/R-F4-41). Lida no
 * servidor; nunca do navegador.
 */
export interface TransportPartySnapshot {
  partyId: string;
  kind: 'pf' | 'pj' | 'estrangeiro';
  name: string;
  tradeName: string | null;
  documentKind: 'cpf' | 'cnpj' | null;
  documentValue: string | null;
  stateRegistration: string | null;
  taxpayer: 'contribuinte' | 'isento' | 'nao_contribuinte';
  email: string | null;
  phone: string | null;
  address: {
    street: string | null; number: string | null; complement: string | null; district: string | null; cityIbge: string | null;
    city: string | null; uf: string | null; postalCode: string | null; country: string;
  } | null;
}

/** Emitente (estabelecimento da A3). */
export interface TransportEmitterSnapshot {
  establishmentId: string;
  cnpj: string;
  name: string;
  stateRegistration: string | null;
  uf: string | null;
  cityIbge: string | null;
  street: string | null;
  number: string | null;
  district: string | null;
  postalCode: string | null;
  complement: string | null;
  timeZone: string;
}

export interface TransportCarrierSettings {
  /**
   * RNTRC no cofre do emissor (ONB-073). O número nunca vem para o DZ23. FIX-O15: do banco vem sempre `false`; quem preenche é
   * o portão (`rntrcGateFor`) com o que o open_notas_br declara nas capacidades (ONB-T29).
   */
  rntrcConfigured: boolean;
  /** FIX-O10 (5): RNTRC no cadastro do estabelecimento no DZ23 (sim/não) — só a Focus o usa; o open_notas_br lê do cofre. */
  rntrcRegistered?: boolean;
  /** TAF/registro estadual do CT-e OS de passageiros no cofre do emissor ([A CONFIRMAR] ONB-150). */
  osRegistrationConfigured: boolean;
}

export interface TransportServiceRepository<Tx = unknown> {
  findByIdempotencyKey(tx: Tx, scope: TransportScope, keyHash: string): Promise<TransportServiceRow | null>;
  /** `owner` = "só os seus". `forUpdate` trava a linha até o fim da transação. */
  findById(tx: Tx, scope: TransportScope, id: string, owner?: string, options?: { forUpdate?: boolean }): Promise<TransportServiceRow | null>;
  /** `false` = conflito da chave de idempotência (quem chama relê). */
  insert(tx: Tx, scope: TransportScope, row: TransportServiceRow, actorId: string): Promise<boolean>;
  /** `null` = a versão mudou desde a leitura. */
  update(tx: Tx, scope: TransportScope, row: TransportServiceRow, expectedRowVersion: number, actorId: string): Promise<TransportServiceRow | null>;
  list(tx: Tx, scope: TransportScope, query: TransportServiceListQuery, owner?: string): Promise<{ rows: TransportServiceRow[]; total: number }>;
  /** Há nota viva (enviando, processando, autorizada, incerta, em contingência...) desta prestação? */
  hasLiveFiscalDocument(tx: Tx, scope: TransportScope, id: string): Promise<boolean>;
  /** F4-FIX-DS-C (C-10): das prestações pedidas, as que têm nota viva — uma consulta para a página inteira. */
  liveFiscalDocumentOrigins(tx: Tx, scope: TransportScope, ids: readonly string[]): Promise<Set<string>>;
  establishmentExists(tx: Tx, scope: TransportScope, id: string): Promise<boolean>;
  /** Ids de pessoa que NÃO existem (ou estão apagadas) nesta empresa. */
  missingParties(tx: Tx, scope: TransportScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]>;
  partySnapshots(tx: Tx, scope: TransportScope, ids: readonly string[]): Promise<TransportPartySnapshot[]>;
  emitter(tx: Tx, scope: TransportScope, establishmentId: string): Promise<TransportEmitterSnapshot | null>;
  carrierSettings(tx: Tx, scope: TransportScope, establishmentId: string): Promise<TransportCarrierSettings>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; establishment_id: string; kind: string; cfop: string; operation_nature: string; modal: string;
  service_type: string; os_service: string | null; service_description: string | null; start_uf: string; start_city_ibge: string; end_uf: string;
  end_city_ibge: string; taker: string; service_value_cents: string; receivable_cents: string; cargo_value_cents: string | null;
  cargo_product: string | null; cargo_quantities: TransportCargo['quantities'] | null; fact_date: string; status: string; owner_id: string;
  row_version: number; create_idempotency_key_hash: string; create_request_hash: string; last_update_key_hash: string | null;
  last_update_request_hash: string | null; created_at: string; updated_at: string;
};

const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

const SELECT = sql`SELECT s.id::text AS id, s.tenant_id, s.company_id, s.establishment_id::text AS establishment_id, s.kind, s.cfop, s.operation_nature,
  s.modal, s.service_type, s.os_service, s.service_description, s.start_uf, s.start_city_ibge, s.end_uf, s.end_city_ibge, s.taker,
  s.service_value_cents::text AS service_value_cents, s.receivable_cents::text AS receivable_cents, s.cargo_value_cents::text AS cargo_value_cents,
  s.cargo_product, s.cargo_quantities, s.fact_date::text AS fact_date, s.status, s.owner_id, s.row_version, s.create_idempotency_key_hash,
  s.create_request_hash, s.last_update_key_hash, s.last_update_request_hash, ${iso('s.created_at')} AS created_at, ${iso('s.updated_at')} AS updated_at
  FROM public.transport_services AS s`;

const scopeWhere = (scope: TransportScope) => sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}`;
const ownerWhere = (owner?: string) => (owner === undefined ? sql`` : sql` AND s.owner_id = ${owner}`);
const LIVE_SQL = sql.raw(`ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia']`);

function pgCode(error: unknown): { code: string | undefined; hint: string | undefined } {
  const value = error as { code?: string; hint?: string; cause?: { code?: string; hint?: string } };
  return { code: value?.code ?? value?.cause?.code, hint: value?.hint ?? value?.cause?.hint };
}

/** Erro do banco que tem tradução estável (nota viva no gatilho). */
export function translateTransportError(error: unknown): unknown {
  const { hint } = pgCode(error);
  if (hint === 'DZ23_FISCAL_ORIGIN_LOCKED') return new TransportServiceError('FISCAL_ORIGIN_LOCKED');
  return error;
}

export class PostgresTransportServiceRepository implements TransportServiceRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  private async hydrate(tx: DatabaseTransaction, rows: DbRow[]): Promise<TransportServiceRow[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const pairs = sql.join(rows.map((row) => sql`(${row.id}::uuid, ${row.row_version}::integer)`), sql`, `);
    const parties = await this.rows<{ sid: string; party_id: string; role: string }>(tx, sql`
      SELECT p.transport_service_id::text AS sid, p.party_id::text AS party_id, p.role FROM public.transport_service_parties AS p
       WHERE (p.transport_service_id, p.service_version) IN (${pairs}) ORDER BY p.transport_service_id, p.position`);
    const components = await this.rows<{ sid: string; name: string; value_cents: string }>(tx, sql`
      SELECT c.transport_service_id::text AS sid, c.name, c.value_cents::text AS value_cents FROM public.transport_service_components AS c
       WHERE (c.transport_service_id, c.service_version) IN (${pairs}) ORDER BY c.transport_service_id, c.position`);
    const documents = await this.rows<{ sid: string; access_key: string; delivery_position: number | null }>(tx, sql`
      SELECT d.transport_service_id::text AS sid, d.access_key, d.delivery_position FROM public.transport_service_documents AS d
       WHERE (d.transport_service_id, d.service_version) IN (${pairs}) ORDER BY d.transport_service_id, d.position`);
    const deliveries = await this.rows<{ sid: string; position: number; recipient_party_id: string; value_cents: string; end_city_ibge: string }>(tx, sql`
      SELECT e.transport_service_id::text AS sid, e.position, e.recipient_party_id::text AS recipient_party_id, e.value_cents::text AS value_cents,
             e.end_city_ibge FROM public.transport_service_deliveries AS e
       WHERE (e.transport_service_id, e.service_version) IN (${pairs}) ORDER BY e.transport_service_id, e.position`);
    void ids;
    return rows.map((row) => {
      const ownDeliveries = deliveries.filter((item) => item.sid === row.id);
      const ownDocuments = documents.filter((item) => item.sid === row.id);
      const deliveryList: TransportDelivery[] = ownDeliveries.map((item) => ({
        recipientPartyId: item.recipient_party_id, valueCents: Number(item.value_cents), endCityIbge: item.end_city_ibge,
        transportedKeys: ownDocuments.filter((doc) => doc.delivery_position === item.position).map((doc) => doc.access_key),
      }));
      const cargo: TransportCargo | null = row.cargo_product === null ? null : {
        valueCents: Number(row.cargo_value_cents ?? 0), predominantProduct: row.cargo_product, quantities: row.cargo_quantities ?? [],
      };
      return {
        id: row.id, tenantId: row.tenant_id, companyId: row.company_id, establishmentId: row.establishment_id,
        kind: row.kind as TransportServiceRow['kind'], cfop: row.cfop, operationNature: row.operation_nature, modal: 'rodoviario',
        serviceType: row.service_type as TransportServiceRow['serviceType'], osService: row.os_service as TransportServiceRow['osService'],
        serviceDescription: row.service_description, startUf: row.start_uf, startCityIbge: row.start_city_ibge, endUf: row.end_uf,
        endCityIbge: row.end_city_ibge, taker: row.taker as TransportServiceRow['taker'],
        parties: parties.filter((item) => item.sid === row.id).map((item): TransportParty => ({ partyId: item.party_id, role: item.role as TransportParty['role'] })),
        serviceValueCents: Number(row.service_value_cents), receivableCents: Number(row.receivable_cents),
        components: components.filter((item) => item.sid === row.id).map((item): TransportComponent => ({ name: item.name, valueCents: Number(item.value_cents) })),
        cargo, transportedKeys: ownDocuments.map((doc) => doc.access_key), deliveries: deliveryList, factDate: row.fact_date,
        status: row.status as TransportServiceRow['status'], ownerId: row.owner_id, rowVersion: row.row_version,
        createIdempotencyKeyHash: row.create_idempotency_key_hash, createRequestHash: row.create_request_hash,
        lastUpdateKeyHash: row.last_update_key_hash, lastUpdateRequestHash: row.last_update_request_hash, createdAt: row.created_at, updatedAt: row.updated_at,
      };
    });
  }

  private async one(tx: DatabaseTransaction, query: SQL): Promise<TransportServiceRow | null> {
    const rows = await this.rows<DbRow>(tx, query);
    return (await this.hydrate(tx, rows))[0] ?? null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: TransportScope, keyHash: string): Promise<TransportServiceRow | null> {
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND s.create_idempotency_key_hash = ${keyHash} LIMIT 1`);
  }

  async findById(tx: DatabaseTransaction, scope: TransportScope, id: string, owner?: string, options: { forUpdate?: boolean } = {}): Promise<TransportServiceRow | null> {
    const lock = options.forUpdate ? sql` FOR UPDATE` : sql``;
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND s.id = ${id}::uuid${ownerWhere(owner)} LIMIT 1${lock}`);
  }

  private async insertChildren(tx: DatabaseTransaction, scope: TransportScope, row: TransportServiceRow, actorId: string): Promise<void> {
    const base = { tenant: scope.tenantId, company: scope.companyId, id: row.id, version: row.rowVersion };
    if (row.parties.length > 0) {
      await (tx as unknown as Executor).execute(sql`INSERT INTO public.transport_service_parties
        (tenant_id, company_id, transport_service_id, service_version, position, party_id, role, created_by) VALUES ${sql.join(row.parties.map((party, index) =>
          sql`(${base.tenant}, ${base.company}, ${base.id}::uuid, ${base.version}, ${index + 1}, ${party.partyId}::uuid, ${party.role}, ${actorId})`), sql`, `)}`);
    }
    if (row.components.length > 0) {
      await (tx as unknown as Executor).execute(sql`INSERT INTO public.transport_service_components
        (tenant_id, company_id, transport_service_id, service_version, position, name, value_cents, created_by) VALUES ${sql.join(row.components.map((component, index) =>
          sql`(${base.tenant}, ${base.company}, ${base.id}::uuid, ${base.version}, ${index + 1}, ${component.name}, ${component.valueCents}, ${actorId})`), sql`, `)}`);
    }
    if (row.deliveries.length > 0) {
      await (tx as unknown as Executor).execute(sql`INSERT INTO public.transport_service_deliveries
        (tenant_id, company_id, transport_service_id, service_version, position, recipient_party_id, value_cents, end_city_ibge, created_by)
        VALUES ${sql.join(row.deliveries.map((delivery, index) =>
          sql`(${base.tenant}, ${base.company}, ${base.id}::uuid, ${base.version}, ${index + 1}, ${delivery.recipientPartyId}::uuid, ${delivery.valueCents},
               ${delivery.endCityIbge ?? row.endCityIbge}, ${actorId})`), sql`, `)}`);
    }
    const documents = row.kind === 'carga_simplificado'
      ? row.deliveries.flatMap((delivery, index) => delivery.transportedKeys.map((key) => ({ key, delivery: index + 1 })))
      : row.transportedKeys.map((key) => ({ key, delivery: null as number | null }));
    if (documents.length > 0) {
      await (tx as unknown as Executor).execute(sql`INSERT INTO public.transport_service_documents
        (tenant_id, company_id, transport_service_id, service_version, position, delivery_position, access_key, created_by) VALUES ${sql.join(documents.map((doc, index) =>
          sql`(${base.tenant}, ${base.company}, ${base.id}::uuid, ${base.version}, ${index + 1}, ${doc.delivery}, ${doc.key}, ${actorId})`), sql`, `)}`);
    }
  }

  async insert(tx: DatabaseTransaction, scope: TransportScope, row: TransportServiceRow, actorId: string): Promise<boolean> {
    const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.transport_services
      (id, tenant_id, company_id, establishment_id, kind, cfop, operation_nature, modal, service_type, os_service, service_description, start_uf,
       start_city_ibge, end_uf, end_city_ibge, taker, service_value_cents, receivable_cents, cargo_value_cents, cargo_product, cargo_quantities,
       fact_date, status, owner_id, row_version, create_idempotency_key_hash, create_request_hash, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.establishmentId}::uuid, ${row.kind}, ${row.cfop}, ${row.operationNature},
       ${row.modal}, ${row.serviceType}, ${row.osService}, ${row.serviceDescription}, ${row.startUf}, ${row.startCityIbge}, ${row.endUf},
       ${row.endCityIbge}, ${row.taker}, ${row.serviceValueCents}, ${row.receivableCents}, ${row.cargo?.valueCents ?? null}, ${row.cargo?.predominantProduct ?? null},
       ${row.cargo ? JSON.stringify(row.cargo.quantities) : null}::jsonb, ${row.factDate}::date, ${row.status}, ${row.ownerId}, ${row.rowVersion},
       ${row.createIdempotencyKeyHash}, ${row.createRequestHash}, ${actorId}, ${actorId})
      ON CONFLICT DO NOTHING RETURNING id::text AS id`);
    if (inserted.length === 0) return false;
    await this.insertChildren(tx, scope, row, actorId);
    return true;
  }

  async update(tx: DatabaseTransaction, scope: TransportScope, row: TransportServiceRow, expectedRowVersion: number, actorId: string): Promise<TransportServiceRow | null> {
    try {
      const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.transport_services AS s SET
          cfop = ${row.cfop}, operation_nature = ${row.operationNature}, service_type = ${row.serviceType}, os_service = ${row.osService},
          service_description = ${row.serviceDescription}, start_uf = ${row.startUf}, start_city_ibge = ${row.startCityIbge}, end_uf = ${row.endUf},
          end_city_ibge = ${row.endCityIbge}, taker = ${row.taker}, service_value_cents = ${row.serviceValueCents}, receivable_cents = ${row.receivableCents},
          cargo_value_cents = ${row.cargo?.valueCents ?? null}, cargo_product = ${row.cargo?.predominantProduct ?? null},
          cargo_quantities = ${row.cargo ? JSON.stringify(row.cargo.quantities) : null}::jsonb, fact_date = ${row.factDate}::date,
          row_version = ${row.rowVersion}, last_update_key_hash = ${row.lastUpdateKeyHash}, last_update_request_hash = ${row.lastUpdateRequestHash},
          updated_by = ${actorId}
        WHERE ${scopeWhere(scope)} AND s.id = ${row.id}::uuid AND s.row_version = ${expectedRowVersion}
        RETURNING s.id::text AS id`);
      if (updated.length === 0) return null;
      await this.insertChildren(tx, scope, row, actorId);
    } catch (error) {
      throw translateTransportError(error);
    }
    return this.findById(tx, scope, row.id);
  }

  async list(tx: DatabaseTransaction, scope: TransportScope, query: TransportServiceListQuery, owner?: string): Promise<{ rows: TransportServiceRow[]; total: number }> {
    const filters: SQL[] = [scopeWhere(scope)];
    if (owner !== undefined) filters.push(sql`s.owner_id = ${owner}`);
    if (query.kind) filters.push(sql`s.kind = ${query.kind}`);
    if (query.establishmentId) filters.push(sql`s.establishment_id = ${query.establishmentId}::uuid`);
    if (query.from) filters.push(sql`s.fact_date >= ${query.from}::date`);
    if (query.to) filters.push(sql`s.fact_date <= ${query.to}::date`);
    const where = sql.join(filters, sql` AND `);
    const rows = await this.rows<DbRow>(tx, sql`${SELECT} WHERE ${where} ORDER BY s.fact_date DESC, s.created_at DESC, s.id
      LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.transport_services AS s WHERE ${where}`);
    return { rows: await this.hydrate(tx, rows), total: Number(total[0]?.total ?? 0) };
  }

  async hasLiveFiscalDocument(tx: DatabaseTransaction, scope: TransportScope, id: string): Promise<boolean> {
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.fiscal_documents AS d
       WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
         AND d.origin_kind = 'prestacao_transporte' AND d.origin_id = ${id} AND d.canonical_status = ANY (${LIVE_SQL})) AS found`);
    return rows[0]?.found === true;
  }

  async liveFiscalDocumentOrigins(tx: DatabaseTransaction, scope: TransportScope, ids: readonly string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.rows<{ origin_id: string }>(tx, sql`SELECT DISTINCT d.origin_id FROM public.fiscal_documents AS d
       WHERE d.tenant_id::text = ${scope.tenantId} AND d.company_id::text = ${scope.companyId} AND d.model_version = 2
         AND d.origin_kind = 'prestacao_transporte' AND d.canonical_status = ANY (${LIVE_SQL})
         AND d.origin_id = ANY (ARRAY[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[])`);
    return new Set(rows.map((row) => row.origin_id));
  }

  async establishmentExists(tx: DatabaseTransaction, scope: TransportScope, id: string): Promise<boolean> {
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.company_establishments AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${id}::uuid AND e.active) AS found`);
    return rows[0]?.found === true;
  }

  async missingParties(tx: DatabaseTransaction, scope: TransportScope, ids: readonly string[], reaches?: PartyReach): Promise<string[]> {
    if (ids.length === 0) return [];
    const found = await this.rows<{ id: string; roles: PartyRole[]; owner_id: string }>(tx, sql`SELECT p.id::text AS id, p.roles, p.owner_id FROM public.parties AS p
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
         AND p.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
    const present = new Set(found.filter((row) => reaches?.({ id: row.id, roles: row.roles, ownerId: row.owner_id }) !== false).map((row) => row.id));
    return ids.filter((id) => !present.has(id));
  }

  async partySnapshots(tx: DatabaseTransaction, scope: TransportScope, ids: readonly string[]): Promise<TransportPartySnapshot[]> {
    if (ids.length === 0) return [];
    const rows = await this.rows<{
      id: string; kind: string; name: string; trade_name: string | null; document_kind: string | null; document_value: string | null;
      state_registration: string | null; taxpayer_indicator: string; email: string | null; phone: string | null; street: string | null; number: string | null;
      complement: string | null; district: string | null; city_ibge: string | null; city: string | null; state: string | null; postal_code: string | null;
      country: string | null; has_address: boolean;
    }>(tx, sql`SELECT p.id::text AS id, p.kind, p.name, p.trade_name, p.document_kind, p.document_value, p.state_registration, p.taxpayer_indicator,
        p.email, p.phone, a.street, a.number, a.complement, a.district, a.city_ibge, a.city, a.state, a.postal_code, a.country, (a.id IS NOT NULL) AS has_address
      FROM public.parties AS p
      LEFT JOIN LATERAL (SELECT * FROM public.party_addresses AS address
         WHERE address.tenant_id = p.tenant_id AND address.company_id = p.company_id AND address.party_id = p.id AND address.deleted_at IS NULL
         ORDER BY ${partyAddressFiscalRank(sql`address.kind`)}, address.position, address.created_at, address.id LIMIT 1) AS a ON true
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
        AND p.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
    return rows.map((row) => ({
      partyId: row.id, kind: row.kind as TransportPartySnapshot['kind'], name: row.name, tradeName: row.trade_name,
      documentKind: row.document_kind as TransportPartySnapshot['documentKind'], documentValue: row.document_value, stateRegistration: row.state_registration,
      taxpayer: row.taxpayer_indicator as TransportPartySnapshot['taxpayer'], email: row.email, phone: row.phone,
      address: row.has_address ? { street: row.street, number: row.number, complement: row.complement, district: row.district, cityIbge: row.city_ibge,
        city: row.city, uf: row.state, postalCode: row.postal_code, country: row.country ?? 'BR' } : null,
    }));
  }

  async emitter(tx: DatabaseTransaction, scope: TransportScope, establishmentId: string): Promise<TransportEmitterSnapshot | null> {
    const rows = await this.rows<{
      id: string; cnpj: string; name: string; state_registration: string | null; uf: string | null; city_ibge: string | null; street: string | null;
      address_number: string | null; district: string | null; postal_code: string | null; complement: string | null; time_zone: string;
    }>(tx, sql`SELECT e.id::text AS id, e.cnpj, e.name, e.state_registration, e.uf, e.city_ibge, e.street, e.address_number, e.district, e.postal_code,
        e.complement, e.time_zone FROM public.company_establishments AS e
      WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid LIMIT 1`);
    const row = rows[0];
    if (!row) return null;
    return {
      establishmentId: row.id, cnpj: row.cnpj, name: row.name, stateRegistration: row.state_registration, uf: row.uf, cityIbge: row.city_ibge,
      street: row.street, number: row.address_number, district: row.district, postalCode: row.postal_code, complement: row.complement, timeZone: row.time_zone,
    };
  }

  async carrierSettings(tx: DatabaseTransaction, scope: TransportScope, establishmentId: string): Promise<TransportCarrierSettings> {
    // FIX-O10 (5) + FIX-O15 (R-F4-31): rntrc IS NOT NULL = cadastro do estabelecimento no DZ23, que só a Focus usa. O "open_notas_br
    // tem o número no cofre" (ONB-073) NÃO vem do banco: o portão do CT-e/MDF-e (`rntrcGateFor`) pergunta às capacidades do
    // emissor na hora (ONB-T29). A coluna rntrc_configured não é lida (nunca foi gravada; seria segunda fonte da verdade).
    const rows = await this.rows<{ rntrc_registered: boolean; os_registration_configured: boolean }>(tx, sql`SELECT
      (c.rntrc IS NOT NULL) AS rntrc_registered, c.os_registration_configured
      FROM public.transport_carrier_settings AS c
      WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.establishment_id = ${establishmentId}::uuid LIMIT 1`);
    return {
      rntrcConfigured: false, rntrcRegistered: rows[0]?.rntrc_registered === true,
      osRegistrationConfigured: rows[0]?.os_registration_configured === true,
    };
  }
}

export function postgresTransportServiceBackend(database: { withTenantScope<T>(scope: TransportScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }) {
  return {
    repository: new PostgresTransportServiceRepository(),
    transaction: <T>(scope: TransportScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work),
  };
}
