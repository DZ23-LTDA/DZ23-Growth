import { and, asc, count, desc, eq, gte, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { bigint, date, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { finBankAccounts } from '../../finance/setup/setup.schema.js';
import { escapeLikePattern } from '../../search/search-text.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';

/**
 * F3-D1: tabelas da migração 20261203000400_f3_extratos.sql e o repositório do extrato (Postgres e
 * memória com o MESMO contrato). Escritas e leituras rodam na transação de quem chama, já no escopo
 * da empresa (`withTenantScope`: RLS por dz23.tenant_id/dz23.company_id). O app só insere
 * importações; lançamento só muda a situação (gatilho do banco). Dinheiro em `bigint` centavos
 * (modo `number`: o CHECK do banco limita ao inteiro seguro do JavaScript).
 */
export type StatementScope = { tenantId: string; companyId: string };
/** F3-PDF: `pdf` = extrato em PDF importado depois da conferência humana (rascunho em statement-pdf.repository.ts). */
export const STATEMENT_SOURCES = ['ofx', 'csv', 'open_finance', 'pdf'] as const;
export type StatementSource = (typeof STATEMENT_SOURCES)[number];
export const BANK_TRANSACTION_STATUSES = ['pendente', 'conciliada', 'ignorada'] as const;
export type BankTransactionStatus = (typeof BANK_TRANSACTION_STATUSES)[number];

export const finStatementImports = pgTable('fin_statement_imports', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  source: text('source').$type<StatementSource>().notNull(),
  fileName: text('file_name'),
  fileSha256: text('file_sha256'),
  periodFrom: date('period_from', { mode: 'string' }).notNull(),
  periodTo: date('period_to', { mode: 'string' }).notNull(),
  totalLines: integer('total_lines').notNull(),
  newLines: integer('new_lines').notNull(),
  duplicateLines: integer('duplicate_lines').notNull(),
  statementBalanceCents: bigint('statement_balance_cents', { mode: 'number' }),
  statementBalanceOn: date('statement_balance_on', { mode: 'string' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
});

export const finBankTransactions = pgTable('fin_bank_transactions', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  importId: uuid('import_id'),
  connectionId: uuid('connection_id'),
  postedOn: date('posted_on', { mode: 'string' }).notNull(),
  amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
  description: text('description').notNull(),
  counterpartyName: text('counterparty_name'),
  counterpartyDocument: text('counterparty_document'),
  fitid: text('fitid'),
  checkNumber: text('check_number'),
  providerTxId: text('provider_tx_id'),
  dedupeKey: text('dedupe_key').notNull(),
  balanceAfterCents: bigint('balance_after_cents', { mode: 'number' }),
  /** F3-D3: provável duplicata entre arquivo e Open Finance (a irmã, na mesma conta). */
  duplicateOf: uuid('duplicate_of'),
  status: text('status').$type<BankTransactionStatus>().notNull().default('pendente'),
  retentionUntil: date('retention_until', { mode: 'string' }),
  searchText: text('search_text'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  updatedBy: text('updated_by'),
});

/** O mínimo da conta que a importação precisa: existir na empresa, estar ativa e os dados do banco. */
export interface StatementBankAccount {
  id: string;
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  active: boolean;
}

export interface StatementImportRecord {
  id: string;
  bankAccountId: string;
  source: StatementSource;
  fileName: string | null;
  fileSha256: string | null;
  periodFrom: string;
  periodTo: string;
  totalLines: number;
  newLines: number;
  duplicateLines: number;
  statementBalanceCents: number | null;
  statementBalanceOn: string | null;
  createdAt: string;
  createdBy: string;
}

export type NewStatementImport = Omit<StatementImportRecord, 'createdAt'>;

export interface BankTransactionRecord {
  id: string;
  bankAccountId: string;
  importId: string | null;
  connectionId: string | null;
  postedOn: string;
  amountCents: number;
  description: string;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
  fitid: string | null;
  checkNumber: string | null;
  providerTxId: string | null;
  dedupeKey: string;
  balanceAfterCents: number | null;
  /** F3-D3: a irmã de outra origem (arquivo × Open Finance) com a mesma data e valor; a conciliação decide. */
  duplicateOf: string | null;
  status: BankTransactionStatus;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export type NewBankTransaction = Omit<BankTransactionRecord, 'status' | 'createdAt' | 'updatedAt'>;

/**
 * F3-D3: linha de OUTRA origem na mesma conta e data, candidata a ser a mesma transação
 * (arquivo × Open Finance). `free`: ainda não tem irmã apontando para ela nem aponta para outra.
 */
export interface TwinCandidate {
  id: string;
  postedOn: string;
  amountCents: number;
  fitid: string | null;
  providerTxId: string | null;
  free: boolean;
}

export interface PageRequest {
  page: number;
  pageSize: number;
}

export interface Page<T> {
  items: T[];
  total: number;
}

export interface BankTransactionFilter extends PageRequest {
  /** Contas que quem pede pode ver: `all` ou a lista do escopo do perfil (lista vazia → nada). */
  bankAccountIds: 'all' | readonly string[];
  status?: BankTransactionStatus | undefined;
  from?: string | undefined;
  to?: string | undefined;
  /** Texto livre: cada palavra precisa aparecer (sem acento e sem maiúscula). */
  q?: string | undefined;
}

export interface StatementsRepository<Tx = unknown> {
  /** Transação no escopo da empresa (RLS); o que falhar dentro desfaz tudo, auditoria junto. */
  transaction<T>(scope: StatementScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** A transação do Postgres (para gravar a auditoria nela); `undefined` no repositório em memória. */
  databaseTransaction(tx: Tx): DatabaseTransaction | undefined;
  findBankAccount(tx: Tx, scope: StatementScope, bankAccountId: string): Promise<StatementBankAccount | null>;
  /** Uma importação por conta de cada vez (arquivo e Open Finance): a contagem de novas fica certa. */
  lockBankAccount(tx: Tx, scope: StatementScope, bankAccountId: string): Promise<void>;
  findImportByFile(tx: Tx, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<StatementImportRecord | null>;
  existingDedupeKeys(tx: Tx, scope: StatementScope, bankAccountId: string, keys: readonly string[]): Promise<Set<string>>;
  insertImport(tx: Tx, scope: StatementScope, record: NewStatementImport): Promise<void>;
  /** F3-FIX4 (D5): já existe a importação com este id nesta empresa? */
  hasImport(tx: Tx, scope: StatementScope, id: string): Promise<boolean>;
  /**
   * F3-FIX7b (2): o saldo do Open Finance gravado por último nesta conta (o mais recente; `null` sem nenhum). A
   * sincronização só grava outro quando o saldo (dia ou valor) mudou.
   */
  latestProviderBalance(tx: Tx, scope: StatementScope, bankAccountId: string): Promise<{ id: string; cents: number; on: string } | null>;
  /**
   * F3-D3: linhas da OUTRA origem (`file` = vieram de arquivo; `provider` = do Open Finance) nas datas
   * pedidas, na ordem de gravação.
   */
  twinCandidates(tx: Tx, scope: StatementScope, bankAccountId: string, origin: 'file' | 'provider', dates: readonly string[]): Promise<TwinCandidate[]>;
  /** Insere o que não existe (ON CONFLICT DO NOTHING) e devolve os ids inseridos. */
  insertTransactions(tx: Tx, scope: StatementScope, rows: readonly NewBankTransaction[]): Promise<string[]>;
  listImports(tx: Tx, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<StatementImportRecord>>;
  listTransactions(tx: Tx, scope: StatementScope, filter: BankTransactionFilter): Promise<Page<BankTransactionRecord>>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isStatementUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
/** Linhas por INSERT (o Postgres aceita até 65 535 parâmetros por comando). */
const INSERT_CHUNK = 1000;
const LOOKUP_CHUNK = 5000;

/** Texto para buscar como o banco (`dz23_private.search_normalize`): sem acento, minúsculo, espaços únicos. */
export function statementSearchNormalize(value: string | null | undefined): string {
  return (value ?? '').normalize('NFD').replace(/\p{Mn}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function searchTerms(q: string | undefined): string[] {
  return (q ?? '').split(/\s+/u).map((term) => term.trim()).filter((term) => term !== '').slice(0, 8);
}

function chunks<T>(values: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function importFromRow(row: typeof finStatementImports.$inferSelect): StatementImportRecord {
  return {
    id: row.id,
    bankAccountId: row.bankAccountId,
    source: row.source,
    fileName: row.fileName,
    fileSha256: row.fileSha256,
    periodFrom: row.periodFrom,
    periodTo: row.periodTo,
    totalLines: row.totalLines,
    newLines: row.newLines,
    duplicateLines: row.duplicateLines,
    statementBalanceCents: row.statementBalanceCents,
    statementBalanceOn: row.statementBalanceOn,
    createdAt: iso(row.createdAt),
    createdBy: row.createdBy,
  };
}

function transactionFromRow(row: typeof finBankTransactions.$inferSelect): BankTransactionRecord {
  return {
    id: row.id,
    bankAccountId: row.bankAccountId,
    importId: row.importId,
    connectionId: row.connectionId,
    postedOn: row.postedOn,
    amountCents: row.amountCents,
    description: row.description,
    counterpartyName: row.counterpartyName,
    counterpartyDocument: row.counterpartyDocument,
    fitid: row.fitid,
    checkNumber: row.checkNumber,
    providerTxId: row.providerTxId,
    dedupeKey: row.dedupeKey,
    balanceAfterCents: row.balanceAfterCents,
    duplicateOf: row.duplicateOf,
    status: row.status,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    createdBy: row.createdBy,
  };
}

export class DrizzleStatementsRepository implements StatementsRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  transaction<T>(scope: StatementScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(scope, work);
  }

  databaseTransaction(tx: DatabaseTransaction): DatabaseTransaction {
    return tx;
  }

  async findBankAccount(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string): Promise<StatementBankAccount | null> {
    if (!isStatementUuid(bankAccountId)) return null;
    const rows = await tx.select({
      id: finBankAccounts.id,
      bankCode: finBankAccounts.bankCode,
      branch: finBankAccounts.branch,
      accountNumber: finBankAccounts.accountNumber,
      active: finBankAccounts.active,
    }).from(finBankAccounts).where(and(
      eq(finBankAccounts.tenantId, scope.tenantId),
      eq(finBankAccounts.companyId, scope.companyId),
      eq(finBankAccounts.id, bankAccountId),
    )).limit(1);
    return rows[0] ?? null;
  }

  async lockBankAccount(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string): Promise<void> {
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${`dz23:fin_statement:${scope.tenantId}:${scope.companyId}:${bankAccountId}`}))`);
  }

  async findImportByFile(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<StatementImportRecord | null> {
    const rows = await tx.select().from(finStatementImports).where(and(
      eq(finStatementImports.tenantId, scope.tenantId),
      eq(finStatementImports.companyId, scope.companyId),
      eq(finStatementImports.bankAccountId, bankAccountId),
      eq(finStatementImports.fileSha256, fileSha256),
    )).limit(1);
    return rows[0] ? importFromRow(rows[0]) : null;
  }

  async existingDedupeKeys(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, keys: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const part of chunks([...new Set(keys)], LOOKUP_CHUNK)) {
      const rows = await tx.select({ dedupeKey: finBankTransactions.dedupeKey }).from(finBankTransactions).where(and(
        eq(finBankTransactions.tenantId, scope.tenantId),
        eq(finBankTransactions.companyId, scope.companyId),
        eq(finBankTransactions.bankAccountId, bankAccountId),
        inArray(finBankTransactions.dedupeKey, part),
      ));
      for (const row of rows) found.add(row.dedupeKey);
    }
    return found;
  }

  async twinCandidates(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, origin: 'file' | 'provider', dates: readonly string[]): Promise<TwinCandidate[]> {
    const wanted = [...new Set(dates)];
    if (wanted.length === 0) return [];
    const result: TwinCandidate[] = [];
    for (const part of chunks(wanted, LOOKUP_CHUNK)) {
      const rows = await tx.select({
        id: finBankTransactions.id,
        postedOn: finBankTransactions.postedOn,
        amountCents: finBankTransactions.amountCents,
        fitid: finBankTransactions.fitid,
        providerTxId: finBankTransactions.providerTxId,
        duplicateOf: finBankTransactions.duplicateOf,
        referenced: sql<boolean>`EXISTS (SELECT 1 FROM public.fin_bank_transactions AS sister
          WHERE sister.tenant_id = ${finBankTransactions.tenantId} AND sister.company_id = ${finBankTransactions.companyId}
            AND sister.duplicate_of = ${finBankTransactions.id})`,
      }).from(finBankTransactions).where(and(
        eq(finBankTransactions.tenantId, scope.tenantId),
        eq(finBankTransactions.companyId, scope.companyId),
        eq(finBankTransactions.bankAccountId, bankAccountId),
        origin === 'file' ? isNotNull(finBankTransactions.importId) : isNotNull(finBankTransactions.connectionId),
        inArray(finBankTransactions.postedOn, part),
      )).orderBy(asc(finBankTransactions.createdAt), asc(finBankTransactions.id));
      for (const row of rows) {
        result.push({ id: row.id, postedOn: row.postedOn, amountCents: row.amountCents, fitid: row.fitid, providerTxId: row.providerTxId, free: row.duplicateOf === null && !row.referenced });
      }
    }
    return result;
  }

  async insertImport(tx: DatabaseTransaction, scope: StatementScope, record: NewStatementImport): Promise<void> {
    await tx.insert(finStatementImports).values({ ...record, tenantId: scope.tenantId, companyId: scope.companyId });
  }

  async hasImport(tx: DatabaseTransaction, scope: StatementScope, id: string): Promise<boolean> {
    if (!isStatementUuid(id)) return false;
    const rows = await tx.select({ id: finStatementImports.id }).from(finStatementImports).where(and(
      eq(finStatementImports.tenantId, scope.tenantId), eq(finStatementImports.companyId, scope.companyId), eq(finStatementImports.id, id),
    )).limit(1);
    return rows.length > 0;
  }

  async latestProviderBalance(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string): Promise<{ id: string; cents: number; on: string } | null> {
    if (!isStatementUuid(bankAccountId)) return null;
    const [row] = await tx.select({ id: finStatementImports.id, cents: finStatementImports.statementBalanceCents, on: finStatementImports.statementBalanceOn })
      .from(finStatementImports).where(and(
        eq(finStatementImports.tenantId, scope.tenantId), eq(finStatementImports.companyId, scope.companyId), eq(finStatementImports.bankAccountId, bankAccountId),
        eq(finStatementImports.source, 'open_finance'), isNotNull(finStatementImports.statementBalanceCents), isNotNull(finStatementImports.statementBalanceOn),
      // F3-FIX9 (5): "o mais recente" = o último GRAVADO, pela sequência de inserção (001801, identidade: cresce em toda
      // gravação, mesmo duas na mesma transação). created_at é o início da transação e empata; o id não diz ordem.
      // A memória usa a mesma regra (a ordem da lista é a de inserção).
      )).orderBy(sql`insert_seq DESC`).limit(1);
    return row && row.cents !== null && row.on !== null ? { id: row.id, cents: row.cents, on: row.on } : null;
  }

  async insertTransactions(tx: DatabaseTransaction, scope: StatementScope, rows: readonly NewBankTransaction[]): Promise<string[]> {
    const inserted: string[] = [];
    for (const part of chunks(rows, INSERT_CHUNK)) {
      const result = await tx.insert(finBankTransactions)
        .values(part.map((row) => ({ ...row, tenantId: scope.tenantId, companyId: scope.companyId })))
        .onConflictDoNothing()
        .returning({ id: finBankTransactions.id });
      inserted.push(...result.map((row) => row.id));
    }
    return inserted;
  }

  async listImports(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<StatementImportRecord>> {
    if (!isStatementUuid(bankAccountId)) return { items: [], total: 0 };
    const where = and(
      eq(finStatementImports.tenantId, scope.tenantId),
      eq(finStatementImports.companyId, scope.companyId),
      eq(finStatementImports.bankAccountId, bankAccountId),
    );
    const rows = await tx.select().from(finStatementImports).where(where)
      .orderBy(desc(finStatementImports.createdAt), desc(finStatementImports.id))
      .limit(page.pageSize).offset((page.page - 1) * page.pageSize);
    const totals = await tx.select({ total: count() }).from(finStatementImports).where(where);
    return { items: rows.map(importFromRow), total: Number(totals[0]?.total ?? 0) };
  }

  async listTransactions(tx: DatabaseTransaction, scope: StatementScope, filter: BankTransactionFilter): Promise<Page<BankTransactionRecord>> {
    const conditions: SQL[] = [eq(finBankTransactions.tenantId, scope.tenantId), eq(finBankTransactions.companyId, scope.companyId)];
    if (filter.bankAccountIds !== 'all') {
      const ids = filter.bankAccountIds.filter(isStatementUuid);
      if (ids.length === 0) return { items: [], total: 0 };
      conditions.push(inArray(finBankTransactions.bankAccountId, ids));
    }
    if (filter.status) conditions.push(eq(finBankTransactions.status, filter.status));
    if (filter.from) conditions.push(gte(finBankTransactions.postedOn, filter.from));
    if (filter.to) conditions.push(lte(finBankTransactions.postedOn, filter.to));
    for (const term of searchTerms(filter.q)) {
      conditions.push(sql`${finBankTransactions.searchText} LIKE ('%' || dz23_private.search_normalize(${escapeLikePattern(term)}) || '%')`);
    }
    const where = and(...conditions);
    // Sequencial: duas consultas ao mesmo tempo na mesma transação não ganham nada.
    const rows = await tx.select().from(finBankTransactions).where(where)
      .orderBy(desc(finBankTransactions.postedOn), desc(finBankTransactions.createdAt), desc(finBankTransactions.id))
      .limit(filter.pageSize).offset((filter.page - 1) * filter.pageSize);
    const totals = await tx.select({ total: count() }).from(finBankTransactions).where(where);
    return { items: rows.map(transactionFromRow), total: Number(totals[0]?.total ?? 0) };
  }
}

/** Conta conhecida pelo repositório em memória (o teste diz de que empresa ela é). */
export type InMemoryStatementAccount = StatementBankAccount & { scope: StatementScope };

type MemoryState = { imports: Array<StatementImportRecord & StatementScope>; transactions: Array<BankTransactionRecord & StatementScope & { order: number }> };

/**
 * Repositório em memória com o mesmo contrato (app de teste e testes de serviço). A transação tira
 * uma cópia do estado e a devolve se o trabalho falhar (como o ROLLBACK). Sem concorrência real.
 */
export class InMemoryStatementsRepository implements StatementsRepository<unknown> {
  private state: MemoryState = { imports: [], transactions: [] };
  private readonly accounts: InMemoryStatementAccount[];
  private sequence = 0;

  constructor(options: { accounts?: readonly InMemoryStatementAccount[]; now?: () => Date } = {}) {
    this.accounts = [...(options.accounts ?? [])];
    this.now = options.now ?? (() => new Date());
  }

  private readonly now: () => Date;

  async transaction<T>(_scope: StatementScope, work: (tx: unknown) => Promise<T>): Promise<T> {
    const snapshot: MemoryState = { imports: [...this.state.imports], transactions: [...this.state.transactions] };
    try {
      return await work(undefined);
    } catch (error) {
      this.state = snapshot;
      throw error;
    }
  }

  databaseTransaction(): undefined {
    return undefined;
  }

  /** Para o teste: acrescenta ou troca uma conta. */
  putAccount(account: InMemoryStatementAccount): void {
    const at = this.accounts.findIndex((candidate) => candidate.id === account.id);
    if (at >= 0) this.accounts[at] = account;
    else this.accounts.push(account);
  }

  async findBankAccount(_tx: unknown, scope: StatementScope, bankAccountId: string): Promise<StatementBankAccount | null> {
    const found = this.accounts.find((account) => account.id === bankAccountId && sameScope(account.scope, scope));
    if (!found) return null;
    const { scope: _scope, ...account } = found;
    return account;
  }

  async lockBankAccount(): Promise<void> {}

  async findImportByFile(_tx: unknown, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<StatementImportRecord | null> {
    const found = this.state.imports.find((row) => sameScope(row, scope) && row.bankAccountId === bankAccountId && row.fileSha256 === fileSha256);
    return found ? stripScope(found) : null;
  }

  async existingDedupeKeys(_tx: unknown, scope: StatementScope, bankAccountId: string, keys: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(keys);
    return new Set(this.state.transactions
      .filter((row) => sameScope(row, scope) && row.bankAccountId === bankAccountId && wanted.has(row.dedupeKey))
      .map((row) => row.dedupeKey));
  }

  async twinCandidates(_tx: unknown, scope: StatementScope, bankAccountId: string, origin: 'file' | 'provider', dates: readonly string[]): Promise<TwinCandidate[]> {
    const wanted = new Set(dates);
    const rows = this.state.transactions;
    return rows
      .filter((row) => sameScope(row, scope) && row.bankAccountId === bankAccountId && wanted.has(row.postedOn)
        && (origin === 'file' ? row.importId !== null : row.connectionId !== null))
      .sort((left, right) => left.order - right.order)
      .map((row) => ({
        id: row.id, postedOn: row.postedOn, amountCents: row.amountCents, fitid: row.fitid, providerTxId: row.providerTxId,
        free: row.duplicateOf === null && !rows.some((other) => sameScope(other, scope) && other.duplicateOf === row.id),
      }));
  }

  async hasImport(_tx: unknown, scope: StatementScope, id: string): Promise<boolean> {
    return this.state.imports.some((row) => sameScope(row, scope) && row.id === id);
  }

  async latestProviderBalance(_tx: unknown, scope: StatementScope, bankAccountId: string): Promise<{ id: string; cents: number; on: string } | null> {
    const found = this.state.imports.filter((row) => sameScope(row, scope) && row.bankAccountId === bankAccountId && row.source === 'open_finance'
      && row.statementBalanceCents !== null && row.statementBalanceOn !== null).at(-1);
    return found ? { id: found.id, cents: found.statementBalanceCents!, on: found.statementBalanceOn! } : null;
  }

  async insertImport(_tx: unknown, scope: StatementScope, record: NewStatementImport): Promise<void> {
    if (this.state.imports.some((row) => row.id === record.id
      || (sameScope(row, scope) && row.bankAccountId === record.bankAccountId && record.fileSha256 !== null && row.fileSha256 === record.fileSha256))) {
      throw new Error('fin_statement_imports: chave repetida');
    }
    this.state.imports = [...this.state.imports, { ...record, ...scope, createdAt: this.now().toISOString() }];
  }

  async insertTransactions(_tx: unknown, scope: StatementScope, rows: readonly NewBankTransaction[]): Promise<string[]> {
    const inserted: string[] = [];
    const next = [...this.state.transactions];
    for (const row of rows) {
      if (row.importId !== null && !this.state.imports.some((item) => item.id === row.importId && sameScope(item, scope) && item.bankAccountId === row.bankAccountId)) {
        throw new Error('fin_bank_transactions: importação de outra conta');
      }
      const conflict = next.some((item) => item.id === row.id || (sameScope(item, scope) && item.bankAccountId === row.bankAccountId && item.dedupeKey === row.dedupeKey));
      if (conflict) continue;
      if (row.duplicateOf !== null) {
        const sister = next.find((item) => item.id === row.duplicateOf && sameScope(item, scope) && item.bankAccountId === row.bankAccountId);
        if (!sister || next.some((item) => sameScope(item, scope) && item.duplicateOf === row.duplicateOf)) throw new Error('fin_bank_transactions: irmã inexistente ou já usada');
      }
      const at = this.now().toISOString();
      this.sequence += 1;
      next.push({ ...row, ...scope, status: 'pendente', createdAt: at, updatedAt: at, order: this.sequence });
      inserted.push(row.id);
    }
    this.state.transactions = next;
    return inserted;
  }

  async listImports(_tx: unknown, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<StatementImportRecord>> {
    const all = this.state.imports.filter((row) => sameScope(row, scope) && row.bankAccountId === bankAccountId).reverse();
    return { items: all.slice((page.page - 1) * page.pageSize, page.page * page.pageSize).map(stripScope), total: all.length };
  }

  async listTransactions(_tx: unknown, scope: StatementScope, filter: BankTransactionFilter): Promise<Page<BankTransactionRecord>> {
    const terms = searchTerms(filter.q).map(statementSearchNormalize);
    const allowed = filter.bankAccountIds;
    const all = this.state.transactions
      .filter((row) => sameScope(row, scope)
        && (allowed === 'all' || allowed.includes(row.bankAccountId))
        && (!filter.status || row.status === filter.status)
        && (!filter.from || row.postedOn >= filter.from)
        && (!filter.to || row.postedOn <= filter.to)
        && terms.every((term) => statementSearchNormalize(`${row.description} ${row.counterpartyName ?? ''}`).includes(term)))
      .sort((left, right) => (left.postedOn === right.postedOn ? right.order - left.order : left.postedOn < right.postedOn ? 1 : -1));
    return {
      items: all.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize).map(({ order: _order, ...row }) => stripScope(row)),
      total: all.length,
    };
  }
}

function sameScope(left: StatementScope, right: StatementScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}

function stripScope<T extends StatementScope>(row: T): Omit<T, 'tenantId' | 'companyId'> {
  const { tenantId: _tenantId, companyId: _companyId, ...rest } = row;
  return rest;
}
