/**
 * F4-M5: gravação dos cadastros da NFCom (migração 20261210001400: `fiscal_nfcom_product_profiles` e
 * `fiscal_nfcom_subscribers`) e a leitura da linha digitável da cobrança do ciclo (F3, `fin_charges`). Roda na transação
 * de quem chama, aberta por `withTenantScope` (dz23_app com a RLS da empresa). A edição confere a versão (`row_version`).
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { NfcomProductProfile, NfcomProductProfileInput, NfcomSubscriber, NfcomSubscriberInput, TelecomScope } from './nfcom.types.js';

export type NfcomUpsertOutcome<T> = { outcome: 'inserted' | 'updated'; row: T } | { outcome: 'version_conflict' };
export type NfcomProfileValues = Omit<NfcomProductProfileInput, 'expectedRowVersion'>;
export type NfcomSubscriberValues = Omit<NfcomSubscriberInput, 'expectedRowVersion'> & { mainTerminal: string | null; mainTerminalUf: string | null };
export interface NfcomListQuery { contractId?: string | undefined; limit?: number | undefined; offset?: number | undefined }

export interface NfcomRepository<Tx = unknown> {
  profilesByProducts(tx: Tx, scope: TelecomScope, productIds: readonly string[]): Promise<NfcomProductProfile[]>;
  listProfiles(tx: Tx, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomProductProfile[]; total: number }>;
  /** `expectedRowVersion` null = cadastro novo (existente → conflito); número = a versão lida. */
  upsertProfile(tx: Tx, scope: TelecomScope, values: NfcomProfileValues, expectedRowVersion: number | null, actorId: string): Promise<NfcomUpsertOutcome<NfcomProductProfile>>;
  findSubscriberByContract(tx: Tx, scope: TelecomScope, contractId: string): Promise<NfcomSubscriber | null>;
  listSubscribers(tx: Tx, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomSubscriber[]; total: number }>;
  upsertSubscriber(tx: Tx, scope: TelecomScope, values: NfcomSubscriberValues, expectedRowVersion: number | null, actorId: string): Promise<NfcomUpsertOutcome<NfcomSubscriber>>;
  /** Serviço ativo do catálogo desta empresa. */
  productExists(tx: Tx, scope: TelecomScope, id: string): Promise<boolean>;
  contractExists(tx: Tx, scope: TelecomScope, id: string): Promise<boolean>;
  /** Linha digitável da cobrança viva do título da venda do ciclo (F3), ou `null`. */
  billingCode(tx: Tx, scope: TelecomScope, salesDocumentId: string): Promise<string | null>;
}

export interface TelecomBackend<Tx = unknown> {
  readonly repository: NfcomRepository<Tx>;
  transaction<T>(scope: TelecomScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

type ProfileDb = { id: string; product_id: string; cclass: string; prepaid: boolean; unit: string; fust_funttel: boolean; row_version: number; created_at: string; updated_at: string };
type SubscriberDb = { id: string; contract_id: string; subscriber_code: string; subscriber_type: string; service_type: string; service_city_ibge: string;
  main_terminal: string | null; main_terminal_uf: string | null; row_version: number; created_at: string; updated_at: string };

const PROFILE_SELECT = sql`SELECT p.id::text AS id, p.product_id::text AS product_id, p.cclass, p.prepaid, p.unit, p.fust_funttel, p.row_version,
  ${iso('p.created_at')} AS created_at, ${iso('p.updated_at')} AS updated_at FROM public.fiscal_nfcom_product_profiles AS p`;
const SUBSCRIBER_SELECT = sql`SELECT s.id::text AS id, s.contract_id::text AS contract_id, s.subscriber_code, s.subscriber_type, s.service_type, s.service_city_ibge,
  s.main_terminal, s.main_terminal_uf, s.row_version, ${iso('s.created_at')} AS created_at, ${iso('s.updated_at')} AS updated_at FROM public.fiscal_nfcom_subscribers AS s`;

const profileOf = (row: ProfileDb): NfcomProductProfile => ({
  id: row.id, productId: row.product_id, cClass: row.cclass, prepaid: row.prepaid, unit: row.unit as NfcomProductProfile['unit'], fustFunttel: row.fust_funttel,
  rowVersion: Number(row.row_version), createdAt: row.created_at, updatedAt: row.updated_at,
});
const subscriberOf = (row: SubscriberDb): NfcomSubscriber => ({
  id: row.id, contractId: row.contract_id, subscriberCode: row.subscriber_code, subscriberType: row.subscriber_type as NfcomSubscriber['subscriberType'],
  serviceType: row.service_type as NfcomSubscriber['serviceType'], serviceAddressCityIbge: row.service_city_ibge, mainTerminal: row.main_terminal,
  mainTerminalUf: row.main_terminal_uf, rowVersion: Number(row.row_version), createdAt: row.created_at, updatedAt: row.updated_at,
});

const scopeOf = (alias: string, scope: TelecomScope) => sql`${sql.raw(alias)}.tenant_id = ${scope.tenantId} AND ${sql.raw(alias)}.company_id = ${scope.companyId}`;
const idList = (ids: readonly string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);

export class PostgresNfcomRepository implements NfcomRepository<DatabaseTransaction> {
  private async rows<T>(tx: DatabaseTransaction, query: SQL): Promise<T[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as T[];
  }

  async profilesByProducts(tx: DatabaseTransaction, scope: TelecomScope, productIds: readonly string[]): Promise<NfcomProductProfile[]> {
    const valid = productIds.filter((id) => UUID.test(id));
    if (valid.length === 0) return [];
    return (await this.rows<ProfileDb>(tx, sql`${PROFILE_SELECT} WHERE ${scopeOf('p', scope)} AND p.product_id IN (${idList(valid)})`)).map(profileOf);
  }

  async listProfiles(tx: DatabaseTransaction, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomProductProfile[]; total: number }> {
    const rows = await this.rows<ProfileDb>(tx, sql`${PROFILE_SELECT} WHERE ${scopeOf('p', scope)} ORDER BY p.created_at, p.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.fiscal_nfcom_product_profiles AS p WHERE ${scopeOf('p', scope)}`);
    return { rows: rows.map(profileOf), total: Number(total[0]?.total ?? 0) };
  }

  async upsertProfile(tx: DatabaseTransaction, scope: TelecomScope, values: NfcomProfileValues, expectedRowVersion: number | null, actorId: string):
    Promise<NfcomUpsertOutcome<NfcomProductProfile>> {
    if (expectedRowVersion === null) {
      const inserted = await this.rows<ProfileDb>(tx, sql`INSERT INTO public.fiscal_nfcom_product_profiles (id, tenant_id, company_id, product_id, cclass, prepaid, unit,
          fust_funttel, created_by, updated_by)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.productId}::uuid, ${values.cClass}, ${values.prepaid}, ${values.unit},
          ${values.fustFunttel}, ${actorId}, ${actorId})
        ON CONFLICT ON CONSTRAINT fiscal_nfcom_product_profiles_product_key DO NOTHING RETURNING id::text AS id`);
      if (inserted.length === 0) return { outcome: 'version_conflict' };
      return { outcome: 'inserted', row: (await this.profilesByProducts(tx, scope, [values.productId]))[0]! };
    }
    const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_nfcom_product_profiles AS p SET cclass = ${values.cClass}, prepaid = ${values.prepaid},
        unit = ${values.unit}, fust_funttel = ${values.fustFunttel}, row_version = p.row_version + 1, updated_by = ${actorId}
      WHERE ${scopeOf('p', scope)} AND p.product_id = ${values.productId}::uuid AND p.row_version = ${expectedRowVersion} RETURNING p.id::text AS id`);
    if (updated.length === 0) return { outcome: 'version_conflict' };
    return { outcome: 'updated', row: (await this.profilesByProducts(tx, scope, [values.productId]))[0]! };
  }

  async findSubscriberByContract(tx: DatabaseTransaction, scope: TelecomScope, contractId: string): Promise<NfcomSubscriber | null> {
    if (!UUID.test(contractId)) return null;
    const found = await this.rows<SubscriberDb>(tx, sql`${SUBSCRIBER_SELECT} WHERE ${scopeOf('s', scope)} AND s.contract_id = ${contractId}::uuid LIMIT 1`);
    return found[0] ? subscriberOf(found[0]) : null;
  }

  async listSubscribers(tx: DatabaseTransaction, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomSubscriber[]; total: number }> {
    const filters: SQL[] = [scopeOf('s', scope)];
    if (query.contractId) filters.push(sql`s.contract_id = ${query.contractId}::uuid`);
    const where = sql.join(filters, sql` AND `);
    const rows = await this.rows<SubscriberDb>(tx, sql`${SUBSCRIBER_SELECT} WHERE ${where} ORDER BY s.subscriber_code, s.id LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}`);
    const total = await this.rows<{ total: string }>(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.fiscal_nfcom_subscribers AS s WHERE ${where}`);
    return { rows: rows.map(subscriberOf), total: Number(total[0]?.total ?? 0) };
  }

  async upsertSubscriber(tx: DatabaseTransaction, scope: TelecomScope, values: NfcomSubscriberValues, expectedRowVersion: number | null, actorId: string):
    Promise<NfcomUpsertOutcome<NfcomSubscriber>> {
    if (expectedRowVersion === null) {
      const inserted = await this.rows<{ id: string }>(tx, sql`INSERT INTO public.fiscal_nfcom_subscribers (id, tenant_id, company_id, contract_id, subscriber_code,
          subscriber_type, service_type, service_city_ibge, main_terminal, main_terminal_uf, created_by, updated_by)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.contractId}::uuid, ${values.subscriberCode}, ${values.subscriberType},
          ${values.serviceType}, ${values.serviceAddressCityIbge}, ${values.mainTerminal}, ${values.mainTerminalUf}, ${actorId}, ${actorId})
        ON CONFLICT ON CONSTRAINT fiscal_nfcom_subscribers_contract_key DO NOTHING RETURNING id::text AS id`);
      if (inserted.length === 0) return { outcome: 'version_conflict' };
      return { outcome: 'inserted', row: (await this.findSubscriberByContract(tx, scope, values.contractId))! };
    }
    const updated = await this.rows<{ id: string }>(tx, sql`UPDATE public.fiscal_nfcom_subscribers AS s SET subscriber_code = ${values.subscriberCode},
        subscriber_type = ${values.subscriberType}, service_type = ${values.serviceType}, service_city_ibge = ${values.serviceAddressCityIbge},
        main_terminal = ${values.mainTerminal}, main_terminal_uf = ${values.mainTerminalUf}, row_version = s.row_version + 1, updated_by = ${actorId}
      WHERE ${scopeOf('s', scope)} AND s.contract_id = ${values.contractId}::uuid AND s.row_version = ${expectedRowVersion} RETURNING s.id::text AS id`);
    if (updated.length === 0) return { outcome: 'version_conflict' };
    return { outcome: 'updated', row: (await this.findSubscriberByContract(tx, scope, values.contractId))! };
  }

  async productExists(tx: DatabaseTransaction, scope: TelecomScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${id}::uuid AND c.deleted_at IS NULL) AS found`);
    return rows[0]?.found === true;
  }

  async contractExists(tx: DatabaseTransaction, scope: TelecomScope, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    const rows = await this.rows<{ found: boolean }>(tx, sql`SELECT EXISTS (SELECT 1 FROM public.sales_contracts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${id}::uuid) AS found`);
    return rows[0]?.found === true;
  }

  async billingCode(tx: DatabaseTransaction, scope: TelecomScope, salesDocumentId: string): Promise<string | null> {
    return postgresBillingCode((query) => this.rows(tx, query), scope, salesDocumentId);
  }
}

/**
 * Linha digitável da cobrança VIVA (não cancelada, expirada nem falha) da parcela do título da venda (F3: `fin_documents`
 * de origem venda/contrato com `origin_ref` = a venda; `fin_installments`; `fin_charges`). A mais recente; sem → `null`.
 * Compartilhada pela NFCom (M5) e pela NFGas (M6).
 */
export async function postgresBillingCode(rows: <T>(query: SQL) => Promise<T[]>, scope: TelecomScope, salesDocumentId: string): Promise<string | null> {
  if (!UUID.test(salesDocumentId)) return null;
  const found = await rows<{ code: string }>(sql`SELECT c.linha_digitavel AS code FROM public.fin_charges AS c
      JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
     WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND d.origin IN ('venda', 'contrato')
       AND d.origin_ref = ${salesDocumentId.toLowerCase()} AND c.linha_digitavel IS NOT NULL AND c.status IN ('criando', 'ativa', 'paga')
     ORDER BY c.created_at DESC, c.id LIMIT 1`);
  return found[0]?.code ?? null;
}

export function postgresTelecomBackend(database: { withTenantScope<T>(scope: TelecomScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }): TelecomBackend<DatabaseTransaction> {
  return { repository: new PostgresNfcomRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): mesmo contrato — escopo por empresa, um perfil por serviço, um assinante por contrato.
 * ---------------------------------------------------------------------------------------------- */

const same = (a: TelecomScope, b: TelecomScope) => a.tenantId === b.tenantId && a.companyId === b.companyId;
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const STAMP = '2026-12-10T12:00:00.000Z';

export interface InMemoryNfcomSeed {
  /** id do serviço do catálogo → empresa. Sem a semente: qualquer serviço existe. */
  products?: Record<string, TelecomScope>;
  contracts?: Record<string, TelecomScope>;
}

export class InMemoryNfcomRepository implements NfcomRepository<unknown> {
  readonly profiles: Array<NfcomProductProfile & TelecomScope> = [];
  readonly subscribers: Array<NfcomSubscriber & TelecomScope> = [];
  readonly billingCodes: Array<TelecomScope & { salesDocumentId: string; code: string }> = [];

  constructor(readonly seed: InMemoryNfcomSeed = {}) {}

  seedProfile(scope: TelecomScope, values: NfcomProfileValues): NfcomProductProfile {
    const row = { ...scope, ...values, id: randomUUID(), rowVersion: 1, createdAt: STAMP, updatedAt: STAMP };
    this.profiles.push(row);
    return clone(row);
  }

  seedSubscriber(scope: TelecomScope, values: NfcomSubscriberValues): NfcomSubscriber {
    const row = { ...scope, ...values, id: randomUUID(), rowVersion: 1, createdAt: STAMP, updatedAt: STAMP };
    this.subscribers.push(row);
    return clone(row);
  }

  seedBillingCode(scope: TelecomScope, salesDocumentId: string, code: string): void {
    this.billingCodes.push({ ...scope, salesDocumentId: salesDocumentId.toLowerCase(), code });
  }

  async profilesByProducts(_tx: unknown, scope: TelecomScope, productIds: readonly string[]): Promise<NfcomProductProfile[]> {
    const wanted = new Set(productIds.map((id) => id.toLowerCase()));
    return this.profiles.filter((row) => same(row, scope) && wanted.has(row.productId.toLowerCase())).map(strip);
  }

  async listProfiles(_tx: unknown, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomProductProfile[]; total: number }> {
    const all = this.profiles.filter((row) => same(row, scope));
    return { rows: all.slice(query.offset ?? 0, (query.offset ?? 0) + (query.limit ?? 50)).map(strip), total: all.length };
  }

  async upsertProfile(_tx: unknown, scope: TelecomScope, values: NfcomProfileValues, expectedRowVersion: number | null): Promise<NfcomUpsertOutcome<NfcomProductProfile>> {
    const current = this.profiles.find((row) => same(row, scope) && row.productId.toLowerCase() === values.productId.toLowerCase());
    if (expectedRowVersion === null) return current ? { outcome: 'version_conflict' } : { outcome: 'inserted', row: this.seedProfile(scope, values) };
    if (!current || current.rowVersion !== expectedRowVersion) return { outcome: 'version_conflict' };
    Object.assign(current, values, { rowVersion: current.rowVersion + 1 });
    return { outcome: 'updated', row: strip(current) };
  }

  async findSubscriberByContract(_tx: unknown, scope: TelecomScope, contractId: string): Promise<NfcomSubscriber | null> {
    const found = this.subscribers.find((row) => same(row, scope) && row.contractId.toLowerCase() === contractId.toLowerCase());
    return found ? strip(found) : null;
  }

  async listSubscribers(_tx: unknown, scope: TelecomScope, query: NfcomListQuery): Promise<{ rows: NfcomSubscriber[]; total: number }> {
    const all = this.subscribers.filter((row) => same(row, scope) && (!query.contractId || row.contractId.toLowerCase() === query.contractId.toLowerCase()));
    return { rows: all.slice(query.offset ?? 0, (query.offset ?? 0) + (query.limit ?? 50)).map(strip), total: all.length };
  }

  async upsertSubscriber(_tx: unknown, scope: TelecomScope, values: NfcomSubscriberValues, expectedRowVersion: number | null): Promise<NfcomUpsertOutcome<NfcomSubscriber>> {
    const current = this.subscribers.find((row) => same(row, scope) && row.contractId.toLowerCase() === values.contractId.toLowerCase());
    if (expectedRowVersion === null) return current ? { outcome: 'version_conflict' } : { outcome: 'inserted', row: this.seedSubscriber(scope, values) };
    if (!current || current.rowVersion !== expectedRowVersion) return { outcome: 'version_conflict' };
    Object.assign(current, values, { rowVersion: current.rowVersion + 1 });
    return { outcome: 'updated', row: strip(current) };
  }

  async productExists(_tx: unknown, scope: TelecomScope, id: string): Promise<boolean> {
    if (!this.seed.products) return true;
    const owner = this.seed.products[id.toLowerCase()];
    return owner !== undefined && same(owner, scope);
  }

  async contractExists(_tx: unknown, scope: TelecomScope, id: string): Promise<boolean> {
    if (!this.seed.contracts) return true;
    const owner = this.seed.contracts[id.toLowerCase()];
    return owner !== undefined && same(owner, scope);
  }

  async billingCode(_tx: unknown, scope: TelecomScope, salesDocumentId: string): Promise<string | null> {
    return this.billingCodes.find((row) => same(row, scope) && row.salesDocumentId === salesDocumentId.toLowerCase())?.code ?? null;
  }
}

function strip<T extends TelecomScope>(row: T): Omit<T, keyof TelecomScope> {
  const { tenantId: _tenant, companyId: _company, ...rest } = clone(row);
  return rest;
}
