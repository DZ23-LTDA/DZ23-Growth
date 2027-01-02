import { sql } from 'drizzle-orm';

import { DrizzlePartiesRepository } from '../../parties/parties.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InMemoryFinancePartyReader } from '../../finance/ledger/ledger.service.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ReachableParty } from '../../parties/party-reach.js';
import type { PartyRole } from '../../parties/parties.types.js';

/**
 * F3-D6: repositório do DDA (migração 20261203001500): os boletos que o parceiro listou contra a empresa e a
 * decisão sobre cada um (lançar, vincular, ignorar). Roda na transação de quem chama (já no escopo da
 * empresa: `withTenantScope`); toda leitura filtra pela empresa e o RLS confere de novo. O banco repete as
 * regras do serviço (gatilho da 001500): só entra 'novo', dados do boleto imutáveis, transições conferidas,
 * linha inválida não liga, parcela ligada a pagar com o mesmo valor aberto, uma parcela para um boleto só.
 *
 * Também aqui o diretório de FORNECEDORES do DDA (achar pelo documento, criar quando não existe): no banco,
 * sobre `parties` (F2) com o repositório de pessoas da F2; em memória, um mapa que alimenta o leitor de
 * pessoas do razão em memória (o título a pagar aceita a pessoa criada).
 */
export const DDA_STATUSES = ['novo', 'lancado', 'vinculado', 'ignorado', 'pago'] as const;
export type DdaStatus = (typeof DDA_STATUSES)[number];

export interface DdaBoletoRow {
  id: string;
  provider: string;
  providerBoletoId: string;
  beneficiaryName: string;
  beneficiaryDocument: string;
  amountCents: number;
  dueDate: string;
  linhaDigitavel: string;
  linhaValida: boolean;
  warning: string | null;
  status: DdaStatus;
  installmentId: string | null;
  partyId: string | null;
  ignoreReason: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
  firstSeenAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
}

export interface NewDdaBoleto {
  id: string;
  provider: string;
  providerBoletoId: string;
  beneficiaryName: string;
  beneficiaryDocument: string;
  amountCents: number;
  dueDate: string;
  linhaDigitavel: string;
  linhaValida: boolean;
  warning: string | null;
  createdBy: string;
}

/** Decisão sobre um boleto 'novo' (lançar, vincular, ignorar) ou a marca de pago de um ligado. */
export type DdaPatch =
  | { status: 'lancado' | 'vinculado'; installmentId: string; partyId: string | null; decidedBy: string }
  | { status: 'ignorado'; ignoreReason: string; decidedBy: string }
  | { status: 'pago'; updatedBy: string };

export interface DdaListFilter {
  status?: DdaStatus;
  page: number;
  pageSize: number;
}

export type DdaRepositoryErrorCode = 'installment_conflict';

export class DdaRepositoryError extends Error {
  constructor(readonly code: DdaRepositoryErrorCode) {
    super(code);
    this.name = 'DdaRepositoryError';
  }
}

export interface DdaRepository<Tx = unknown> {
  /** Guarda o boleto se ainda não existe (mesmo parceiro + id do boleto na empresa). `true` = era novo. */
  insertIfNew(tx: Tx, scope: FinanceScope, row: NewDdaBoleto): Promise<boolean>;
  find(tx: Tx, scope: FinanceScope, id: string, options?: { lock?: boolean }): Promise<DdaBoletoRow | null>;
  findByInstallment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<DdaBoletoRow | null>;
  /** Das parcelas pedidas, as que já têm boleto ligado. */
  linkedInstallments(tx: Tx, scope: FinanceScope, installmentIds: readonly string[]): Promise<Set<string>>;
  list(tx: Tx, scope: FinanceScope, filter: DdaListFilter): Promise<{ items: DdaBoletoRow[]; total: number }>;
  /** Boletos ligados (lançados ou vinculados) ainda não marcados como pagos. */
  listLinkedUnpaid(tx: Tx, scope: FinanceScope, limit: number): Promise<DdaBoletoRow[]>;
  /** Compare-and-set: só muda se a situação ainda for `from` (senão `null`). Parcela já ligada a outro → `installment_conflict`. */
  update(tx: Tx, scope: FinanceScope, id: string, from: DdaStatus, patch: DdaPatch): Promise<DdaBoletoRow | null>;
}

export interface DdaSupplier extends ReachableParty {
  id: string;
  name: string;
  /** Documento canônico (só letras e dígitos, maiúsculas) ou `null`. */
  document: string | null;
}

export interface DdaSupplierDirectory<Tx = unknown> {
  findByDocument(tx: Tx, scope: FinanceScope, document: string): Promise<DdaSupplier | null>;
  /** A mesma escolha de `findByDocument`, para vários documentos de uma vez. */
  findByDocuments(tx: Tx, scope: FinanceScope, documents: readonly string[]): Promise<Map<string, DdaSupplier>>;
  findById(tx: Tx, scope: FinanceScope, id: string): Promise<DdaSupplier | null>;
  /** Cria o fornecedor (pessoa jurídica pelo CNPJ, física pelo CPF) com o id informado (idempotente por HKDF). */
  create(tx: Tx, scope: FinanceScope, input: { id: string; name: string; document: string }, actorId: string): Promise<DdaSupplier>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isDdaUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const lower = (value: string) => value.toLowerCase();

type PgErrorLike = { code?: string; constraint?: string; hint?: string; cause?: PgErrorLike };

export function ddaPgErrorOf(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

/** Documento de pessoa (CPF 11 dígitos ou CNPJ 14, alfanumérico) → tipo; `null` se fora do formato. */
export function documentKindOf(document: string): 'cpf' | 'cnpj' | null {
  if (/^[0-9]{11}$/u.test(document)) return 'cpf';
  if (/^[0-9A-Z]{12}[0-9]{2}$/u.test(document)) return 'cnpj';
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Memória (app de teste)
 * ---------------------------------------------------------------------------------------------- */

const keyOf = (scope: FinanceScope, id: string) => `${scope.tenantId}\u0000${scope.companyId}\u0000${lower(id)}`;
type Stored = DdaBoletoRow & { scope: FinanceScope };

/** Mesmas regras do banco que o serviço não confere antes: único por parceiro+id, uma parcela por boleto, compare-and-set. */
export class InMemoryDdaRepository implements DdaRepository<unknown> {
  private readonly rows = new Map<string, Stored>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private same(scope: FinanceScope, row: Stored): boolean {
    return row.scope.tenantId === scope.tenantId && row.scope.companyId === scope.companyId;
  }

  private copy(row: Stored): DdaBoletoRow {
    const { scope: _scope, ...rest } = row;
    return { ...rest };
  }

  /** Para o teste: quantos boletos a empresa guardou. */
  count(scope: FinanceScope): number {
    return [...this.rows.values()].filter((row) => this.same(scope, row)).length;
  }

  async insertIfNew(_tx: unknown, scope: FinanceScope, row: NewDdaBoleto): Promise<boolean> {
    const duplicate = [...this.rows.values()].some((stored) => this.same(scope, stored)
      && stored.provider === row.provider && stored.providerBoletoId === row.providerBoletoId);
    if (duplicate || this.rows.has(keyOf(scope, row.id))) return false;
    const at = this.now().toISOString();
    this.rows.set(keyOf(scope, row.id), {
      scope, id: lower(row.id), provider: row.provider, providerBoletoId: row.providerBoletoId, beneficiaryName: row.beneficiaryName,
      beneficiaryDocument: row.beneficiaryDocument, amountCents: row.amountCents, dueDate: row.dueDate, linhaDigitavel: row.linhaDigitavel,
      linhaValida: row.linhaValida, warning: row.warning, status: 'novo', installmentId: null, partyId: null, ignoreReason: null,
      decidedAt: null, decidedBy: null, firstSeenAt: at, updatedAt: at, createdBy: row.createdBy, updatedBy: null,
    });
    return true;
  }

  async find(_tx: unknown, scope: FinanceScope, id: string): Promise<DdaBoletoRow | null> {
    if (!isDdaUuid(id)) return null;
    const row = this.rows.get(keyOf(scope, id));
    return row ? this.copy(row) : null;
  }

  async findByInstallment(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<DdaBoletoRow | null> {
    const row = [...this.rows.values()].find((stored) => this.same(scope, stored) && stored.installmentId === lower(installmentId));
    return row ? this.copy(row) : null;
  }

  async linkedInstallments(_tx: unknown, scope: FinanceScope, installmentIds: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(installmentIds.map(lower));
    return new Set([...this.rows.values()].flatMap((row) => (this.same(scope, row) && row.installmentId !== null && wanted.has(row.installmentId) ? [row.installmentId] : [])));
  }

  async list(_tx: unknown, scope: FinanceScope, filter: DdaListFilter): Promise<{ items: DdaBoletoRow[]; total: number }> {
    const matches = [...this.rows.values()]
      .filter((row) => this.same(scope, row) && (filter.status === undefined || row.status === filter.status))
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.id.localeCompare(b.id));
    return { items: matches.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize).map((row) => this.copy(row)), total: matches.length };
  }

  async listLinkedUnpaid(_tx: unknown, scope: FinanceScope, limit: number): Promise<DdaBoletoRow[]> {
    return [...this.rows.values()].filter((row) => this.same(scope, row) && (row.status === 'lancado' || row.status === 'vinculado'))
      .slice(0, limit).map((row) => this.copy(row));
  }

  async update(_tx: unknown, scope: FinanceScope, id: string, from: DdaStatus, patch: DdaPatch): Promise<DdaBoletoRow | null> {
    const row = this.rows.get(keyOf(scope, id));
    if (!row || row.status !== from) return null;
    const at = this.now().toISOString();
    if (patch.status === 'pago') {
      Object.assign(row, { status: 'pago', updatedBy: patch.updatedBy, updatedAt: at });
    } else if (patch.status === 'ignorado') {
      Object.assign(row, { status: 'ignorado', ignoreReason: patch.ignoreReason, decidedAt: at, decidedBy: patch.decidedBy, updatedBy: patch.decidedBy, updatedAt: at });
    } else {
      if ([...this.rows.values()].some((other) => this.same(scope, other) && other.id !== row.id && other.installmentId === lower(patch.installmentId))) {
        throw new DdaRepositoryError('installment_conflict');
      }
      Object.assign(row, { status: patch.status, installmentId: lower(patch.installmentId), partyId: patch.partyId === null ? null : lower(patch.partyId),
        decidedAt: at, decidedBy: patch.decidedBy, updatedBy: patch.decidedBy, updatedAt: at });
    }
    return this.copy(row);
  }
}

/** Fornecedores em memória; cada um criado aqui entra também no leitor de pessoas do razão em memória. */
export class InMemoryDdaSupplierDirectory implements DdaSupplierDirectory<unknown> {
  private readonly suppliers = new Map<string, DdaSupplier & { scope: FinanceScope }>();

  constructor(private readonly partyReader?: InMemoryFinancePartyReader) {}

  /** Para o teste: fornecedor que já existia antes do DDA. */
  add(scope: FinanceScope, supplier: DdaSupplier): void {
    this.suppliers.set(keyOf(scope, supplier.id), { ...supplier, id: lower(supplier.id), scope });
    const kind = supplier.document ? documentKindOf(supplier.document) : null;
    this.partyReader?.add(scope, { id: supplier.id, kind: kind === 'cpf' ? 'pf' : 'pj', documentKind: kind });
  }

  async findByDocument(_tx: unknown, scope: FinanceScope, document: string): Promise<DdaSupplier | null> {
    const found = [...this.suppliers.values()].find((row) => row.scope.tenantId === scope.tenantId && row.scope.companyId === scope.companyId
      && row.document === document);
    return found ? { id: found.id, name: found.name, document: found.document } : null;
  }

  async findByDocuments(tx: unknown, scope: FinanceScope, documents: readonly string[]): Promise<Map<string, DdaSupplier>> {
    const found = new Map<string, DdaSupplier>();
    for (const document of documents) {
      const supplier = await this.findByDocument(tx, scope, document);
      if (supplier) found.set(document, supplier);
    }
    return found;
  }

  async findById(_tx: unknown, scope: FinanceScope, id: string): Promise<DdaSupplier | null> {
    const found = this.suppliers.get(keyOf(scope, id));
    return found ? { id: found.id, name: found.name, document: found.document, ...(found.roles ? { roles: found.roles } : {}), ...(found.ownerId ? { ownerId: found.ownerId } : {}) } : null;
  }

  async create(_tx: unknown, scope: FinanceScope, input: { id: string; name: string; document: string }): Promise<DdaSupplier> {
    const existing = await this.findByDocument(undefined, scope, input.document);
    if (existing) return existing;
    this.add(scope, { id: input.id, name: input.name, document: input.document });
    return { id: lower(input.id), name: input.name, document: input.document };
  }
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type DbRow = {
  id: string; provider: string; provider_boleto_id: string; beneficiary_name: string; beneficiary_document: string; amount_cents: string | number;
  due_date: string; linha_digitavel: string; linha_valida: boolean; warning: string | null; status: DdaStatus; installment_id: string | null;
  party_id: string | null; ignore_reason: string | null; decided_at: string | Date | null; decided_by: string | null; first_seen_at: string | Date;
  updated_at: string | Date; created_by: string; updated_by: string | null;
};

const COLUMNS = sql.raw(`b.id::text AS id, b.provider, b.provider_boleto_id, b.beneficiary_name, b.beneficiary_document, b.amount_cents,
  b.due_date::text AS due_date, b.linha_digitavel, b.linha_valida, b.warning, b.status, b.installment_id::text AS installment_id,
  b.party_id::text AS party_id, b.ignore_reason, b.decided_at, b.decided_by, b.first_seen_at, b.updated_at, b.created_by, b.updated_by`);

const iso = (value: string | Date | null): string | null => (value === null ? null : value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function toRow(row: DbRow): DdaBoletoRow {
  return {
    id: row.id, provider: row.provider, providerBoletoId: row.provider_boleto_id, beneficiaryName: row.beneficiary_name,
    beneficiaryDocument: row.beneficiary_document, amountCents: Number(row.amount_cents), dueDate: row.due_date, linhaDigitavel: row.linha_digitavel,
    linhaValida: row.linha_valida, warning: row.warning, status: row.status, installmentId: row.installment_id, partyId: row.party_id,
    ignoreReason: row.ignore_reason, decidedAt: iso(row.decided_at), decidedBy: row.decided_by, firstSeenAt: iso(row.first_seen_at)!,
    updatedAt: iso(row.updated_at)!, createdBy: row.created_by, updatedBy: row.updated_by,
  };
}

export class DrizzleDdaRepository implements DdaRepository<DatabaseTransaction> {
  async insertIfNew(tx: DatabaseTransaction, scope: FinanceScope, row: NewDdaBoleto): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.fin_dda_boletos (id, tenant_id, company_id, provider, provider_boleto_id, beneficiary_name, beneficiary_document, amount_cents,
                                          due_date, linha_digitavel, linha_valida, warning, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.provider}, ${row.providerBoletoId}, ${row.beneficiaryName}, ${row.beneficiaryDocument},
              ${row.amountCents}, ${row.dueDate}::date, ${row.linhaDigitavel}, ${row.linhaValida}, ${row.warning}, ${row.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id
    `);
    return result.rows.length > 0;
  }

  async find(tx: DatabaseTransaction, scope: FinanceScope, id: string, options: { lock?: boolean } = {}): Promise<DdaBoletoRow | null> {
    if (!isDdaUuid(id)) return null;
    const rows = (await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_dda_boletos AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${id}::uuid
       ${options.lock ? sql`FOR UPDATE` : sql``}
    `)).rows as DbRow[];
    return rows[0] ? toRow(rows[0]) : null;
  }

  async findByInstallment(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string): Promise<DdaBoletoRow | null> {
    if (!isDdaUuid(installmentId)) return null;
    const rows = (await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_dda_boletos AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.installment_id = ${installmentId}::uuid
    `)).rows as DbRow[];
    return rows[0] ? toRow(rows[0]) : null;
  }

  async linkedInstallments(tx: DatabaseTransaction, scope: FinanceScope, installmentIds: readonly string[]): Promise<Set<string>> {
    const ids = installmentIds.filter(isDdaUuid);
    if (ids.length === 0) return new Set();
    const rows = (await tx.execute(sql`
      SELECT b.installment_id::text AS installment_id FROM public.fin_dda_boletos AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId}
         AND b.installment_id = ANY (pg_catalog.string_to_array(${ids.join(',')}, ',')::uuid[])
    `)).rows as Array<{ installment_id: string }>;
    return new Set(rows.map((row) => row.installment_id));
  }

  async list(tx: DatabaseTransaction, scope: FinanceScope, filter: DdaListFilter): Promise<{ items: DdaBoletoRow[]; total: number }> {
    const where = sql.join([
      sql`b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId}`,
      ...(filter.status ? [sql`b.status = ${filter.status}`] : []),
    ], sql` AND `);
    const total = (await tx.execute(sql`SELECT pg_catalog.count(*)::int AS total FROM public.fin_dda_boletos AS b WHERE ${where}`)).rows as Array<{ total: number }>;
    const rows = (await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_dda_boletos AS b
       WHERE ${where}
       ORDER BY b.due_date, b.id
       LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}
    `)).rows as DbRow[];
    return { items: rows.map(toRow), total: Number(total[0]?.total ?? 0) };
  }

  async listLinkedUnpaid(tx: DatabaseTransaction, scope: FinanceScope, limit: number): Promise<DdaBoletoRow[]> {
    const rows = (await tx.execute(sql`
      SELECT ${COLUMNS} FROM public.fin_dda_boletos AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.status IN ('lancado', 'vinculado')
       ORDER BY b.due_date, b.id
       LIMIT ${limit}
    `)).rows as DbRow[];
    return rows.map(toRow);
  }

  async update(tx: DatabaseTransaction, scope: FinanceScope, id: string, from: DdaStatus, patch: DdaPatch): Promise<DdaBoletoRow | null> {
    const set = patch.status === 'pago'
      ? sql`status = 'pago', updated_by = ${patch.updatedBy}`
      : patch.status === 'ignorado'
        ? sql`status = 'ignorado', ignore_reason = ${patch.ignoreReason}, decided_at = pg_catalog.now(), decided_by = ${patch.decidedBy}, updated_by = ${patch.decidedBy}`
        : sql`status = ${patch.status}, installment_id = ${patch.installmentId}::uuid, party_id = ${patch.partyId}::uuid, decided_at = pg_catalog.now(),
              decided_by = ${patch.decidedBy}, updated_by = ${patch.decidedBy}`;
    try {
      // Ponto de salvamento: a recusa do índice único não estraga a transação de quem chama.
      const rows = (await tx.transaction((inner) => inner.execute(sql`
        UPDATE public.fin_dda_boletos AS b SET ${set}
         WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${id}::uuid AND b.status = ${from}
        RETURNING ${COLUMNS}
      `))).rows as DbRow[];
      return rows[0] ? toRow(rows[0]) : null;
    } catch (error) {
      const failure = ddaPgErrorOf(error);
      if (failure?.code === '23505' && failure.constraint === 'fin_dda_boletos_installment_key') throw new DdaRepositoryError('installment_conflict');
      throw error;
    }
  }
}

/** Fornecedores no banco: busca em `parties` (viva, não anonimizada) e cria pelo repositório de pessoas da F2. */
export class PostgresDdaSupplierDirectory implements DdaSupplierDirectory<DatabaseTransaction> {
  private readonly parties: DrizzlePartiesRepository;

  constructor(database: DatabaseService) {
    this.parties = new DrizzlePartiesRepository(database);
  }

  async findByDocument(tx: DatabaseTransaction, scope: FinanceScope, document: string): Promise<DdaSupplier | null> {
    return (await this.findByDocuments(tx, scope, [document])).get(document) ?? null;
  }

  async findByDocuments(tx: DatabaseTransaction, scope: FinanceScope, documents: readonly string[]): Promise<Map<string, DdaSupplier>> {
    const wanted = [...new Set(documents.filter((document) => documentKindOf(document)))];
    if (wanted.length === 0) return new Map();
    const rows = (await tx.execute(sql`
      SELECT DISTINCT ON (party.document_value) party.id::text AS id, party.name, party.document_value
        FROM public.parties AS party
       WHERE party.tenant_id = ${scope.tenantId} AND party.company_id = ${scope.companyId}
         AND party.document_value = ANY (pg_catalog.string_to_array(${wanted.join(',')}, ','))
         AND party.deleted_at IS NULL AND party.anonymized_at IS NULL
       ORDER BY party.document_value, party.created_at, party.id
    `)).rows as Array<{ id: string; name: string; document_value: string }>;
    return new Map(rows.map((row) => [row.document_value, { id: row.id, name: row.name, document: row.document_value }]));
  }

  async findById(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<DdaSupplier | null> {
    if (!isDdaUuid(id)) return null;
    const rows = (await tx.execute(sql`
      SELECT party.id::text AS id, party.name, party.document_value, party.roles, party.owner_id
        FROM public.parties AS party
       WHERE party.tenant_id = ${scope.tenantId} AND party.company_id = ${scope.companyId} AND party.id = ${id}::uuid AND party.deleted_at IS NULL
         -- F3-FIX5: titular anonimizado (LGPD) não vira fornecedor de título novo.
         AND party.anonymized_at IS NULL
       LIMIT 1
    `)).rows as Array<{ id: string; name: string; document_value: string | null; roles: PartyRole[]; owner_id: string }>;
    return rows[0] ? { id: rows[0].id, name: rows[0].name, document: rows[0].document_value, roles: rows[0].roles, ownerId: rows[0].owner_id } : null;
  }

  async create(tx: DatabaseTransaction, scope: FinanceScope, input: { id: string; name: string; document: string }, actorId: string): Promise<DdaSupplier> {
    const kind = documentKindOf(input.document);
    if (!kind) throw new Error('DDA_SUPPLIER_DOCUMENT_INVALID');
    const party = await this.parties.create(tx, scope, {
      id: input.id, kind: kind === 'cpf' ? 'pf' : 'pj', roles: ['supplier'], name: input.name, document: { kind, value: input.document },
      notes: 'Fornecedor criado a partir de um boleto do DDA (F3-D6).',
    }, actorId);
    return { id: party.id, name: party.name, document: party.document?.value ?? null };
  }
}
