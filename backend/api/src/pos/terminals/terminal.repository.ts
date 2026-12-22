import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { TERMINAL_LOCATION_MESSAGES, TerminalError } from './terminal.types.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/index.js';
import type { TerminalEditable, TerminalNewRow, TerminalRow, TerminalScope } from './terminal.types.js';

/**
 * F5-D1: gravação dos terminais (`public.pos_terminals`, migração 20261213000300). Leituras e escritas rodam na transação
 * de quem chama, já no escopo da empresa (`withTenantScope`, dz23_app com RLS da empresa e das unidades da sessão). O banco
 * confere de novo código, unidade, estabelecimento e a reserva dos códigos do "Caixa 1"; o gatilho trava unidade e código.
 */
export interface TerminalRepository<Tx> {
  /** Ordem total: sem unidade primeiro, depois unidade, código e id. */
  list(tx: Tx, scope: TerminalScope): Promise<TerminalRow[]>;
  find(tx: Tx, scope: TerminalScope, id: string): Promise<TerminalRow | null>;
  /** Mesma leitura com `FOR UPDATE` (alteração sem corrida). */
  lock(tx: Tx, scope: TerminalScope, id: string): Promise<TerminalRow | null>;
  insert(tx: Tx, scope: TerminalScope, id: string, values: TerminalNewRow, actorId: string): Promise<TerminalRow>;
  update(tx: Tx, scope: TerminalScope, id: string, values: Partial<TerminalEditable>, actorId: string): Promise<TerminalRow>;
  /** Turno aberto ou em fechamento neste terminal. */
  hasOpenShift(tx: Tx, scope: TerminalScope, terminalId: string): Promise<boolean>;
  businessUnitExists(tx: Tx, scope: TerminalScope, businessUnitId: string): Promise<boolean>;
  establishmentActive(tx: Tx, scope: TerminalScope, establishmentId: string): Promise<boolean>;
  /** FIX-O10A (M-01): unidade e situação do depósito da empresa (`null`: não existe nesta empresa). */
  location(tx: Tx, scope: TerminalScope, locationId: string): Promise<TerminalLocation | null>;
}

/** O que o terminal precisa saber do depósito padrão (FIX-O10A, M-01). */
export type TerminalLocation = { businessUnitId: string | null; active: boolean };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** UUID (8-4-4-4-12) — de terminal, depósito, unidade ou estabelecimento (JUNCAO-O11, triagem O10 T11: o nome diz o que confere). */
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export const isTerminalId = isUuid;

const COLUMNS: Record<keyof TerminalEditable, string> = {
  name: 'name',
  establishmentId: 'establishment_id',
  defaultLocationId: 'default_location_id',
  active: 'active',
};

const SELECT = sql`SELECT id::text AS id, tenant_id, company_id, business_unit_id::text AS business_unit_id, establishment_id::text AS establishment_id,
  name, code, default_location_id::text AS default_location_id, active, is_legacy_default, create_request_sha256, created_at, updated_at, created_by,
  updated_by FROM public.pos_terminals`;

type DbRow = {
  id: string; tenant_id: string; company_id: string; business_unit_id: string | null; establishment_id: string | null; name: string; code: string;
  default_location_id: string | null; active: boolean; is_legacy_default: boolean; create_request_sha256: string | null; created_at: Date | string;
  updated_at: Date | string; created_by: string; updated_by: string | null;
};

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();

function toRow(row: DbRow): TerminalRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, businessUnitId: row.business_unit_id, establishmentId: row.establishment_id,
    name: row.name, code: row.code, defaultLocationId: row.default_location_id, active: row.active, isLegacyDefault: row.is_legacy_default,
    createRequestSha256: row.create_request_sha256, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), createdBy: row.created_by,
    updatedBy: row.updated_by,
  };
}

export class PostgresTerminalRepository implements TerminalRepository<DatabaseTransaction> {
  async list(tx: DatabaseTransaction, scope: TerminalScope): Promise<TerminalRow[]> {
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
      ORDER BY business_unit_id NULLS FIRST, code, id`);
    return (result.rows as DbRow[]).map(toRow);
  }

  find(tx: DatabaseTransaction, scope: TerminalScope, id: string): Promise<TerminalRow | null> {
    return this.read(tx, scope, id, sql``);
  }

  lock(tx: DatabaseTransaction, scope: TerminalScope, id: string): Promise<TerminalRow | null> {
    return this.read(tx, scope, id, sql` FOR UPDATE`);
  }

  async insert(tx: DatabaseTransaction, scope: TerminalScope, id: string, values: TerminalNewRow, actorId: string): Promise<TerminalRow> {
    await tx.execute(sql`
      INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, establishment_id, name, code, default_location_id,
        create_request_sha256, created_by, updated_by)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${values.businessUnitId}::uuid, ${values.establishmentId}::uuid, ${values.name},
        ${values.code}, ${values.defaultLocationId}::uuid, ${values.createRequestSha256}, ${actorId}, ${actorId})`);
    const row = await this.find(tx, scope, id);
    if (!row) throw new Error('POS_TERMINAL_INSERT_NOT_VISIBLE');
    return row;
  }

  async update(tx: DatabaseTransaction, scope: TerminalScope, id: string, values: Partial<TerminalEditable>, actorId: string): Promise<TerminalRow> {
    const assignments: SQL[] = [];
    for (const [field, column] of Object.entries(COLUMNS) as Array<[keyof TerminalEditable, string]>) {
      if (values[field] === undefined) continue;
      const value = values[field];
      assignments.push(field === 'establishmentId' || field === 'defaultLocationId'
        ? sql`${sql.identifier(column)} = ${value}::uuid`
        : sql`${sql.identifier(column)} = ${value}`);
    }
    assignments.push(sql`updated_by = ${actorId}`);
    const result = await tx.execute(sql`
      UPDATE public.pos_terminals SET ${sql.join(assignments, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
      RETURNING id::text AS id`);
    if (result.rows.length === 0) throw new TerminalError('POS_TERMINAL_NOT_FOUND');
    const row = await this.find(tx, scope, id);
    if (!row) throw new TerminalError('POS_TERMINAL_NOT_FOUND');
    return row;
  }

  async hasOpenShift(tx: DatabaseTransaction, scope: TerminalScope, terminalId: string): Promise<boolean> {
    const result = await tx.execute(sql`
      SELECT 1 AS found FROM public.pos_cash_registers
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND terminal_id = ${terminalId}::uuid
         AND status IN ('aberto', 'fechando') AND deleted_at IS NULL
       LIMIT 1`);
    return result.rows.length > 0;
  }

  async businessUnitExists(tx: DatabaseTransaction, scope: TerminalScope, businessUnitId: string): Promise<boolean> {
    if (!isUuid(businessUnitId)) return false;
    const result = await tx.execute(sql`
      SELECT 1 AS found FROM public.business_units
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${businessUnitId.toLowerCase()}::uuid`);
    return result.rows.length > 0;
  }

  async establishmentActive(tx: DatabaseTransaction, scope: TerminalScope, establishmentId: string): Promise<boolean> {
    if (!isUuid(establishmentId)) return false;
    const result = await tx.execute(sql`
      SELECT 1 AS found FROM public.company_establishments
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${establishmentId.toLowerCase()}::uuid AND active`);
    return result.rows.length > 0;
  }

  async location(tx: DatabaseTransaction, scope: TerminalScope, locationId: string): Promise<TerminalLocation | null> {
    if (!isUuid(locationId)) return null;
    const result = await tx.execute(sql`
      SELECT business_unit_id::text AS business_unit_id, active FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${locationId.toLowerCase()}::uuid`);
    const row = result.rows[0] as { business_unit_id: string | null; active: boolean } | undefined;
    return row ? { businessUnitId: row.business_unit_id, active: row.active } : null;
  }

  private async read(tx: DatabaseTransaction, scope: TerminalScope, id: string, suffix: SQL): Promise<TerminalRow | null> {
    if (!isTerminalId(id)) return null;
    const result = await tx.execute(sql`${SELECT}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id.toLowerCase()}::uuid${suffix}`);
    const row = result.rows[0] as DbRow | undefined;
    return row ? toRow(row) : null;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste sem banco): repete as recusas do banco com os mesmos códigos.
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryTerminalOptions = { now?: () => Date };

/** Linha semeada direto (como a migração e o gatilho do turno fazem). */
export type TerminalSeed = Partial<Omit<TerminalRow, 'tenantId' | 'companyId'>> & Pick<TerminalRow, 'name' | 'code'>;

const key = (scope: Pick<TerminalScope, 'tenantId' | 'companyId'>) => `${scope.tenantId}\u0000${scope.companyId}`;

export class InMemoryTerminalRepository implements TerminalRepository<unknown> {
  private readonly rows = new Map<string, TerminalRow>();
  private readonly openShifts = new Set<string>();
  private readonly units = new Set<string>();
  private readonly establishments = new Map<string, boolean>();
  private readonly locations = new Map<string, TerminalLocation>();
  private readonly now: () => Date;

  constructor(options: InMemoryTerminalOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async list(_tx: unknown, scope: TerminalScope): Promise<TerminalRow[]> {
    return [...this.rows.values()]
      .filter((row) => key(row) === key(scope) && this.visible(row, scope))
      .sort((a, b) => compareNullsFirst(a.businessUnitId, b.businessUnitId) || compareText(a.code, b.code) || compareText(a.id, b.id))
      .map((row) => ({ ...row }));
  }

  async find(_tx: unknown, scope: TerminalScope, id: string): Promise<TerminalRow | null> {
    if (!isTerminalId(id)) return null;
    const row = this.rows.get(id.toLowerCase());
    return row && key(row) === key(scope) && this.visible(row, scope) ? { ...row } : null;
  }

  lock(tx: unknown, scope: TerminalScope, id: string): Promise<TerminalRow | null> {
    return this.find(tx, scope, id);
  }

  async insert(_tx: unknown, scope: TerminalScope, id: string, values: TerminalNewRow, actorId: string): Promise<TerminalRow> {
    const normalizedId = id.toLowerCase();
    if (this.rows.has(normalizedId)) throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'pos_terminals_pkey' });
    if (RESERVED.test(values.code)) throw new TerminalError('POS_TERMINAL_CODE_RESERVED');
    for (const other of this.rows.values()) {
      if (key(other) === key(scope) && other.code === values.code) throw new TerminalError('POS_TERMINAL_CODE_TAKEN');
    }
    const at = this.now().toISOString();
    const row: TerminalRow = {
      ...values, id: normalizedId, tenantId: scope.tenantId, companyId: scope.companyId, active: true, isLegacyDefault: false, createdAt: at,
      updatedAt: at, createdBy: actorId, updatedBy: actorId,
    };
    this.rows.set(normalizedId, row);
    return { ...row };
  }

  async update(_tx: unknown, scope: TerminalScope, id: string, values: Partial<TerminalEditable>, actorId: string): Promise<TerminalRow> {
    const current = await this.find(undefined, scope, id);
    if (!current) throw new TerminalError('POS_TERMINAL_NOT_FOUND');
    const defined = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as Partial<TerminalEditable>;
    const next: TerminalRow = { ...current, ...defined, updatedAt: this.now().toISOString(), updatedBy: actorId };
    this.rows.set(current.id, next);
    return { ...next };
  }

  async hasOpenShift(_tx: unknown, scope: TerminalScope, terminalId: string): Promise<boolean> {
    return this.openShifts.has(`${key(scope)}\u0000${terminalId.toLowerCase()}`);
  }

  async businessUnitExists(_tx: unknown, scope: TerminalScope, businessUnitId: string): Promise<boolean> {
    return this.units.has(`${key(scope)}\u0000${businessUnitId.toLowerCase()}`)
      && (scope.businessUnitIds === undefined || scope.businessUnitIds.includes(businessUnitId.toLowerCase()));
  }

  async establishmentActive(_tx: unknown, scope: TerminalScope, establishmentId: string): Promise<boolean> {
    return this.establishments.get(`${key(scope)}\u0000${establishmentId.toLowerCase()}`) === true;
  }

  async location(_tx: unknown, scope: TerminalScope, locationId: string): Promise<TerminalLocation | null> {
    const found = this.locations.get(`${key(scope)}\u0000${locationId.toLowerCase()}`);
    return found ? { ...found } : null;
  }

  /* ---------------------------------------- preparo de teste --------------------------------- */

  /** FIX-O10A (M-01): depósito da empresa (unidade e situação), como inventory_locations. */
  addLocation(scope: TerminalScope, id: string, location: TerminalLocation): void {
    this.locations.set(`${key(scope)}\u0000${id.toLowerCase()}`, { ...location });
  }

  addBusinessUnit(scope: TerminalScope, id: string): void {
    this.units.add(`${key(scope)}\u0000${id.toLowerCase()}`);
  }

  addEstablishment(scope: TerminalScope, id: string, active = true): void {
    this.establishments.set(`${key(scope)}\u0000${id.toLowerCase()}`, active);
  }

  setOpenShift(scope: TerminalScope, terminalId: string, open: boolean): void {
    const shift = `${key(scope)}\u0000${terminalId.toLowerCase()}`;
    if (open) this.openShifts.add(shift);
    else this.openShifts.delete(shift);
  }

  /** Grava direto, como a migração/gatilho (inclusive o "Caixa 1"). */
  seed(scope: TerminalScope, seed: TerminalSeed): TerminalRow {
    const id = (seed.id ?? randomUUID()).toLowerCase();
    const at = this.now().toISOString();
    const row: TerminalRow = {
      businessUnitId: null, establishmentId: null, defaultLocationId: null, active: true, isLegacyDefault: RESERVED.test(seed.code),
      createRequestSha256: null, createdAt: at, updatedAt: at, createdBy: 'system:migracao-f5-d1', updatedBy: 'system:migracao-f5-d1',
      ...seed, id, tenantId: scope.tenantId, companyId: scope.companyId,
    };
    this.rows.set(id, row);
    return { ...row };
  }

  private visible(row: TerminalRow, scope: TerminalScope): boolean {
    return row.businessUnitId === null || scope.businessUnitIds === undefined || scope.businessUnitIds.includes(row.businessUnitId);
  }
}

const RESERVED = /^CAIXA-1(-|$)/u;
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareNullsFirst = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : compareText(a, b));

/* ------------------------------------------------------------------------------------------------
 * Recusa do banco → erro do domínio (código estável); o resto passa como veio.
 * ---------------------------------------------------------------------------------------------- */

type PgErrorLike = { code?: string; constraint?: string; hint?: string; table?: string; message?: string; cause?: PgErrorLike };

function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const CONSTRAINT_ERRORS: Record<string, TerminalError['code']> = {
  pos_terminals_code_key: 'POS_TERMINAL_CODE_TAKEN',
  pos_terminals_legacy_code_check: 'POS_TERMINAL_CODE_RESERVED',
  pos_terminals_code_check: 'POS_TERMINAL_INVALID',
  pos_terminals_name_check: 'POS_TERMINAL_INVALID',
  pos_terminals_business_unit_fkey: 'POS_TERMINAL_BUSINESS_UNIT_INVALID',
  pos_terminals_establishment_fkey: 'POS_TERMINAL_ESTABLISHMENT_INVALID',
  // Junção F5 onda 1: FK composta para public.inventory_locations (depósito de outra empresa ou inexistente).
  pos_terminals_default_location_fkey: 'POS_TERMINAL_LOCATION_INVALID',
};

export function translateTerminalError(error: unknown): unknown {
  if (error instanceof TerminalError) return error;
  const failure = pgError(error);
  if (!failure) return error;
  if (failure.constraint && CONSTRAINT_ERRORS[failure.constraint]) return new TerminalError(CONSTRAINT_ERRORS[failure.constraint]!);
  if (failure.hint === 'DZ23_POS_TERMINAL_KEY_IMMUTABLE') return new TerminalError('POS_TERMINAL_KEY_IMMUTABLE');
  // FIX-O10A (M-01): o gatilho da 20261213001400 recusa depósito padrão de outra unidade (ou desativado ao escolher).
  if (failure.hint === 'DZ23_POS_TERMINAL_LOCATION_OTHER_UNIT') return new TerminalError('POS_TERMINAL_LOCATION_INVALID', TERMINAL_LOCATION_MESSAGES.otherUnit);
  if (failure.hint === 'DZ23_POS_TERMINAL_LOCATION_INACTIVE') return new TerminalError('POS_TERMINAL_LOCATION_INVALID', TERMINAL_LOCATION_MESSAGES.inactive);
  // Junção F5 onda 2 (FIX-F5-O1): desativar o "Caixa 1" do caminho antigo → 409 do domínio (o gatilho recusa com 23514).
  if (failure.hint === 'DZ23_POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN'
      || (failure.code === '23514' && failure.message === 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN')) {
    return new TerminalError('POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN');
  }
  // Unidade fora das unidades da sessão: a política de inserção recusa (RLS) — para quem grava, é unidade inválida.
  if (failure.code === '42501' && typeof failure.message === 'string' && failure.message.includes('pos_terminals')) {
    return new TerminalError('POS_TERMINAL_BUSINESS_UNIT_INVALID');
  }
  return error;
}
