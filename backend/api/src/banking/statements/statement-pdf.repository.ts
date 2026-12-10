import { and, asc, count, desc, eq, lt, ne, sql } from 'drizzle-orm';
import { bigint, boolean, date, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { PdfLineReason, PdfStatementLayout } from './pdf-statement.js';
import type { Page, PageRequest, StatementScope, StatementsRepository } from './statements.repository.js';

/**
 * F3-PDF: rascunho do extrato em PDF (migração 20261203001803_f3_pdf_extratos_conferencia.sql) — o LOTE (um PDF lido
 * numa conta) e as LINHAS extraídas, que só viram lançamento do extrato depois da conferência de uma pessoa.
 *
 * Estados do lote: `extraido` → `conferido` → `importado`, ou `extraido` → `descartado` (o banco recusa qualquer outro
 * caminho). O PDF nunca é gravado: só o SHA-256 e um RÓTULO sem dado pessoal (`extrato-pdf-<leiaute>-<de>-a-<até>.pdf`),
 * como a guarda define para a classe 3. Fechado o lote (importado ou descartado), as linhas (com o texto do extrato)
 * são APAGADAS: o lote guarda só números, hash, rótulo e quem conferiu. Dinheiro em bigint centavos (`bigint` no
 * TypeScript: nada de ponto flutuante). Escritas e leituras na transação de quem chama, já no escopo da empresa (RLS).
 */
export const PDF_BATCH_STATUSES = ['extraido', 'conferido', 'importado', 'descartado'] as const;
export type PdfBatchStatus = (typeof PDF_BATCH_STATUSES)[number];
export const PDF_LINE_DECISIONS = ['pendente', 'importar', 'excluir'] as const;
export type PdfLineDecision = (typeof PDF_LINE_DECISIONS)[number];

export const finStatementPdfBatches = pgTable('fin_statement_pdf_batches', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  status: text('status').$type<PdfBatchStatus>().notNull().default('extraido'),
  layout: text('layout').$type<PdfStatementLayout>().notNull(),
  fileSha256: text('file_sha256').notNull(),
  fileLabel: text('file_label').notNull(),
  pageCount: integer('page_count').notNull(),
  periodFrom: date('period_from', { mode: 'string' }),
  periodTo: date('period_to', { mode: 'string' }),
  openingBalanceCents: bigint('opening_balance_cents', { mode: 'bigint' }),
  closingBalanceCents: bigint('closing_balance_cents', { mode: 'bigint' }),
  totalLines: integer('total_lines').notNull(),
  flaggedLines: integer('flagged_lines').notNull(),
  skippedZeroLines: integer('skipped_zero_lines').notNull().default(0),
  linesSumCents: bigint('lines_sum_cents', { mode: 'bigint' }).notNull(),
  reviewDifferenceCents: bigint('review_difference_cents', { mode: 'bigint' }),
  differenceAccepted: boolean('difference_accepted').notNull().default(false),
  importId: uuid('import_id'),
  importedLines: integer('imported_lines'),
  excludedLines: integer('excluded_lines'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: text('created_by').notNull(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewedBy: text('reviewed_by'),
  concludedAt: timestamp('concluded_at', { withTimezone: true }),
  concludedBy: text('concluded_by'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const finStatementPdfLines = pgTable('fin_statement_pdf_lines', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  bankAccountId: uuid('bank_account_id').notNull(),
  batchId: uuid('batch_id').notNull(),
  lineNo: integer('line_no').notNull(),
  postedOn: date('posted_on', { mode: 'string' }),
  amountCents: bigint('amount_cents', { mode: 'bigint' }),
  description: text('description').notNull(),
  extractedDescription: text('extracted_description').notNull(),
  document: text('document'),
  balanceAfterCents: bigint('balance_after_cents', { mode: 'bigint' }),
  reasons: text('reasons').array().$type<PdfLineReason[]>().notNull().default(sql`'{}'::text[]`),
  decision: text('decision').$type<PdfLineDecision>().notNull().default('pendente'),
  edited: boolean('edited').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

export interface PdfBatchRecord {
  id: string;
  bankAccountId: string;
  status: PdfBatchStatus;
  layout: PdfStatementLayout;
  fileSha256: string;
  fileLabel: string;
  pageCount: number;
  periodFrom: string | null;
  periodTo: string | null;
  openingBalanceCents: bigint | null;
  closingBalanceCents: bigint | null;
  totalLines: number;
  flaggedLines: number;
  skippedZeroLines: number;
  linesSumCents: bigint;
  reviewDifferenceCents: bigint | null;
  differenceAccepted: boolean;
  importId: string | null;
  importedLines: number | null;
  excludedLines: number | null;
  createdAt: string;
  createdBy: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
  concludedAt: string | null;
  concludedBy: string | null;
  expiresAt: string;
}

export type NewPdfBatch = Pick<PdfBatchRecord, 'id' | 'bankAccountId' | 'layout' | 'fileSha256' | 'fileLabel' | 'pageCount' | 'periodFrom' | 'periodTo'
  | 'openingBalanceCents' | 'closingBalanceCents' | 'totalLines' | 'flaggedLines' | 'skippedZeroLines' | 'linesSumCents' | 'createdBy' | 'expiresAt'>;

export interface PdfLineRecord {
  id: string;
  batchId: string;
  bankAccountId: string;
  lineNo: number;
  postedOn: string | null;
  amountCents: bigint | null;
  description: string;
  extractedDescription: string;
  document: string | null;
  balanceAfterCents: bigint | null;
  reasons: PdfLineReason[];
  decision: PdfLineDecision;
  edited: boolean;
}

export type NewPdfLine = Omit<PdfLineRecord, 'decision' | 'edited'>;
export type PdfLineUpdate = Pick<PdfLineRecord, 'id' | 'postedOn' | 'amountCents' | 'description' | 'decision' | 'edited'>;

export interface StatementPdfRepository<Tx = unknown> {
  /** Transação no escopo da empresa (RLS), a MESMA do repositório do extrato (a importação vai junto). */
  transaction<T>(scope: StatementScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Lote aberto (`extraido`/`conferido`) ou importado deste arquivo nesta conta; descartado não conta. */
  findLiveByFile(tx: Tx, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<PdfBatchRecord | null>;
  /** O lote desta conta (`forUpdate`: trava a linha até o fim da transação). */
  getBatch(tx: Tx, scope: StatementScope, bankAccountId: string, batchId: string, options?: { forUpdate?: boolean }): Promise<PdfBatchRecord | null>;
  listBatches(tx: Tx, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<PdfBatchRecord>>;
  listLines(tx: Tx, scope: StatementScope, batchId: string): Promise<PdfLineRecord[]>;
  insertBatch(tx: Tx, scope: StatementScope, batch: NewPdfBatch, lines: readonly NewPdfLine[]): Promise<void>;
  updateLines(tx: Tx, scope: StatementScope, batchId: string, updates: readonly PdfLineUpdate[], updatedBy: string): Promise<void>;
  /** `extraido` → `conferido`. */
  markReviewed(tx: Tx, scope: StatementScope, batchId: string, input: { reviewedBy: string; reviewedAt: Date; differenceCents: bigint | null; differenceAccepted: boolean }): Promise<void>;
  /** `conferido` → `importado`. */
  markImported(tx: Tx, scope: StatementScope, batchId: string, input: { importId: string; importedLines: number; excludedLines: number; concludedBy: string; concludedAt: Date }): Promise<void>;
  /** `extraido` → `descartado`. */
  markDiscarded(tx: Tx, scope: StatementScope, batchId: string, input: { concludedBy: string; concludedAt: Date }): Promise<void>;
  /** Apaga as linhas de um lote FECHADO (o banco recusa em lote aberto). */
  deleteLines(tx: Tx, scope: StatementScope, batchId: string): Promise<void>;
  /** Lotes ainda `extraido` com prazo vencido (rotina de expiração), mais antigos primeiro. */
  listExpired(tx: Tx, scope: StatementScope, now: Date, limit: number): Promise<Array<{ id: string; bankAccountId: string }>>;
}

const LINE_CHUNK = 500;

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function batchFromRow(row: typeof finStatementPdfBatches.$inferSelect): PdfBatchRecord {
  const { tenantId: _tenantId, companyId: _companyId, createdAt, reviewedAt, concludedAt, expiresAt, ...rest } = row;
  return { ...rest, createdAt: iso(createdAt)!, reviewedAt: iso(reviewedAt), concludedAt: iso(concludedAt), expiresAt: iso(expiresAt)! };
}

function lineFromRow(row: typeof finStatementPdfLines.$inferSelect): PdfLineRecord {
  return {
    id: row.id,
    batchId: row.batchId,
    bankAccountId: row.bankAccountId,
    lineNo: row.lineNo,
    postedOn: row.postedOn,
    amountCents: row.amountCents,
    description: row.description,
    extractedDescription: row.extractedDescription,
    document: row.document,
    balanceAfterCents: row.balanceAfterCents,
    reasons: row.reasons,
    decision: row.decision,
    edited: row.edited,
  };
}

export class DrizzleStatementPdfRepository implements StatementPdfRepository<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService) {}

  transaction<T>(scope: StatementScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(scope, work);
  }

  private scoped(scope: StatementScope) {
    return [eq(finStatementPdfBatches.tenantId, scope.tenantId), eq(finStatementPdfBatches.companyId, scope.companyId)];
  }

  async findLiveByFile(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<PdfBatchRecord | null> {
    const [row] = await tx.select().from(finStatementPdfBatches).where(and(...this.scoped(scope), eq(finStatementPdfBatches.bankAccountId, bankAccountId),
      eq(finStatementPdfBatches.fileSha256, fileSha256), ne(finStatementPdfBatches.status, 'descartado'))).limit(1);
    return row ? batchFromRow(row) : null;
  }

  async getBatch(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, batchId: string, options: { forUpdate?: boolean } = {}): Promise<PdfBatchRecord | null> {
    const query = tx.select().from(finStatementPdfBatches).where(and(...this.scoped(scope), eq(finStatementPdfBatches.bankAccountId, bankAccountId),
      eq(finStatementPdfBatches.id, batchId))).limit(1);
    const [row] = options.forUpdate ? await query.for('update') : await query;
    return row ? batchFromRow(row) : null;
  }

  async listBatches(tx: DatabaseTransaction, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<PdfBatchRecord>> {
    const where = and(...this.scoped(scope), eq(finStatementPdfBatches.bankAccountId, bankAccountId));
    const rows = await tx.select().from(finStatementPdfBatches).where(where)
      .orderBy(desc(finStatementPdfBatches.createdAt), desc(finStatementPdfBatches.id))
      .limit(page.pageSize).offset((page.page - 1) * page.pageSize);
    const totals = await tx.select({ total: count() }).from(finStatementPdfBatches).where(where);
    return { items: rows.map(batchFromRow), total: Number(totals[0]?.total ?? 0) };
  }

  async listLines(tx: DatabaseTransaction, scope: StatementScope, batchId: string): Promise<PdfLineRecord[]> {
    const rows = await tx.select().from(finStatementPdfLines).where(and(eq(finStatementPdfLines.tenantId, scope.tenantId),
      eq(finStatementPdfLines.companyId, scope.companyId), eq(finStatementPdfLines.batchId, batchId))).orderBy(asc(finStatementPdfLines.lineNo));
    return rows.map(lineFromRow);
  }

  async insertBatch(tx: DatabaseTransaction, scope: StatementScope, batch: NewPdfBatch, lines: readonly NewPdfLine[]): Promise<void> {
    await tx.insert(finStatementPdfBatches).values({ ...batch, tenantId: scope.tenantId, companyId: scope.companyId, expiresAt: new Date(batch.expiresAt) });
    for (let index = 0; index < lines.length; index += LINE_CHUNK) {
      await tx.insert(finStatementPdfLines).values(lines.slice(index, index + LINE_CHUNK).map((line) => ({ ...line, tenantId: scope.tenantId, companyId: scope.companyId })));
    }
  }

  async updateLines(tx: DatabaseTransaction, scope: StatementScope, batchId: string, updates: readonly PdfLineUpdate[], updatedBy: string): Promise<void> {
    for (const update of updates) {
      await tx.update(finStatementPdfLines).set({
        postedOn: update.postedOn, amountCents: update.amountCents, description: update.description, decision: update.decision, edited: update.edited,
        updatedAt: new Date(), updatedBy,
      }).where(and(eq(finStatementPdfLines.tenantId, scope.tenantId), eq(finStatementPdfLines.companyId, scope.companyId),
        eq(finStatementPdfLines.batchId, batchId), eq(finStatementPdfLines.id, update.id)));
    }
  }

  async markReviewed(tx: DatabaseTransaction, scope: StatementScope, batchId: string, input: { reviewedBy: string; reviewedAt: Date; differenceCents: bigint | null; differenceAccepted: boolean }): Promise<void> {
    await tx.update(finStatementPdfBatches).set({
      status: 'conferido', reviewedBy: input.reviewedBy, reviewedAt: input.reviewedAt, reviewDifferenceCents: input.differenceCents, differenceAccepted: input.differenceAccepted,
    }).where(and(...this.scoped(scope), eq(finStatementPdfBatches.id, batchId)));
  }

  async markImported(tx: DatabaseTransaction, scope: StatementScope, batchId: string, input: { importId: string; importedLines: number; excludedLines: number; concludedBy: string; concludedAt: Date }): Promise<void> {
    await tx.update(finStatementPdfBatches).set({ status: 'importado', ...input }).where(and(...this.scoped(scope), eq(finStatementPdfBatches.id, batchId)));
  }

  async markDiscarded(tx: DatabaseTransaction, scope: StatementScope, batchId: string, input: { concludedBy: string; concludedAt: Date }): Promise<void> {
    await tx.update(finStatementPdfBatches).set({ status: 'descartado', ...input }).where(and(...this.scoped(scope), eq(finStatementPdfBatches.id, batchId)));
  }

  async deleteLines(tx: DatabaseTransaction, scope: StatementScope, batchId: string): Promise<void> {
    await tx.delete(finStatementPdfLines).where(and(eq(finStatementPdfLines.tenantId, scope.tenantId), eq(finStatementPdfLines.companyId, scope.companyId),
      eq(finStatementPdfLines.batchId, batchId)));
  }

  async listExpired(tx: DatabaseTransaction, scope: StatementScope, now: Date, limit: number): Promise<Array<{ id: string; bankAccountId: string }>> {
    return tx.select({ id: finStatementPdfBatches.id, bankAccountId: finStatementPdfBatches.bankAccountId }).from(finStatementPdfBatches)
      .where(and(...this.scoped(scope), eq(finStatementPdfBatches.status, 'extraido'), lt(finStatementPdfBatches.expiresAt, now)))
      .orderBy(asc(finStatementPdfBatches.expiresAt), asc(finStatementPdfBatches.id)).limit(limit);
  }
}

type MemoryBatch = PdfBatchRecord & StatementScope;
type MemoryLine = PdfLineRecord & StatementScope;

/**
 * Em memória com o MESMO contrato e as MESMAS recusas do banco (transições, linha só em lote aberto, apagar só em lote
 * fechado, um lote vivo por arquivo e conta). A transação é a do repositório do extrato em memória, com cópia do estado
 * do rascunho devolvida se o trabalho falhar (como o ROLLBACK).
 */
export class InMemoryStatementPdfRepository implements StatementPdfRepository<unknown> {
  private batches: MemoryBatch[] = [];
  private lines: MemoryLine[] = [];

  constructor(private readonly statements: Pick<StatementsRepository<unknown>, 'transaction'>, private readonly now: () => Date = () => new Date()) {}

  async transaction<T>(scope: StatementScope, work: (tx: unknown) => Promise<T>): Promise<T> {
    const snapshot = { batches: [...this.batches], lines: [...this.lines] };
    try {
      return await this.statements.transaction(scope, work);
    } catch (error) {
      this.batches = snapshot.batches;
      this.lines = snapshot.lines;
      throw error;
    }
  }

  private find(scope: StatementScope, batchId: string): MemoryBatch | undefined {
    return this.batches.find((batch) => sameScope(batch, scope) && batch.id === batchId);
  }

  private replace(scope: StatementScope, batchId: string, from: readonly PdfBatchStatus[], patch: Partial<PdfBatchRecord>): void {
    const current = this.find(scope, batchId);
    if (!current) return;
    if (!from.includes(current.status)) throw new Error('STATEMENT_PDF_BATCH_TRANSITION_INVALID');
    this.batches = this.batches.map((batch) => (batch === current ? { ...batch, ...patch } : batch));
  }

  async findLiveByFile(_tx: unknown, scope: StatementScope, bankAccountId: string, fileSha256: string): Promise<PdfBatchRecord | null> {
    const found = this.batches.find((batch) => sameScope(batch, scope) && batch.bankAccountId === bankAccountId && batch.fileSha256 === fileSha256 && batch.status !== 'descartado');
    return found ? stripScope(found) : null;
  }

  async getBatch(_tx: unknown, scope: StatementScope, bankAccountId: string, batchId: string): Promise<PdfBatchRecord | null> {
    const found = this.find(scope, batchId);
    return found && found.bankAccountId === bankAccountId ? stripScope(found) : null;
  }

  async listBatches(_tx: unknown, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<PdfBatchRecord>> {
    const all = this.batches.filter((batch) => sameScope(batch, scope) && batch.bankAccountId === bankAccountId).reverse();
    return { items: all.slice((page.page - 1) * page.pageSize, page.page * page.pageSize).map(stripScope), total: all.length };
  }

  async listLines(_tx: unknown, scope: StatementScope, batchId: string): Promise<PdfLineRecord[]> {
    return this.lines.filter((line) => sameScope(line, scope) && line.batchId === batchId).sort((left, right) => left.lineNo - right.lineNo).map(stripScope);
  }

  async insertBatch(_tx: unknown, scope: StatementScope, batch: NewPdfBatch, lines: readonly NewPdfLine[]): Promise<void> {
    if (this.batches.some((row) => row.id === batch.id
      || (sameScope(row, scope) && row.bankAccountId === batch.bankAccountId && row.fileSha256 === batch.fileSha256 && row.status !== 'descartado'))) {
      throw new Error('fin_statement_pdf_batches: chave repetida');
    }
    const record: MemoryBatch = {
      ...batch, ...scope, status: 'extraido', reviewDifferenceCents: null, differenceAccepted: false, importId: null, importedLines: null, excludedLines: null,
      createdAt: this.now().toISOString(), reviewedAt: null, reviewedBy: null, concludedAt: null, concludedBy: null,
    };
    this.batches = [...this.batches, record];
    this.lines = [...this.lines, ...lines.map((line) => ({ ...line, ...scope, decision: 'pendente' as const, edited: false }))];
  }

  async updateLines(_tx: unknown, scope: StatementScope, batchId: string, updates: readonly PdfLineUpdate[]): Promise<void> {
    if (this.find(scope, batchId)?.status !== 'extraido') throw new Error('STATEMENT_PDF_LINE_BATCH_CLOSED');
    const byId = new Map(updates.map((update) => [update.id, update]));
    this.lines = this.lines.map((line) => {
      const update = sameScope(line, scope) && line.batchId === batchId ? byId.get(line.id) : undefined;
      if (!update) return line;
      if (update.amountCents === 0n) throw new Error('fin_statement_pdf_lines: valor zero');
      return { ...line, postedOn: update.postedOn, amountCents: update.amountCents, description: update.description, decision: update.decision, edited: update.edited };
    });
  }

  async markReviewed(_tx: unknown, scope: StatementScope, batchId: string, input: { reviewedBy: string; reviewedAt: Date; differenceCents: bigint | null; differenceAccepted: boolean }): Promise<void> {
    this.replace(scope, batchId, ['extraido'], {
      status: 'conferido', reviewedBy: input.reviewedBy, reviewedAt: input.reviewedAt.toISOString(), reviewDifferenceCents: input.differenceCents, differenceAccepted: input.differenceAccepted,
    });
  }

  async markImported(_tx: unknown, scope: StatementScope, batchId: string, input: { importId: string; importedLines: number; excludedLines: number; concludedBy: string; concludedAt: Date }): Promise<void> {
    this.replace(scope, batchId, ['conferido'], { status: 'importado', ...input, concludedAt: input.concludedAt.toISOString() });
  }

  async markDiscarded(_tx: unknown, scope: StatementScope, batchId: string, input: { concludedBy: string; concludedAt: Date }): Promise<void> {
    this.replace(scope, batchId, ['extraido'], { status: 'descartado', concludedBy: input.concludedBy, concludedAt: input.concludedAt.toISOString() });
  }

  async deleteLines(_tx: unknown, scope: StatementScope, batchId: string): Promise<void> {
    const status = this.find(scope, batchId)?.status;
    if (status !== 'importado' && status !== 'descartado') throw new Error('STATEMENT_PDF_LINE_BATCH_OPEN');
    this.lines = this.lines.filter((line) => !(sameScope(line, scope) && line.batchId === batchId));
  }

  async listExpired(_tx: unknown, scope: StatementScope, now: Date, limit: number): Promise<Array<{ id: string; bankAccountId: string }>> {
    return this.batches.filter((batch) => sameScope(batch, scope) && batch.status === 'extraido' && batch.expiresAt < now.toISOString())
      .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt)).slice(0, limit).map((batch) => ({ id: batch.id, bankAccountId: batch.bankAccountId }));
  }
}

function sameScope(left: StatementScope, right: StatementScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}

function stripScope<T extends StatementScope>(row: T): Omit<T, 'tenantId' | 'companyId'> {
  const { tenantId: _tenantId, companyId: _companyId, ...rest } = row;
  return rest;
}
