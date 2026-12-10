import { sql } from 'drizzle-orm';

import { checkedTimeZone, readCompanyTimeZone } from '../companies/business-time-zone.js';
import { EstablishmentError } from './establishment.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.js';
import type { EstablishmentEditable, EstablishmentNewRow, EstablishmentRow, EstablishmentScope } from './establishment.types.js';

/**
 * F4-A3: gravação dos estabelecimentos (`public.company_establishments`, migração 20261210000200). Leituras e
 * escritas rodam na transação de quem chama, já no escopo da empresa (`withTenantScope`, dz23_app com RLS). O banco
 * confere de novo o que o serviço confere (CNPJ, UF, IE, município, CEP, fuso, uma matriz por empresa, CNPJ único na
 * empresa) e o gatilho trava id, empresa, matriz e criação.
 */
export interface EstablishmentRepository<Tx> {
  list(tx: Tx, scope: EstablishmentScope): Promise<EstablishmentRow[]>;
  find(tx: Tx, scope: EstablishmentScope, id: string): Promise<EstablishmentRow | null>;
  insert(tx: Tx, scope: EstablishmentScope, id: string, values: EstablishmentNewRow, actorId: string): Promise<EstablishmentRow>;
  update(tx: Tx, scope: EstablishmentScope, id: string, values: Partial<EstablishmentEditable>, actorId: string): Promise<EstablishmentRow>;
  /** Serializa as escritas da empresa (matriz única, CNPJ único e raiz conferidos sem corrida). */
  lockCompany(tx: Tx, scope: EstablishmentScope): Promise<void>;
  /** Fuso da empresa (companies.timezone): padrão do estabelecimento novo. */
  companyTimeZone(tx: Tx, scope: EstablishmentScope): Promise<string>;
}

/**
 * Porta das notas emitidas por estabelecimento: o CNPJ trava depois da primeira nota. A D4 (documentos fiscais v2)
 * liga a nota ao estabelecimento e troca a implementação; até lá, `PostgresFiscalDocumentsCounter` conta as notas da
 * empresa em `public.fiscal_documents` (caminho antigo, sempre com o CNPJ da empresa) como notas da matriz.
 */
export interface FiscalDocumentsCounter<Tx> {
  countIssued(tx: Tx, scope: EstablishmentScope, establishment: Pick<EstablishmentRow, 'id' | 'isHeadOffice'>): Promise<number>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isEstablishmentId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const COLUMNS: Record<keyof EstablishmentEditable, string> = {
  name: 'name',
  cnpj: 'cnpj',
  stateRegistration: 'state_registration',
  stateRegistrationUf: 'state_registration_uf',
  municipalRegistration: 'municipal_registration',
  cityIbge: 'city_ibge',
  uf: 'uf',
  street: 'street',
  addressNumber: 'address_number',
  district: 'district',
  postalCode: 'postal_code',
  complement: 'complement',
  timeZone: 'time_zone',
  active: 'active',
};

const SELECT = sql`SELECT id::text AS id, tenant_id, company_id, is_head_office, name, cnpj, state_registration, state_registration_uf,
  municipal_registration, city_ibge, uf, street, address_number, district, postal_code, complement, time_zone, active, create_request_sha256,
  legacy_source, created_at, updated_at, created_by, updated_by FROM public.company_establishments`;

type DbRow = {
  id: string; tenant_id: string; company_id: string; is_head_office: boolean; name: string; cnpj: string; state_registration: string | null;
  state_registration_uf: string | null; municipal_registration: string | null; city_ibge: string | null; uf: string | null; street: string | null;
  address_number: string | null; district: string | null; postal_code: string | null; complement: string | null; time_zone: string; active: boolean;
  create_request_sha256: string | null; legacy_source: string | null; created_at: Date | string; updated_at: Date | string; created_by: string;
  updated_by: string | null;
};

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function toRow(row: DbRow): EstablishmentRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, isHeadOffice: row.is_head_office, name: row.name, cnpj: row.cnpj,
    stateRegistration: row.state_registration, stateRegistrationUf: row.state_registration_uf, municipalRegistration: row.municipal_registration,
    cityIbge: row.city_ibge, uf: row.uf, street: row.street, addressNumber: row.address_number, district: row.district, postalCode: row.postal_code,
    complement: row.complement, timeZone: row.time_zone, active: row.active, createRequestSha256: row.create_request_sha256,
    legacySource: row.legacy_source, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

export class PostgresEstablishmentRepository implements EstablishmentRepository<DatabaseTransaction> {
  async list(tx: DatabaseTransaction, scope: EstablishmentScope): Promise<EstablishmentRow[]> {
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      ORDER BY is_head_office DESC, name, cnpj`);
    return (result.rows as DbRow[]).map(toRow);
  }

  async find(tx: DatabaseTransaction, scope: EstablishmentScope, id: string): Promise<EstablishmentRow | null> {
    if (!isEstablishmentId(id)) return null;
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid`);
    const row = result.rows[0] as DbRow | undefined;
    return row ? toRow(row) : null;
  }

  async insert(tx: DatabaseTransaction, scope: EstablishmentScope, id: string, values: EstablishmentNewRow, actorId: string): Promise<EstablishmentRow> {
    const result = await tx.execute(sql`
      INSERT INTO public.company_establishments (id, tenant_id, company_id, is_head_office, name, cnpj, state_registration, state_registration_uf,
        municipal_registration, city_ibge, uf, street, address_number, district, postal_code, complement, time_zone, active, create_request_sha256,
        created_by, updated_by)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.isHeadOffice}, ${values.name}, ${values.cnpj}, ${values.stateRegistration},
        ${values.stateRegistrationUf}, ${values.municipalRegistration}, ${values.cityIbge}, ${values.uf}, ${values.street}, ${values.addressNumber},
        ${values.district}, ${values.postalCode}, ${values.complement}, ${values.timeZone}, ${values.active}, ${values.createRequestSha256},
        ${actorId}, ${actorId})
      RETURNING id::text AS id`);
    const created = result.rows[0] as { id: string } | undefined;
    const row = created ? await this.find(tx, scope, created.id) : null;
    if (!row) throw new Error('ESTABLISHMENT_INSERT_NOT_VISIBLE');
    return row;
  }

  async update(tx: DatabaseTransaction, scope: EstablishmentScope, id: string, values: Partial<EstablishmentEditable>, actorId: string): Promise<EstablishmentRow> {
    const assignments: SQL[] = [];
    for (const [field, column] of Object.entries(COLUMNS) as Array<[keyof EstablishmentEditable, string]>) {
      if (values[field] === undefined) continue;
      assignments.push(sql`${sql.identifier(column)} = ${values[field]}`);
    }
    assignments.push(sql`updated_by = ${actorId}`);
    const result = await tx.execute(sql`
      UPDATE public.company_establishments SET ${sql.join(assignments, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
      RETURNING id::text AS id`);
    if (result.rows.length === 0) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
    const row = await this.find(tx, scope, id);
    if (!row) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
    return row;
  }

  async lockCompany(tx: DatabaseTransaction, scope: EstablishmentScope): Promise<void> {
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`dz23:company_establishments:${scope.tenantId}:${scope.companyId}`}))`);
  }

  companyTimeZone(tx: DatabaseTransaction, scope: EstablishmentScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }
}

export class PostgresFiscalDocumentsCounter implements FiscalDocumentsCounter<DatabaseTransaction> {
  async countIssued(tx: DatabaseTransaction, scope: EstablishmentScope, establishment: Pick<EstablishmentRow, 'id' | 'isHeadOffice'>): Promise<number> {
    // Até a D4 ligar a nota ao estabelecimento, toda nota antiga da empresa saiu com o CNPJ da empresa (= matriz).
    if (!establishment.isHeadOffice) return 0;
    const result = await tx.execute(sql`
      SELECT count(*)::int AS issued FROM public.fiscal_documents
       WHERE tenant_id::text = ${scope.tenantId} AND company_id::text = ${scope.companyId}`);
    return Number((result.rows[0] as { issued?: number } | undefined)?.issued ?? 0);
  }
}

/**
 * Fuso do estabelecimento, lido na transação de quem chama (RLS da empresa). Para o código novo da F4 (data do fato
 * gerador no fuso do estabelecimento, ADR-0004 §2.1). Sem linha visível → ESTABLISHMENT_NOT_FOUND (falha fechada: nunca
 * cai no fuso da empresa em silêncio).
 */
export async function readEstablishmentTimeZone(tx: DatabaseTransaction, scope: EstablishmentScope, establishmentId: string): Promise<string> {
  if (!isEstablishmentId(establishmentId)) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
  const result = await tx.execute(sql`
    SELECT time_zone FROM public.company_establishments
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${establishmentId.toLowerCase()}::uuid`);
  const row = result.rows[0] as { time_zone?: unknown } | undefined;
  if (!row) throw new EstablishmentError('ESTABLISHMENT_NOT_FOUND');
  return checkedTimeZone(row.time_zone);
}

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Record<string, EstablishmentError['code']> = {
  company_establishments_cnpj_key: 'ESTABLISHMENT_CNPJ_DUPLICATE',
  company_establishments_head_office_key: 'ESTABLISHMENT_HEAD_OFFICE_EXISTS',
  company_establishments_cnpj_check: 'ESTABLISHMENT_CNPJ_INVALID',
  company_establishments_time_zone_check: 'ESTABLISHMENT_TIME_ZONE_INVALID',
  company_establishments_head_office_active_check: 'ESTABLISHMENT_HEAD_OFFICE_INACTIVE',
  company_establishments_state_registration_check: 'ESTABLISHMENT_STATE_REGISTRATION_INVALID',
};

/** Recusa do banco → erro do domínio (código estável); o resto passa como veio. */
export function translateEstablishmentError(error: unknown): unknown {
  if (error instanceof EstablishmentError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new EstablishmentError(CONSTRAINT_ERRORS[failure.constraint]!);
  if (failure.code === '23514' && failure.constraint?.startsWith('company_establishments_')) return new EstablishmentError('ESTABLISHMENT_INVALID');
  if (failure.hint === 'DZ23_ESTABLISHMENT_KEY_IMMUTABLE') return new EstablishmentError('ESTABLISHMENT_KEY_IMMUTABLE');
  return error;
}
