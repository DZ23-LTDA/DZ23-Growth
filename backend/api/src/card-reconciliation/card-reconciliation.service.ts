import { createHash, randomUUID } from 'node:crypto';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { LONG_DIGIT_RUN, containsCardNumber } from '../pos/tef/card-terminal.port.js';
import { parseAcquirerFile } from './acquirer-file.parser.js';
import { isCardReconId, translateCardReconError } from './card-reconciliation.repository.js';
import { CardReconError } from './card-reconciliation.types.js';
import { matchLine, parcelKey } from './matching.js';

import type { DatabaseTransaction } from '../database/index.js';
import type { CardFinancePort } from './card-finance.js';
import type { CardPaymentRow, CardReconRepository, CardTransactionRef } from './card-reconciliation.repository.js';
import type {
  AcquirerFileRow,
  AcquirerLineKind,
  AcquirerLineRow,
  CardPaymentCandidate,
  CardReconActorContext,
  CardReconScope,
  MatchDecision,
  MatchState,
  MatchView,
  PendingSale,
} from './card-reconciliation.types.js';

/**
 * F5-D5: conciliação de cartões pelo arquivo do adquirente (plano: Tarefa D5; ADR-0008 §7 PEND-83, §9).
 *
 *   importFile  lê o arquivo (leitor estrito, fora da transação), grava arquivo + linhas numa transação (SHA-256 e chave únicos
 *               por empresa: o mesmo arquivo duas vezes, também em corrida, = uma importação) e casa as linhas;
 *   match       casa as linhas do arquivo sem casamento (ou "sem par") — leituras ANTES da transação de escrita; dentro dela só
 *               os índices únicos conferem (uma linha ativa por parcela; corrida → a linha fica para a próxima rodada);
 *   confirm     prévia + `previewHash`; trava os casamentos (T1, na ordem do id) e grava no financeiro da F3 a taxa como
 *               despesa e a transferência do líquido (T7), uma vez por casamento;
 *   undo        desfaz o casamento (motivo; estorna o financeiro se confirmado); o par desfeito não volta sozinho;
 *   pending     "sem par" do arquivo e pagamentos em cartão do PDV sem linha de venda do adquirente depois do prazo.
 *
 * Casamento procura venda em TODAS as unidades da empresa (senão a linha de outra unidade viraria "sem par"); o resultado
 * fica com a unidade da venda e só aparece para quem alcança a unidade (RLS; só o dono vê todas). Casamento, arquivo ou conta
 * fora do alcance responde como inexistente.
 */
export interface CardReconBackend<Tx = unknown> {
  readonly repository: CardReconRepository<Tx>;
  readonly finance: CardFinancePort<Tx>;
  transaction<T>(scope: CardReconScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export type FileSummary = { lines: number; conciliado: number; divergente: number; semPar: number; aguardando: number; confirmados: number };
export type FileView = { file: AcquirerFileRow; summary: FileSummary };
export type ImportResult = FileView & { replayed: boolean; duplicateLines: number };
export type ConfirmItem = {
  matchId: string; version: number; state: MatchState; reasons: string[]; saleId: string; paidOn: string; recordedCents: number; grossCents: number;
  mdrFeeCents: number; advanceFeeCents: number; netCents: number; expenseCents: number; cardAccountId: string; bankAccountId: string; confirmed: boolean;
};
export type ConfirmPreview = { items: ConfirmItem[]; totals: { netCents: number; expenseCents: number }; previewHash: string };

export const MAX_CONFIRM_ITEMS = 50;
export const MAX_CANDIDATES = 20_000;
export const PENDING_WINDOW_DAYS = 90;
/** Tetos das pendências (a resposta diz quando cortou: `salesWithoutLineTruncated`, `unmatchedLinesTruncated`). */
export const PENDING_SALES_LIMIT = 500;
export const PENDING_UNMATCHED_LIMIT = 200;
const PENDING_SCAN_LIMIT = 5_000;
export const SYSTEM_ACTOR = 'sistema:conciliacao-cartoes';
const ID_INFO = { file: 'dz23:f5:card-acquirer-file:v1', line: 'dz23:f5:card-acquirer-line:v1' } as const;

const invalid = (message: string) => new CardReconError('CARD_RECONCILIATION_INVALID', message);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function shiftDays(date: string, days: number): string {
  const [year, month, dayOfMonth] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, dayOfMonth + days)).toISOString().slice(0, 10);
}

/** JSON canônico (chaves em ordem) para o hash da prévia. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function requireKey(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length < 16 || value.trim().length > 128) throw invalid('Chave de envio: use de 16 a 128 caracteres.');
  return value.trim();
}

function requireReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (reason.length < 10 || reason.length > 500) throw new CardReconError('CARD_RECONCILIATION_UNDO_REASON_REQUIRED');
  // O motivo vai para o banco e para a trilha: nada que pareça número de cartão.
  if (LONG_DIGIT_RUN.test(reason) || containsCardNumber(reason)) {
    throw new CardReconError('CARD_RECONCILIATION_UNDO_REASON_REQUIRED', 'O motivo não pode ter número de cartão nem sequência longa de dígitos. Escreva o motivo com palavras.');
  }
  return reason;
}

function requireIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CONFIRM_ITEMS) throw invalid(`Casamentos: escolha de 1 a ${MAX_CONFIRM_ITEMS}.`);
  const ids = value.map((id) => {
    if (!isCardReconId(id)) throw invalid('Casamento: identificador inválido.');
    return id.toLowerCase();
  });
  if (new Set(ids).size !== ids.length) throw invalid('Casamento repetido na lista.');
  return ids.sort();
}

/** Liga as cobranças aprovadas da maquininha aos pagamentos em cartão da mesma venda (forma e valor, na ordem). */
export function buildCandidates(payments: readonly CardPaymentRow[], transactions: readonly CardTransactionRef[], timeZone: string): CardPaymentCandidate[] {
  const free = new Map<string, CardTransactionRef[]>();
  for (const transaction of transactions) free.set(transaction.saleId, [...(free.get(transaction.saleId) ?? []), transaction]);
  return payments.map((payment) => {
    const pool = free.get(payment.saleId) ?? [];
    const index = pool.findIndex((transaction) => transaction.method === payment.method && transaction.amountCents === payment.amountCents);
    const transaction = index >= 0 ? pool.splice(index, 1)[0]! : null;
    return {
      saleId: payment.saleId.toLowerCase(), paymentIndex: payment.paymentIndex, businessUnitId: payment.businessUnitId, saleDate: businessDateOf(new Date(payment.createdAt), timeZone),
      method: payment.method, installments: payment.installments, amountCents: payment.amountCents, saleStatus: payment.status, legacy: payment.legacy,
      cardTransactionId: transaction?.id ?? null, nsu: transaction?.nsu ?? null, authorizationCode: transaction?.authorizationCode ?? null, brand: transaction?.brand ?? null,
    };
  });
}

export class CardReconciliationService<Tx = unknown> {
  private readonly now: () => Date;

  constructor(private readonly backend: CardReconBackend<Tx>, options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  private get repository(): CardReconRepository<Tx> {
    return this.backend.repository;
  }

  private async run<T>(scope: CardReconScope, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.backend.transaction(scope, work);
    } catch (error) {
      throw translateCardReconError(error);
    }
  }

  /** O escopo do casamento: a empresa inteira (todas as unidades), lido numa transação curta antes. */
  private async companyScope(ctx: CardReconActorContext): Promise<CardReconScope> {
    const units = await this.run(ctx.scope, (tx) => this.repository.companyUnitIds(tx, ctx.scope));
    return { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId, businessUnitIds: [...new Set([...(ctx.scope.businessUnitIds ?? []), ...units])].sort() };
  }

  private accountInScope(ctx: CardReconActorContext, id: string): boolean {
    return ctx.bankAccountIds === 'all' || ctx.bankAccountIds.some((account) => account.toLowerCase() === id.toLowerCase());
  }

  /* ------------------------------------------------ importar ------------------------------------------------ */

  async importFile(ctx: CardReconActorContext, input: { fileName: string; bytes: Uint8Array; bankAccountId?: string | null }, idempotencyKey: string): Promise<ImportResult> {
    const key = requireKey(idempotencyKey);
    const bankAccountId = input.bankAccountId ? input.bankAccountId.toLowerCase() : null;
    if (bankAccountId !== null && !isCardReconId(bankAccountId)) throw invalid('Conta bancária: identificador inválido.');
    // Preparar fora: o leitor estrito (recusa inteira, nada gravado) antes de qualquer transação.
    const parsed = parseAcquirerFile({ fileName: input.fileName, bytes: input.bytes });
    const fileName = input.fileName.trim();
    const fingerprint = sha256(`card-acquirer-file:v1:${canonical({ sha: parsed.contentSha256, bank: bankAccountId, name: fileName })}`);
    const fileId = deterministicUuid(ID_INFO.file, [ctx.scope.tenantId, ctx.scope.companyId, key]);
    if (bankAccountId !== null && !this.accountInScope(ctx, bankAccountId)) throw new CardReconError('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');

    const replayOrConflict = async (tx: Tx): Promise<AcquirerFileRow | null> => {
      const byKey = await this.repository.fileByKey(tx, ctx.scope, key);
      if (byKey) {
        if (byKey.requestFingerprint !== fingerprint) throw new CardReconError('CARD_RECONCILIATION_IDEMPOTENCY_CONFLICT');
        return byKey;
      }
      const bySha = await this.repository.fileBySha(tx, ctx.scope, parsed.contentSha256);
      if (bySha) throw new CardReconError('CARD_FILE_ALREADY_IMPORTED', undefined, { fileId: bySha.id });
      return null;
    };

    const written = await this.run(ctx.scope, async (tx) => {
      if (bankAccountId !== null && !(await this.backend.finance.bankAccountUsable(tx, ctx.scope, bankAccountId))) {
        throw new CardReconError('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');
      }
      const existing = await replayOrConflict(tx);
      if (existing) return { file: existing, replayed: true, inserted: 0 };
      const inserted = await this.repository.insertFile(tx, ctx.scope, {
        id: fileId, acquirerDocument: parsed.acquirerDocument, fileName, contentSha256: parsed.contentSha256, sizeBytes: parsed.sizeBytes,
        lineCount: parsed.lines.length, bankAccountId, idempotencyKey: key, requestFingerprint: fingerprint, createdBy: ctx.actorId,
      });
      if (!inserted) {
        // Corrida: a outra importação gravou primeiro (o índice único esperou o COMMIT dela).
        const winner = await replayOrConflict(tx);
        if (winner) return { file: winner, replayed: true, inserted: 0 };
        throw new CardReconError('CARD_FILE_ALREADY_IMPORTED');
      }
      const lines = parsed.lines.map((line) => ({ ...line, id: deterministicUuid(ID_INFO.line, [ctx.scope.tenantId, ctx.scope.companyId, fileId, String(line.lineNumber)]) }));
      const count = await this.repository.insertLines(tx, ctx.scope, fileId, lines, ctx.actorId);
      const file = await this.repository.file(tx, ctx.scope, fileId);
      if (!file) throw new Error('CARD_FILE_NOT_READ_BACK');
      await ctx.audit({
        action: 'card_reconciliation.file.imported', resource: 'card_acquirer_files', recordId: fileId,
        summary: `Arquivo do adquirente importado: ${parsed.lines.length} linha(s), ${parsed.lines.length - count} já existente(s) em outro arquivo`,
        after: { fileName, acquirerDocument: parsed.acquirerDocument, contentSha256: parsed.contentSha256, lines: parsed.lines.length, newLines: count, bankAccountId },
      }, this.backend.auditTransaction(tx));
      return { file, replayed: false, inserted: count };
    });
    // Casar SEMPRE, também no replay (FIX-O5 D-13): arquivo e linhas ficam numa transação e o casamento noutra; se o casamento
    // falhou na 1ª vez, o reenvio com a mesma chave casa agora. `matchFile` só pega linha sem casamento ou "sem par" (idempotente).
    await this.matchFile(ctx, written.file.id);
    const view = await this.fileView(ctx, written.file.id);
    return { ...view, replayed: written.replayed, duplicateLines: written.replayed ? 0 : parsed.lines.length - written.inserted };
  }

  /* ------------------------------------------------ casar --------------------------------------------------- */

  async match(ctx: CardReconActorContext, fileId: string): Promise<FileView> {
    if (!isCardReconId(fileId)) throw new CardReconError('CARD_FILE_NOT_FOUND');
    await this.matchFile(ctx, fileId.toLowerCase());
    return this.fileView(ctx, fileId.toLowerCase());
  }

  private async matchFile(ctx: CardReconActorContext, fileId: string): Promise<void> {
    const scope = await this.companyScope(ctx);
    // Preparar fora: leituras (linhas, candidatos, parcelas tomadas, configuração) numa transação só de leitura.
    const prepared = await this.run(scope, async (tx) => {
      const file = await this.repository.file(tx, scope, fileId);
      if (!file) throw new CardReconError('CARD_FILE_NOT_FOUND');
      const lines = (await this.repository.fileLines(tx, scope, fileId)).filter((item) => item.active === null || item.active.state === 'sem_par');
      if (lines.length === 0) return null;
      const dates = lines.map((item) => item.line.saleDate).sort();
      const range = { from: `${shiftDays(dates[0]!, -2)}T00:00:00.000Z`, to: `${shiftDays(dates[dates.length - 1]!, 3)}T00:00:00.000Z` };
      const payments = await this.repository.cardPayments(tx, scope, range, MAX_CANDIDATES + 1);
      if (payments.length > MAX_CANDIDATES) throw new CardReconError('CARD_FILE_TOO_WIDE');
      const saleIds = [...new Set(payments.map((payment) => payment.saleId))];
      const candidates = buildCandidates(payments, await this.repository.cardTransactions(tx, scope, saleIds), await this.repository.timeZone(tx, scope));
      return {
        lines, candidates, taken: await this.repository.takenParcels(tx, scope, saleIds), feeConfig: await this.repository.feeConfig(tx, scope),
        undone: await this.repository.undonePairs(tx, scope, lines.map((item) => item.line.id)),
      };
    });
    if (!prepared) return;
    const decisions: Array<{ line: AcquirerLineRow; activeId: string | null; activeVersion: number; decision: MatchDecision }> = [];
    const taken = new Set(prepared.taken);
    for (const item of prepared.lines) {
      const decision = matchLine(item.line, prepared.candidates, { taken, excluded: prepared.undone.get(item.line.id) ?? new Set(), feeConfig: prepared.feeConfig });
      if (decision.candidate) taken.add(parcelKey(decision.candidate.saleId, decision.candidate.paymentIndex, item.line.kind, item.line.installmentNumber));
      if (item.active !== null && decision.state === 'sem_par') continue;
      decisions.push({ line: item.line, activeId: item.active?.id ?? null, activeVersion: item.active?.version ?? 0, decision });
    }
    if (decisions.length === 0) return;
    // Conferir dentro: os índices únicos (linha ativa, parcela ativa) decidem a corrida; o "sem par" antigo só sai se ainda é o mesmo.
    await this.run(scope, async (tx) => {
      const counts = { conciliado: 0, divergente: 0, sem_par: 0, recasadas: 0, ignoradas: 0 };
      for (const { line, activeId, activeVersion, decision } of decisions) {
        if (activeId !== null) {
          const [current] = await this.repository.matches(tx, scope, [activeId], true);
          if (!current || current.undoneAt !== null || current.version !== activeVersion) {
            counts.ignoradas += 1;
            continue;
          }
          await this.repository.updateMatch(tx, scope, activeId, activeVersion, {
            undoneAt: this.now().toISOString(), undoneBy: SYSTEM_ACTOR, undoReason: 'Recasado: a venda do PDV apareceu depois da importação do arquivo.',
          }, SYSTEM_ACTOR);
          counts.recasadas += 1;
        }
        const inserted = await this.repository.insertMatch(tx, scope, {
          id: randomUUID(), lineId: line.id, kind: line.kind, installmentNumber: line.installmentNumber, saleId: decision.candidate?.saleId ?? null,
          paymentIndex: decision.candidate?.paymentIndex ?? null, cardTransactionId: decision.candidate?.cardTransactionId ?? null, rule: decision.rule, state: decision.state,
          reasons: decision.reasons, confidence: decision.confidence, expectedGrossCents: decision.expectedGrossCents, differenceCents: decision.differenceCents,
          contractedFeeCents: decision.contractedFeeCents, feeDifferenceCents: decision.feeDifferenceCents, legacyRounding: decision.legacyRounding, createdBy: ctx.actorId,
        });
        if (inserted) counts[decision.state] += 1;
        else counts.ignoradas += 1;
      }
      await ctx.audit({
        action: 'card_reconciliation.matched', resource: 'card_acquirer_files', recordId: fileId,
        summary: `Casamento das linhas do adquirente: ${counts.conciliado} conciliada(s), ${counts.divergente} divergente(s), ${counts.sem_par} sem par`,
        after: counts,
      }, this.backend.auditTransaction(tx));
    });
  }

  /* ------------------------------------------------ ler ----------------------------------------------------- */

  private async fileView(ctx: CardReconActorContext, fileId: string): Promise<FileView> {
    return this.run(ctx.scope, async (tx) => {
      const file = await this.repository.file(tx, ctx.scope, fileId);
      if (!file) throw new CardReconError('CARD_FILE_NOT_FOUND');
      const lines = await this.repository.fileLines(tx, ctx.scope, fileId);
      const summary: FileSummary = { lines: lines.length, conciliado: 0, divergente: 0, semPar: 0, aguardando: 0, confirmados: 0 };
      for (const { active } of lines) {
        if (active === null) summary.aguardando += 1;
        else if (active.state === 'sem_par') summary.semPar += 1;
        else summary[active.state] += 1;
        if (active?.confirmedAt) summary.confirmados += 1;
      }
      return { file, summary };
    });
  }

  getFile(ctx: CardReconActorContext, id: string): Promise<FileView> {
    if (!isCardReconId(id)) return Promise.reject(new CardReconError('CARD_FILE_NOT_FOUND'));
    return this.fileView(ctx, id.toLowerCase());
  }

  listFiles(ctx: CardReconActorContext, limit = 50): Promise<AcquirerFileRow[]> {
    return this.run(ctx.scope, (tx) => this.repository.listFiles(tx, ctx.scope, limit));
  }

  async listMatches(ctx: CardReconActorContext, query: { fileId?: string; state?: MatchState; kind?: AcquirerLineKind; limit?: number; cursor?: string }) {
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    const limit = query.limit ?? 50;
    const items = await this.run(ctx.scope, (tx) => this.repository.listMatches(tx, ctx.scope, {
      limit, ...(query.fileId ? { fileId: query.fileId.toLowerCase() } : {}), ...(query.state ? { state: query.state } : {}), ...(query.kind ? { kind: query.kind } : {}),
      ...(cursor ? { cursor } : {}),
    }));
    const last = items[items.length - 1];
    return { items, nextCursor: items.length === limit && last ? encodeCursor(last.createdAt, last.id) : null };
  }

  async getMatch(ctx: CardReconActorContext, id: string): Promise<MatchView> {
    if (!isCardReconId(id)) throw new CardReconError('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    const [match] = await this.run(ctx.scope, (tx) => this.repository.matches(tx, ctx.scope, [id], false));
    if (!match) throw new CardReconError('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    return match;
  }

  /* ------------------------------------------------ confirmar ----------------------------------------------- */

  private async plan(tx: Tx, ctx: CardReconActorContext, ids: string[], lock: boolean): Promise<{ preview: ConfirmPreview; rows: MatchView[] }> {
    const rows = await this.repository.matches(tx, ctx.scope, ids, lock);
    if (rows.length !== ids.length) throw new CardReconError('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    const cardAccountId = await this.backend.finance.cardAccountId(tx, ctx.scope);
    if (!this.accountInScope(ctx, cardAccountId)) throw new CardReconError('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');
    const files = new Map<string, AcquirerFileRow | null>();
    const items: ConfirmItem[] = [];
    for (const row of rows) {
      if (row.undoneAt !== null) throw new CardReconError('CARD_RECONCILIATION_ALREADY_UNDONE', undefined, { matchId: row.id });
      if (row.kind !== 'liquidacao' || row.state === 'sem_par' || row.saleId === null || row.expectedGrossCents === null || row.line.paidDate === null) {
        throw new CardReconError('CARD_RECONCILIATION_NOT_CONFIRMABLE', undefined, { matchId: row.id });
      }
      const expenseCents = row.expectedGrossCents - row.line.netCents;
      if (expenseCents < 0) {
        throw new CardReconError('CARD_RECONCILIATION_NOT_CONFIRMABLE',
          'O líquido pago pelo adquirente é maior que o valor registrado no PDV. Confira a venda e trate a diferença no Financeiro.', { matchId: row.id });
      }
      if (!files.has(row.line.fileId)) files.set(row.line.fileId, await this.repository.file(tx, ctx.scope, row.line.fileId));
      const bankAccountId = (files.get(row.line.fileId)?.bankAccountId ?? cardAccountId).toLowerCase();
      if (!this.accountInScope(ctx, bankAccountId)) throw new CardReconError('CARD_RECONCILIATION_BANK_ACCOUNT_NOT_FOUND');
      items.push({
        matchId: row.id, version: row.version, state: row.state, reasons: [...row.reasons], saleId: row.saleId, paidOn: row.line.paidDate,
        recordedCents: row.expectedGrossCents, grossCents: row.line.grossCents, mdrFeeCents: row.line.mdrFeeCents, advanceFeeCents: row.line.advanceFeeCents,
        netCents: row.line.netCents, expenseCents, cardAccountId: row.cardAccountId ?? cardAccountId, bankAccountId: row.bankAccountId ?? bankAccountId,
        confirmed: row.confirmedAt !== null,
      });
    }
    const previewHash = sha256(`card-reconciliation-confirm:v1:${canonical(items.map(({ confirmed: _confirmed, ...item }) => item))}`);
    const totals = items.reduce((sum, item) => ({ netCents: sum.netCents + item.netCents, expenseCents: sum.expenseCents + item.expenseCents }), { netCents: 0, expenseCents: 0 });
    return { preview: { items, totals, previewHash }, rows };
  }

  async confirmPreview(ctx: CardReconActorContext, matchIds: unknown): Promise<ConfirmPreview> {
    const ids = requireIds(matchIds);
    return (await this.run(ctx.scope, (tx) => this.plan(tx, ctx, ids, false))).preview;
  }

  async confirm(ctx: CardReconActorContext, input: { matchIds: unknown; previewHash: unknown; acceptDivergence?: boolean | undefined }): Promise<{ items: MatchView[]; replayed: boolean }> {
    const ids = requireIds(input.matchIds);
    if (typeof input.previewHash !== 'string' || !/^[0-9a-f]{64}$/u.test(input.previewHash)) throw invalid('Use o previewHash da prévia.');
    const previewHash = input.previewHash;
    return this.run(ctx.scope, async (tx) => {
      // T1: os casamentos (documento de origem), travados na ordem do id; depois só escrita no financeiro e no casamento (T7).
      const { preview, rows } = await this.plan(tx, ctx, ids, true);
      if (preview.items.every((item) => item.confirmed)) return { items: rows, replayed: true };
      if (preview.previewHash !== previewHash || preview.items.some((item) => item.confirmed)) throw new CardReconError('CARD_RECONCILIATION_PREVIEW_STALE');
      if (input.acceptDivergence !== true && preview.items.some((item) => item.state === 'divergente')) throw new CardReconError('CARD_RECONCILIATION_DIVERGENCE_NOT_ACCEPTED');
      const at = this.now().toISOString();
      for (const item of preview.items) {
        const row = rows.find((candidate) => candidate.id === item.matchId)!;
        const effects = await this.backend.finance.apply(tx, ctx.scope, {
          matchId: item.matchId, paidOn: item.paidOn, expenseCents: item.expenseCents, netCents: item.netCents, cardAccountId: item.cardAccountId, bankAccountId: item.bankAccountId,
          actorId: ctx.actorId, description: `Cartão ${row.line.brand} ${row.line.method} NSU ${row.line.nsu} parcela ${row.line.installmentNumber}/${row.line.installmentsTotal}`,
        });
        const updated = await this.repository.updateMatch(tx, ctx.scope, item.matchId, item.version, {
          confirmedAt: at, confirmedBy: ctx.actorId, cardAccountId: item.cardAccountId, bankAccountId: item.bankAccountId === item.cardAccountId ? null : item.bankAccountId,
          expenseCents: item.expenseCents, feeDocumentId: effects.feeDocumentId, feeSettlementId: effects.feeSettlementId, transferId: effects.transferId,
        }, ctx.actorId);
        if (!updated) throw new CardReconError('CARD_RECONCILIATION_CONCURRENT_UPDATE');
        await ctx.audit({
          action: 'card_reconciliation.confirmed', resource: 'card_reconciliation_matches', recordId: item.matchId,
          summary: `Liquidação do cartão baixada no financeiro: líquido ${item.netCents} centavos, taxa ${item.expenseCents} centavos`,
          after: { saleId: item.saleId, paidOn: item.paidOn, netCents: item.netCents, expenseCents: item.expenseCents, recordedCents: item.recordedCents,
            divergenceAccepted: item.state === 'divergente', ...effects },
        }, this.backend.auditTransaction(tx));
      }
      return { items: await this.repository.matches(tx, ctx.scope, ids, false), replayed: false };
    });
  }

  /* ------------------------------------------------ desfazer ------------------------------------------------ */

  async undo(ctx: CardReconActorContext, id: string, input: { reason: unknown }): Promise<{ match: MatchView; replayed: boolean }> {
    if (!isCardReconId(id)) throw new CardReconError('CARD_RECONCILIATION_MATCH_NOT_FOUND');
    const reason = requireReason(input.reason);
    return this.run(ctx.scope, async (tx) => {
      const [row] = await this.repository.matches(tx, ctx.scope, [id], true);
      if (!row) throw new CardReconError('CARD_RECONCILIATION_MATCH_NOT_FOUND');
      if (row.undoneAt !== null) {
        if (row.undoReason === reason && row.undoneBy === ctx.actorId) return { match: row, replayed: true };
        throw new CardReconError('CARD_RECONCILIATION_ALREADY_UNDONE');
      }
      if (row.confirmedAt !== null) {
        await this.backend.finance.reverse(tx, ctx.scope, {
          matchId: row.id, reason, actorId: ctx.actorId, feeDocumentId: row.feeDocumentId, feeSettlementId: row.feeSettlementId, transferId: row.transferId,
        });
      }
      const updated = await this.repository.updateMatch(tx, ctx.scope, row.id, row.version, { undoneAt: this.now().toISOString(), undoneBy: ctx.actorId, undoReason: reason }, ctx.actorId);
      if (!updated) throw new CardReconError('CARD_RECONCILIATION_CONCURRENT_UPDATE');
      await ctx.audit({
        action: 'card_reconciliation.undone', resource: 'card_reconciliation_matches', recordId: row.id,
        summary: `Casamento do cartão desfeito${row.confirmedAt ? ' (financeiro estornado)' : ''}: ${reason}`.slice(0, 500),
        before: { state: row.state, saleId: row.saleId, confirmed: row.confirmedAt !== null }, after: { reason, financeReversed: row.confirmedAt !== null },
      }, this.backend.auditTransaction(tx));
      const [after] = await this.repository.matches(tx, ctx.scope, [row.id], false);
      return { match: after!, replayed: false };
    });
  }

  /* ------------------------------------------------ pendências ---------------------------------------------- */

  /**
   * Pendências. As listas têm teto (`PENDING_SALES_LIMIT` vendas, `PENDING_UNMATCHED_LIMIT` linhas sem par); passou do teto,
   * a flag `*Truncated` avisa que a lista NÃO está completa (FIX-O5 D-19) — a tela não pode mostrá-la como se estivesse.
   */
  async pending(ctx: CardReconActorContext, query: { days?: number } = {}): Promise<{
    asOf: string; cutoffDate: string; salesWithoutLine: PendingSale[]; salesWithoutLineTruncated: boolean; unmatchedLines: MatchView[]; unmatchedLinesTruncated: boolean;
  }> {
    const days = query.days ?? 3;
    if (!Number.isSafeInteger(days) || days < 1 || days > 60) throw invalid('Prazo: de 1 a 60 dias.');
    return this.run(ctx.scope, async (tx) => {
      const timeZone = await this.repository.timeZone(tx, ctx.scope);
      const asOf = businessDateOf(this.now(), timeZone);
      const cutoffDate = shiftDays(asOf, -days);
      const fromDate = shiftDays(cutoffDate, -PENDING_WINDOW_DAYS);
      const rows = await this.repository.paymentsWithoutSaleLine(tx, ctx.scope, { from: `${shiftDays(fromDate, -1)}T00:00:00.000Z`, to: `${shiftDays(cutoffDate, 2)}T00:00:00.000Z` },
        PENDING_SCAN_LIMIT + 1);
      const inWindow = rows
        .map((row) => ({ row, saleDate: businessDateOf(new Date(row.createdAt), timeZone) }))
        .filter(({ saleDate }) => saleDate >= fromDate && saleDate <= cutoffDate);
      // Cortada se passou do teto da lista OU se a leitura bateu no teto (pode haver mais na janela além do que foi lido).
      const salesWithoutLineTruncated = inWindow.length > PENDING_SALES_LIMIT || rows.length > PENDING_SCAN_LIMIT;
      const salesWithoutLine = inWindow
        .slice(0, PENDING_SALES_LIMIT)
        .map(({ row, saleDate }) => ({ saleId: row.saleId, paymentIndex: row.paymentIndex, businessUnitId: row.businessUnitId, saleDate, method: row.method,
          installments: row.installments, amountCents: row.amountCents }));
      const unmatched = await this.repository.listMatches(tx, ctx.scope, { state: 'sem_par', limit: PENDING_UNMATCHED_LIMIT + 1 });
      return {
        asOf, cutoffDate, salesWithoutLine, salesWithoutLineTruncated,
        unmatchedLines: unmatched.slice(0, PENDING_UNMATCHED_LIMIT), unmatchedLinesTruncated: unmatched.length > PENDING_UNMATCHED_LIMIT,
      };
    });
  }
}

/** Cursor da lista (instante + id do último casamento), em base64url. */
export function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url');
}

export function decodeCursor(value: string): { createdAt: string; id: string } {
  const [createdAt, id] = Buffer.from(value, 'base64url').toString('utf8').split('|');
  if (!createdAt || !id || !isCardReconId(id) || Number.isNaN(Date.parse(createdAt))) throw invalid('Cursor inválido. Recarregue a lista.');
  return { createdAt, id: id.toLowerCase() };
}
