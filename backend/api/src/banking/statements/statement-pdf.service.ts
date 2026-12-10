import { createHash, randomUUID } from 'node:crypto';

import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { PDF_DESCRIPTION_MAX, PDF_STATEMENT_LIMITS, extractPdfStatement, summarizePdfLines } from './pdf-statement.js';
import { StatementError, isPdfContent } from './statement-import.service.js';
import { isStatementUuid } from './statements.repository.js';

import type { PdfExtractedStatement, PdfLineReason, PdfStatementLayout } from './pdf-statement.js';
import type { StatementActor, StatementImportService } from './statement-import.service.js';
import type { PdfBatchRecord, PdfBatchStatus, PdfLineDecision, PdfLineRecord, PdfLineUpdate, StatementPdfRepository } from './statement-pdf.repository.js';
import type { Page, PageRequest, StatementBankAccount, StatementScope, StatementsRepository } from './statements.repository.js';

/**
 * F3-PDF (REQ-F3-012, Plano §18.17): extrato em PDF com CONFERÊNCIA HUMANA antes de entrar no extrato.
 *
 * 1. `upload`: confere o arquivo (PDF de até 5 MB), calcula o SHA-256 e, se esta conta já tem um lote VIVO (aberto ou
 *    importado) deste mesmo arquivo, devolve ele (`reused: true`, nada novo). Senão LÊ o PDF FORA da transação (CPU,
 *    sem travar a conta) e grava o RASCUNHO numa transação curta (conta travada, conferência de novo): lote `extraido` +
 *    linhas com os motivos de dúvida. Nada vai para `fin_bank_transactions` nem `fin_statement_imports`. O PDF não é
 *    guardado: só o hash e um rótulo sem dado pessoal. Auditoria `bank.statement_pdf_extracted` (só números).
 * 2. `review` (conferir, quem tem `reconciliation.create`): numa transação, com a conta e o lote travados e o lote
 *    `extraido`, aplica as correções da pessoa (data, valor, descrição) e as decisões (`importar`/`excluir`):
 *      - linha duvidosa SEM decisão explícita → 422 (as linhas vêm em `details.lines`);
 *      - linha a importar sem data ou sem valor → 422; data corrigida para fora do período, sem `importar` explícito → 422;
 *      - nada a importar → 422 (use Descartar);
 *      - soma das linhas a importar ≠ (saldo final − saldo inicial) do PDF → 422 com `differenceCents`, a não ser que a
 *        pessoa aceite explicitamente (`acceptDifference: true`, registrado no lote e na auditoria).
 *    Depois: lote `conferido` (quem e quando), auditoria `bank.statement_pdf_reviewed`, importação pelo MESMO caminho
 *    do OFX (`importReviewedLines`: chave por conta/data/valor/descrição lida/ordem, irmã do Open Finance, auditoria
 *    `bank.statement_imported` e o gancho da conciliação automática), lote `importado` e as linhas do rascunho apagadas.
 * 3. `discard`: lote `extraido` → `descartado` e linhas apagadas; o mesmo arquivo pode ser enviado de novo.
 * 4. `expireDrafts` (rotina diária): rascunho esquecido por mais de 30 dias é descartado (as linhas têm texto do extrato).
 */
export const PDF_DRAFT_TTL_DAYS = 30;
export const PDF_DRAFT_EXPIRY_ACTOR = 'sistema:expiracao-rascunho-pdf';

export interface PdfLineView {
  id: string;
  lineNo: number;
  postedOn: string | null;
  amountCents: number | null;
  description: string;
  document: string | null;
  balanceAfterCents: number | null;
  reasons: PdfLineReason[];
  decision: PdfLineDecision;
  edited: boolean;
}

export interface PdfBatchSummaryView {
  batchId: string;
  bankAccountId: string;
  status: PdfBatchStatus;
  layout: PdfStatementLayout;
  fileLabel: string;
  pageCount: number;
  periodFrom: string | null;
  periodTo: string | null;
  openingBalanceCents: number | null;
  closingBalanceCents: number | null;
  linesSumCents: number;
  expectedChangeCents: number | null;
  differenceCents: number | null;
  differenceAccepted: boolean;
  totalLines: number;
  flaggedLines: number;
  skippedZeroLines: number;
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

export type PdfBatchView = PdfBatchSummaryView & { lines: PdfLineView[] };

export interface PdfReviewLineInput {
  id: string;
  decision?: 'importar' | 'excluir' | undefined;
  postedOn?: string | undefined;
  amountCents?: number | undefined;
  description?: string | undefined;
}

export interface PdfReviewInput {
  lines?: readonly PdfReviewLineInput[] | undefined;
  acceptDifference?: boolean | undefined;
}

export interface PdfReviewResult {
  batchId: string;
  status: 'importado';
  importId: string;
  newLines: number;
  duplicateLines: number;
  probableDuplicateLines: number;
  importedLines: number;
  excludedLines: number;
  editedLines: number;
  differenceCents: number | null;
  differenceAccepted: boolean;
}

export type PdfReviewProblem = { lineNo: number | null; problem: 'confirmacao_obrigatoria' | 'valor_ou_data_ausente' | 'data_fora_do_periodo' | 'linha_desconhecida' };

export interface StatementPdfServiceDeps<Tx> {
  statements: StatementsRepository<Tx>;
  pdfs: StatementPdfRepository<Tx>;
  importer: StatementImportService<Tx>;
  now?: () => Date;
  /** Para o teste: outra leitura. Sem ela, `extractPdfStatement`. */
  extract?: (content: Buffer) => Promise<PdfExtractedStatement>;
}

/** BigInt → número do JSON; fora do inteiro seguro não é dinheiro do extrato (o banco também recusa). */
function cents(value: bigint): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new StatementError('STATEMENT_PDF_INVALID', 'O PDF tem um valor fora do limite. Confira o extrato.');
  return number;
}

const centsOrNull = (value: bigint | null): number | null => (value === null ? null : cents(value));

function fileLabel(layout: PdfStatementLayout, from: string | null, to: string | null): string {
  return `extrato-pdf-${layout}-${from ?? 'sem-data'}-a-${to ?? 'sem-data'}.pdf`;
}

export class StatementPdfService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly extract: (content: Buffer) => Promise<PdfExtractedStatement>;

  constructor(private readonly deps: StatementPdfServiceDeps<Tx>) {
    this.now = deps.now ?? (() => new Date());
    this.extract = deps.extract ?? extractPdfStatement;
  }

  async upload(actor: StatementActor<Tx>, scope: StatementScope, input: { bankAccountId: string; content: Buffer }): Promise<PdfBatchView & { reused: boolean }> {
    const { pdfs } = this.deps;
    if (!Buffer.isBuffer(input.content) || input.content.length === 0) throw new StatementError('STATEMENT_FILE_REQUIRED');
    if (input.content.length > PDF_STATEMENT_LIMITS.maxFileBytes) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
    if (!isPdfContent(input.content)) throw new StatementError('STATEMENT_PDF_REQUIRED');
    const fileSha256 = createHash('sha256').update(input.content).digest('hex');

    const existing = await pdfs.transaction(scope, async (tx) => {
      const account = await this.requireAccount(tx, scope, input.bankAccountId);
      const live = await pdfs.findLiveByFile(tx, scope, account.id, fileSha256);
      return live ? { ...(await this.view(tx, scope, live)), reused: true } : null;
    });
    if (existing) return existing;

    // Fora da transação: ler o PDF é CPU (até 20 s) e não deve segurar a trava da conta.
    const statement = await this.extract(input.content);
    if (statement.lines.length === 0) throw new StatementError('STATEMENT_EMPTY');
    const dates = statement.lines.map((line) => line.postedOn).filter((value): value is string => value !== null).sort();
    const from = statement.periodFrom ?? dates[0] ?? null;
    const to = statement.periodTo ?? dates.at(-1) ?? null;
    const summary = summarizePdfLines(statement, statement.lines);
    const label = fileLabel(statement.layout, from, to);
    const flaggedLines = statement.lines.filter((line) => line.reasons.length > 0).length;

    return pdfs.transaction(scope, async (tx) => {
      const account = await this.requireAccount(tx, scope, input.bankAccountId);
      await this.deps.statements.lockBankAccount(tx, scope, account.id);
      const live = await pdfs.findLiveByFile(tx, scope, account.id, fileSha256);
      if (live) return { ...(await this.view(tx, scope, live)), reused: true };
      const batchId = randomUUID();
      const createdAt = this.now();
      await pdfs.insertBatch(tx, scope, {
        id: batchId,
        bankAccountId: account.id,
        layout: statement.layout,
        fileSha256,
        fileLabel: label,
        pageCount: statement.pageCount,
        periodFrom: statement.periodFrom,
        periodTo: statement.periodTo,
        openingBalanceCents: statement.openingBalanceCents,
        closingBalanceCents: statement.closingBalanceCents,
        totalLines: statement.lines.length,
        flaggedLines,
        skippedZeroLines: statement.skippedZeroLines,
        linesSumCents: summary.linesSumCents,
        createdBy: actor.actorId,
        expiresAt: new Date(createdAt.getTime() + PDF_DRAFT_TTL_DAYS * 86_400_000).toISOString(),
      }, statement.lines.map((line) => ({
        id: randomUUID(),
        batchId,
        bankAccountId: account.id,
        lineNo: line.lineNo,
        postedOn: line.postedOn,
        amountCents: line.amountCents,
        description: line.description,
        extractedDescription: line.description,
        document: line.document,
        balanceAfterCents: line.balanceAfterCents,
        reasons: line.reasons,
      })));
      await actor.audit({
        action: 'bank.statement_pdf_extracted',
        resource: 'reconciliation',
        recordId: batchId,
        summary: `Extrato em PDF lido para conferência: ${statement.lines.length} linha(s), ${flaggedLines} duvidosa(s).`,
        after: {
          bankAccountId: account.id,
          layout: statement.layout,
          pageCount: statement.pageCount,
          periodFrom: from,
          periodTo: to,
          totalLines: statement.lines.length,
          flaggedLines,
          differenceCents: centsOrNull(summary.differenceCents),
        },
        scope,
      }, tx);
      const batch = await pdfs.getBatch(tx, scope, account.id, batchId);
      return { ...(await this.view(tx, scope, batch!)), reused: false };
    });
  }

  async get(tx: Tx, scope: StatementScope, bankAccountId: string, batchId: string): Promise<PdfBatchView> {
    const batch = await this.requireBatch(tx, scope, bankAccountId, batchId);
    return this.view(tx, scope, batch);
  }

  async list(tx: Tx, scope: StatementScope, bankAccountId: string, page: PageRequest): Promise<Page<PdfBatchSummaryView>> {
    const result = await this.deps.pdfs.listBatches(tx, scope, bankAccountId, page);
    return { items: result.items.map((batch) => this.summary(batch, null)), total: result.total };
  }

  async review(tx: Tx, actor: StatementActor<Tx>, scope: StatementScope, bankAccountId: string, batchId: string, input: PdfReviewInput): Promise<PdfReviewResult> {
    const { pdfs, statements } = this.deps;
    const account = await this.requireAccount(tx, scope, bankAccountId);
    await statements.lockBankAccount(tx, scope, account.id);
    const batch = await this.requireBatch(tx, scope, account.id, batchId, true);
    if (batch.status !== 'extraido') throw new StatementError('STATEMENT_PDF_BATCH_CLOSED');
    const lines = await pdfs.listLines(tx, scope, batch.id);
    const byId = new Map(lines.map((line) => [line.id, line]));
    const problems: PdfReviewProblem[] = [];
    const edits = new Map<string, PdfReviewLineInput>();
    for (const edit of input.lines ?? []) {
      if (!byId.has(edit.id)) problems.push({ lineNo: null, problem: 'linha_desconhecida' });
      else edits.set(edit.id, edit);
    }
    const final: PdfLineUpdate[] = lines.map((line) => {
      const edit = edits.get(line.id);
      const postedOn = edit?.postedOn ?? line.postedOn;
      const amountCents = edit?.amountCents !== undefined ? BigInt(edit.amountCents) : line.amountCents;
      const description = (edit?.description ?? line.description).slice(0, PDF_DESCRIPTION_MAX);
      const decision: PdfLineDecision = edit?.decision ?? (line.reasons.length > 0 ? 'pendente' : 'importar');
      const edited = postedOn !== line.postedOn || amountCents !== line.amountCents || description !== line.description;
      if (line.reasons.length > 0 && edit?.decision === undefined) problems.push({ lineNo: line.lineNo, problem: 'confirmacao_obrigatoria' });
      else if (decision === 'importar' && (postedOn === null || amountCents === null)) problems.push({ lineNo: line.lineNo, problem: 'valor_ou_data_ausente' });
      else if (decision === 'importar' && postedOn !== null && outsidePeriod(batch, postedOn) && edit?.decision !== 'importar') {
        problems.push({ lineNo: line.lineNo, problem: 'data_fora_do_periodo' });
      }
      return { id: line.id, postedOn, amountCents, description, decision, edited };
    });
    if (problems.length > 0) {
      problems.sort((left, right) => (left.lineNo ?? 0) - (right.lineNo ?? 0));
      throw new StatementError('STATEMENT_PDF_REVIEW_INVALID', undefined, { lines: problems });
    }
    const toImport = final.filter((line) => line.decision === 'importar');
    if (toImport.length === 0) throw new StatementError('STATEMENT_PDF_NOTHING_TO_IMPORT');
    const summary = summarizePdfLines(batch, toImport);
    const differenceCents = centsOrNull(summary.differenceCents);
    const differenceAccepted = summary.differenceCents !== null && summary.differenceCents !== 0n && input.acceptDifference === true;
    if (summary.differenceCents !== null && summary.differenceCents !== 0n && !differenceAccepted) {
      throw new StatementError('STATEMENT_PDF_DIFFERENCE_NOT_ACCEPTED', undefined, { differenceCents, expectedChangeCents: centsOrNull(summary.expectedChangeCents),
        linesSumCents: cents(summary.linesSumCents) });
    }

    const reviewedAt = this.now();
    const excludedLines = final.length - toImport.length;
    const editedLines = final.filter((line) => line.edited).length;
    await pdfs.updateLines(tx, scope, batch.id, final, actor.actorId);
    await pdfs.markReviewed(tx, scope, batch.id, { reviewedBy: actor.actorId, reviewedAt, differenceCents: summary.differenceCents, differenceAccepted });
    await actor.audit({
      action: 'bank.statement_pdf_reviewed',
      resource: 'reconciliation',
      recordId: batch.id,
      summary: `Extrato em PDF conferido: ${toImport.length} linha(s) para importar, ${excludedLines} excluída(s), ${editedLines} corrigida(s).`,
      after: { bankAccountId: account.id, layout: batch.layout, totalLines: final.length, importedLines: toImport.length, excludedLines, editedLines, differenceCents, differenceAccepted },
      scope,
    }, tx);
    const original = new Map(lines.map((line) => [line.id, line]));
    const result = await this.deps.importer.importReviewedLines(tx, actor, scope, {
      bankAccountId: account.id,
      fileName: batch.fileLabel,
      fileSha256: batch.fileSha256,
      periodFrom: batch.periodFrom,
      periodTo: batch.periodTo,
      balanceCents: centsOrNull(batch.closingBalanceCents),
      balanceOn: batch.periodTo,
      lines: toImport.map((line) => {
        const source = original.get(line.id)!;
        return {
          postedOn: line.postedOn!,
          amountCents: cents(line.amountCents!),
          description: line.description,
          keyDescription: source.extractedDescription,
          fitid: null,
          counterpartyName: null,
          counterpartyDocument: null,
          checkNumber: source.document,
        };
      }),
    });
    await pdfs.markImported(tx, scope, batch.id, { importId: result.importId, importedLines: toImport.length, excludedLines, concludedBy: actor.actorId, concludedAt: reviewedAt });
    await pdfs.deleteLines(tx, scope, batch.id);
    return {
      batchId: batch.id,
      status: 'importado',
      importId: result.importId,
      newLines: result.newLines,
      duplicateLines: result.duplicateLines,
      probableDuplicateLines: result.probableDuplicateLines,
      importedLines: toImport.length,
      excludedLines,
      editedLines,
      differenceCents,
      differenceAccepted,
    };
  }

  async discard(tx: Tx, actor: StatementActor<Tx>, scope: StatementScope, bankAccountId: string, batchId: string): Promise<{ batchId: string; status: 'descartado' }> {
    const account = await this.requireAccount(tx, scope, bankAccountId, { allowInactive: true });
    await this.deps.statements.lockBankAccount(tx, scope, account.id);
    const batch = await this.requireBatch(tx, scope, account.id, batchId, true);
    if (batch.status !== 'extraido') throw new StatementError('STATEMENT_PDF_BATCH_CLOSED');
    await this.close(tx, scope, batch.id, actor.actorId);
    await actor.audit({
      action: 'bank.statement_pdf_discarded',
      resource: 'reconciliation',
      recordId: batch.id,
      summary: `Extrato em PDF descartado sem importar (${batch.totalLines} linha(s)).`,
      after: { bankAccountId: account.id, layout: batch.layout, totalLines: batch.totalLines },
      scope,
    }, tx);
    return { batchId: batch.id, status: 'descartado' };
  }

  /** Rascunhos `extraido` vencidos → `descartado` (linhas apagadas). Devolve quantos. */
  async expireDrafts(tx: Tx, scope: StatementScope, limit = 100): Promise<number> {
    const expired = await this.deps.pdfs.listExpired(tx, scope, this.now(), limit);
    for (const batch of expired) {
      await this.deps.statements.lockBankAccount(tx, scope, batch.bankAccountId);
      const current = await this.deps.pdfs.getBatch(tx, scope, batch.bankAccountId, batch.id, { forUpdate: true });
      if (current?.status === 'extraido') await this.close(tx, scope, batch.id, PDF_DRAFT_EXPIRY_ACTOR);
    }
    return expired.length;
  }

  private async close(tx: Tx, scope: StatementScope, batchId: string, concludedBy: string): Promise<void> {
    await this.deps.pdfs.markDiscarded(tx, scope, batchId, { concludedBy, concludedAt: this.now() });
    await this.deps.pdfs.deleteLines(tx, scope, batchId);
  }

  private async requireAccount(tx: Tx, scope: StatementScope, bankAccountId: string, options: { allowInactive?: boolean } = {}): Promise<StatementBankAccount> {
    const account = isStatementUuid(bankAccountId) ? await this.deps.statements.findBankAccount(tx, scope, bankAccountId) : null;
    if (!account) throw new StatementError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    if (!account.active && !options.allowInactive) throw new StatementError('STATEMENT_BANK_ACCOUNT_INACTIVE');
    return account;
  }

  private async requireBatch(tx: Tx, scope: StatementScope, bankAccountId: string, batchId: string, forUpdate = false): Promise<PdfBatchRecord> {
    const batch = isStatementUuid(batchId) ? await this.deps.pdfs.getBatch(tx, scope, bankAccountId, batchId, { forUpdate }) : null;
    if (!batch) throw new StatementError('STATEMENT_PDF_BATCH_NOT_FOUND');
    return batch;
  }

  private async view(tx: Tx, scope: StatementScope, batch: PdfBatchRecord): Promise<PdfBatchView> {
    const lines = batch.status === 'extraido' || batch.status === 'conferido' ? await this.deps.pdfs.listLines(tx, scope, batch.id) : [];
    return { ...this.summary(batch, batch.status === 'extraido' ? lines : null), lines: lines.map(lineView) };
  }

  /** Totais: no rascunho, das linhas atuais; fechado, os gravados (a diferença da conferência, se houve). */
  private summary(batch: PdfBatchRecord, lines: readonly PdfLineRecord[] | null): PdfBatchSummaryView {
    const live = lines === null ? null : summarizePdfLines(batch, lines);
    const stored = summarizePdfLines(batch, [{ amountCents: batch.linesSumCents }]);
    const linesSumCents = live?.linesSumCents ?? batch.linesSumCents;
    const differenceCents = live ? live.differenceCents : (batch.reviewDifferenceCents ?? stored.differenceCents);
    return {
      batchId: batch.id,
      bankAccountId: batch.bankAccountId,
      status: batch.status,
      layout: batch.layout,
      fileLabel: batch.fileLabel,
      pageCount: batch.pageCount,
      periodFrom: batch.periodFrom,
      periodTo: batch.periodTo,
      openingBalanceCents: centsOrNull(batch.openingBalanceCents),
      closingBalanceCents: centsOrNull(batch.closingBalanceCents),
      linesSumCents: cents(linesSumCents),
      expectedChangeCents: centsOrNull(stored.expectedChangeCents),
      differenceCents: centsOrNull(differenceCents),
      differenceAccepted: batch.differenceAccepted,
      totalLines: batch.totalLines,
      flaggedLines: batch.flaggedLines,
      skippedZeroLines: batch.skippedZeroLines,
      importId: batch.importId,
      importedLines: batch.importedLines,
      excludedLines: batch.excludedLines,
      createdAt: batch.createdAt,
      createdBy: batch.createdBy,
      reviewedAt: batch.reviewedAt,
      reviewedBy: batch.reviewedBy,
      concludedAt: batch.concludedAt,
      concludedBy: batch.concludedBy,
      expiresAt: batch.expiresAt,
    };
  }
}

function outsidePeriod(batch: PdfBatchRecord, postedOn: string): boolean {
  if (!isValidIsoDate(postedOn)) return true;
  return batch.periodFrom !== null && batch.periodTo !== null && (postedOn < batch.periodFrom || postedOn > batch.periodTo);
}

function lineView(line: PdfLineRecord): PdfLineView {
  return {
    id: line.id,
    lineNo: line.lineNo,
    postedOn: line.postedOn,
    amountCents: centsOrNull(line.amountCents),
    description: line.description,
    document: line.document,
    balanceAfterCents: centsOrNull(line.balanceAfterCents),
    reasons: line.reasons,
    decision: line.decision,
    edited: line.edited,
  };
}
