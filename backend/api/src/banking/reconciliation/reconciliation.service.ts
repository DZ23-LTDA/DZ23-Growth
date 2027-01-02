import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';

import { accountingEventId, competenceOf, infoLines } from '../../accounting-events/index.js';
import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';

import { installmentVisible, isAccountVisible, titleVisibilities } from '../../finance/ledger/title-visibility.js';
import { existingSettlementWindow, suggest, suggestedTotal } from './reconciliation-engine.js';
import { DrizzleFinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import { DrizzleReconciliationRepository, ReconciliationIdempotencyConflict, isReconciliationUuid, translateReconciliationError } from './reconciliation.repository.js';
import { ReconciliationError } from './reconciliation.types.js';
import { directionOfAmount, learnMatchText, ruleMatches } from './rule-matcher.js';

import type { FinanceDirection, FinancePaymentMethod } from '../../../../shared/src/finance.js';
import type { AccountingEventDraft } from '../../accounting-events/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceLedgerRepository } from '../../finance/ledger/ledger.repository.js';
import type { FinanceActor, FinanceLedgerAuditWriter, FinanceLedgerService } from '../../finance/ledger/ledger.service.js';
import type { TitleVisibility } from '../../finance/ledger/ledger.types.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { StatementHooks } from '../statements/statement-import.service.js';
import type { ReconciliationRepository } from './reconciliation.repository.js';
import type {
  BankTransactionView,
  Candidates,
  NewReconciliation,
  ReconciliationItem,
  ReconciliationKind,
  ReconciliationRecord,
  ReconciliationRule,
  ReconciliationSuggestion,
  ReconciliationView,
  ReconciliationVisibility,
  SuggestedInstallment,
  TitleVisibilityFields,
} from './reconciliation.types.js';

/**
 * F3-D4: serviço de conciliação. Toda escrita roda na transação de quem chama (`tx`, já no escopo da
 * empresa), passa pelo `FinanceLedgerService` (baixa, estorno, título, transferência — com o razão e a
 * trilha dele) e grava a conciliação (só inserção) e o evento `reconciliation.*` na MESMA transação.
 *
 * Regras que importam (risco nº 1 do plano, "baixa em dobro do mesmo dinheiro"):
 *  - dinheiro que JÁ tem baixa (aviso da cobrança, manual, PDV) só é LIGADO (`baixa_existente`); pedir
 *    `baixa_nova` de parcela com baixa livre do mesmo dinheiro → 409 `RECONCILIATION_EXISTING_SETTLEMENT`;
 *  - a mesma baixa liga UMA linha só; uma conciliação ATIVA por linha (o banco confere de novo, com trava);
 *  - linha com irmã (`duplicate_of`: a mesma transação pelo arquivo e pelo Open Finance) conciliada com
 *    dinheiro → só pode ser ignorada (409 `RECONCILIATION_DUPLICATE_RECONCILED`); a automática nunca toca
 *    linha com irmã;
 *  - soma das baixas ≠ valor da linha → 422 `RECONCILIATION_AMOUNT_MISMATCH` (a diferença vai como multa,
 *    juros ou desconto em cada parcela).
 * Escopo de CONTA do perfil: linha de conta fora do escopo responde 404 (como inexistente); centro de
 * custo e conta dos títulos são conferidos pelo serviço do razão (403 `FINANCE_SCOPE_DENIED`).
 * Desfazer exige motivo (5 a 500): estorna as baixas criadas pela conciliação, estorna a transferência,
 * cancela o título criado (se não tiver outra baixa), devolve a linha para `pendente`; baixa que já
 * existia (`baixa_existente`) NÃO é estornada, só desligada. Nada é desfeito sozinho.
 * Automático (`autoReconcile`, gancho da importação e da sincronização): só regra `conciliar_automatico`,
 * uma regra só casando, nenhuma baixa existente para o dinheiro, nenhuma parcela com o mesmo valor e
 * vencimento perto (fica para a pessoa); ator `sistema:conciliacao`, `auto = true`, desfazível.
 */
export const RECONCILIATION_SYSTEM_ACTOR = 'sistema:conciliacao';
export const MAX_BATCH_ITEMS = 200;
const MAX_LINKED_SETTLEMENTS = 20;
const MAX_INSTALLMENTS = 360;

export type ReconciliationActor = { actorId: string; access: EffectiveAccess | 'system' };

export interface ReconciliationServiceDeps<Tx> {
  store: ReconciliationRepository<Tx>;
  /** Leituras do razão (parcela e título) para conferir direção e o que desfazer. */
  ledgerRepository: FinanceLedgerRepository<Tx>;
  ledger: FinanceLedgerService<Tx>;
  /** Grava o evento na trilha na transação da mudança (a mesma assinatura do razão). */
  audit: FinanceLedgerAuditWriter<Tx>;
  /** Ponto de salvamento: erro dentro desfaz só o que foi feito nele. */
  savepoint<T>(tx: Tx, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação própria no escopo da empresa (lote: cada item na sua). */
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  now?: () => Date;
}

export type SuggestionMap = Map<string, ReconciliationSuggestion[]>;

export interface ConfirmInput {
  transactionId: string;
  kind: 'baixa_existente' | 'baixa_nova';
  settlementIds?: string[];
  installments?: SuggestedInstallment[];
  learnRule?: boolean;
  idempotencyKey: string;
}

export interface CreateTitleInput {
  transactionId: string;
  partyId?: string;
  categoryId: string;
  costCenterId?: string;
  description: string;
  learnRule?: boolean;
  /** Regra que propôs o título (conta mais um uso dela). */
  ruleId?: string;
  idempotencyKey: string;
}

type WriteOptions = { auto: boolean; ruleId: string | null; confidence: number };
const LINE_TREATED_NOTE = 'A linha do extrato já foi tratada na conciliação.';
const LINE_UNDONE_NOTE = 'A conciliação da linha do extrato foi desfeita.';
const MANUAL: WriteOptions = { auto: false, ruleId: null, confidence: 100 };

const ID_INFO = { reconciliation: 'dz23:fin-reconciliation:v1', pair: 'dz23:fin-reconciliation-pair:v1', rule: 'dz23:fin-reconciliation-rule:v1' } as const;
const lower = (value: string) => value.toLowerCase();
const invalid = (message: string) => new ReconciliationError('RECONCILIATION_INPUT_INVALID', message);

function requireKey(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || value.length > 200) throw invalid('Chave de idempotência: use de 8 a 200 caracteres.');
  return value;
}

function requireId(value: unknown, label: string): string {
  if (!isReconciliationUuid(value)) throw invalid(`${label}: identificador inválido.`);
  return lower(value);
}

function requireText(value: unknown, label: string, min: number, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length < min || text.length > max) throw invalid(`${label}: de ${min} a ${max} caracteres.`);
  return text;
}

function cents(value: unknown, label: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw invalid(`${label}: centavos inteiros${min > 0 ? ' maiores que zero' : ''}.`);
  return value;
}

function shiftDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function daysBetween(left: string, right: string): number {
  return Math.round((Date.parse(`${right}T00:00:00Z`) - Date.parse(`${left}T00:00:00Z`)) / 86_400_000);
}

/** Contas que o ator alcança: sistema e dono → todas; perfil → a lista do escopo (malformado → nenhuma). */
function actorAccounts(actor: ReconciliationActor): 'all' | ReadonlySet<string> {
  if (actor.access === 'system') return 'all';
  const access = actor.access as Partial<EffectiveAccess> | undefined;
  if (!access || typeof access !== 'object') return new Set();
  if (access.isOwner === true) return 'all';
  const ids = access.scopes?.bankAccountIds;
  if (ids === 'all') return 'all';
  return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').map(lower) : []);
}

/** Visibilidade de sugestões do ator (títulos por direção, B5, e contas do perfil). */
export function reconciliationVisibilityOf(actor: ReconciliationActor): ReconciliationVisibility {
  if (actor.access === 'system' || actor.access.isOwner === true) return 'all';
  const accounts = actorAccounts(actor);
  return { titles: titleVisibilities(actor.actorId, actor.access), bankAccountIds: accounts === 'all' ? 'all' : [...accounts] };
}

function titleVisibleTo(visibility: ReconciliationVisibility, direction: FinanceDirection, row: TitleVisibilityFields): boolean {
  if (visibility === 'all') return true;
  const titles: TitleVisibility | null = visibility.titles[direction];
  if (!titles) return false;
  return installmentVisible({ ownerId: row.ownerId, expectedBankAccountId: row.expectedBankAccountId }, row.costCenterIds.map((costCenterId) => ({ costCenterId })), titles);
}

function accountVisibleTo(visibility: ReconciliationVisibility, bankAccountId: string): boolean {
  if (visibility === 'all' || visibility.bankAccountIds === 'all') return true;
  return isAccountVisible(bankAccountId, { costCenterIds: 'all', bankAccountIds: visibility.bankAccountIds });
}

const SAME_INSTALLMENTS = (left: readonly SuggestedInstallment[], right: readonly SuggestedInstallment[]) => left.length === right.length
  && left.every((item, index) => {
    const other = right[index]!;
    return lower(item.installmentId) === lower(other.installmentId) && item.principalCents === other.principalCents && item.fineCents === other.fineCents
      && item.interestCents === other.interestCents && item.discountCents === other.discountCents;
  });

export class ReconciliationService<Tx = unknown> {
  constructor(private readonly deps: ReconciliationServiceDeps<Tx>) {}

  /* ------------------------------------------- leitura ---------------------------------------- */

  /** Sugestões por linha (só linhas de contas visíveis; linha já conciliada → lista vazia). */
  suggestions(tx: Tx, scope: FinanceScope, visibility: ReconciliationVisibility, transactionIds: string[]): Promise<SuggestionMap> {
    return this.guard(async () => {
      const ids = [...new Set(transactionIds.filter(isReconciliationUuid).map(lower))].slice(0, 500);
      const lines = (await this.deps.store.lockTransactions(tx, scope, ids, { lock: false })).filter((line) => accountVisibleTo(visibility, line.bankAccountId));
      const rules = await this.deps.store.listRules(tx, scope, { active: true });
      const pending = lines.filter((line) => line.status === 'pendente');
      const candidates = await this.candidatesOf(tx, scope, visibility, pending);
      return new Map(lines.map((line) => [line.id, line.status === 'pendente' ? suggest(line, candidates.get(line.id)!, rules) : []]));
    });
  }

  /* ------------------------------------------- escrita ---------------------------------------- */

  confirm(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: ConfirmInput): Promise<ReconciliationView> {
    return this.guard(() => this.confirmIn(tx, actor, scope, input, MANUAL));
  }

  createTitleAndReconcile(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: CreateTitleInput): Promise<ReconciliationView> {
    return this.guard(() => this.createTitleIn(tx, actor, scope, input, MANUAL));
  }

  reconcileTransfer(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: { transactionId: string; counterpartTransactionId: string; idempotencyKey: string }): Promise<ReconciliationView> {
    return this.guard(() => this.transferIn(tx, actor, scope, input));
  }

  ignore(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: { transactionId: string; reason: string }): Promise<ReconciliationView> {
    return this.guard(async () => {
      const reason = requireText(input?.reason, 'Motivo', 3, 500);
      const line = await this.requireLine(tx, actor, scope, input.transactionId);
      this.assertPending(line);
      const key = `ignorar:${line.id}:${await this.deps.store.countReconciliations(tx, scope, line.id)}`;
      const id = this.reconciliationId(scope, key);
      return this.write(tx, actor, scope, { action: 'reconciliation.ignore', summary: `Lançamento do extrato ignorado: ${reason}`, line,
        row: { id, bankTransactionId: line.id, groupId: id, kind: 'ignorada', auto: false, ruleId: null, confidence: 100, note: reason, idempotencyKey: key, createdBy: actor.actorId },
        items: [], status: 'ignorada' });
    });
  }

  /** Lote: cada item na SUA transação; o que falhar volta com o código e os outros concluem. */
  async confirmBatch(actor: ReconciliationActor, scope: FinanceScope, items: Array<{ transactionId: string; suggestionIndex: number }>): Promise<Array<{ transactionId: string; ok: boolean; code?: string }>> {
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_ITEMS) throw invalid(`Lote: de 1 a ${MAX_BATCH_ITEMS} lançamentos.`);
    const results: Array<{ transactionId: string; ok: boolean; code?: string }> = [];
    for (const item of items) {
      const transactionId = String(item?.transactionId ?? '');
      try {
        await this.deps.transaction(scope, (tx) => this.guard(async () => {
          const index = item.suggestionIndex;
          if (!Number.isInteger(index) || index < 0 || index > 50) throw invalid('Sugestão: escolha pela posição (0 a 50).');
          const line = await this.requireLine(tx, actor, scope, transactionId);
          this.assertPending(line);
          const chosen = (await this.suggestions(tx, scope, reconciliationVisibilityOf(actor), [line.id])).get(line.id)?.[index];
          if (!chosen) throw new ReconciliationError('RECONCILIATION_SUGGESTION_NOT_FOUND');
          await this.applySuggestion(tx, actor, scope, line, chosen, `lote:${line.id}:${await this.deps.store.countReconciliations(tx, scope, line.id)}`);
        }));
        results.push({ transactionId, ok: true });
      } catch (error) {
        const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'RECONCILIATION_ITEM_FAILED';
        results.push({ transactionId, ok: false, code });
      }
    }
    return results;
  }

  undo(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: { reconciliationId: string; reason: string }): Promise<ReconciliationView> {
    return this.guard(async () => {
      const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
      if (reason.length < 5 || reason.length > 500) throw new ReconciliationError('RECONCILIATION_UNDO_REASON_REQUIRED');
      const seen = isReconciliationUuid(input.reconciliationId) ? await this.deps.store.findReconciliation(tx, scope, input.reconciliationId) : null;
      if (!seen) throw new ReconciliationError('RECONCILIATION_NOT_FOUND');
      const lines = await this.deps.store.lockTransactions(tx, scope, (await this.deps.store.listGroup(tx, scope, seen.groupId)).map((row) => row.bankTransactionId));
      // FIX-F6-RISCO: a decisão usa a conciliação relida com as linhas travadas; outra pessoa pode ter desfeito enquanto esta esperava.
      const record = (await this.deps.store.findReconciliation(tx, scope, seen.id))!;
      const group = await this.deps.store.listGroup(tx, scope, record.groupId);
      const accounts = actorAccounts(actor);
      if (accounts !== 'all' && lines.some((line) => !accounts.has(lower(line.bankAccountId)))) throw new ReconciliationError('RECONCILIATION_NOT_FOUND');
      const active = group.filter((row) => row.undone === null);
      if (record.undone !== null || active.length === 0) throw new ReconciliationError('RECONCILIATION_ALREADY_UNDONE');
      const ledgerActor = this.ledgerActor(actor);
      // FIX-F6-RISCO: todas as parcelas e títulos dos estornos de uma vez, na ordem do financeiro (o laço abaixo segue a ordem dos itens).
      const settlementIds = active.filter((row) => row.kind === 'baixa_nova' || row.kind === 'titulo_novo')
        .flatMap((row) => row.items.flatMap((item) => (item.settlementId ? [item.settlementId] : [])));
      if (settlementIds.length > 0) await this.lockInstallmentsAndTitles(tx, scope, await this.deps.store.settlementLookup(tx, scope, { ids: settlementIds }));
      await this.deps.savepoint(tx, async (inner) => {
        // F3-FIX16 (M2): o "desfeito" é gravado ANTES dos estornos — a baixa conciliada só é estornada com a conciliação
        // desfeita (o razão e o banco recusam o estorno de baixa ligada a conciliação ativa).
        for (const row of active) await this.deps.store.insertUndo(inner, scope, row.id, reason, actor.actorId);
        const reversedTransfers = new Set<string>();
        for (const row of active) {
          if (row.kind === 'baixa_nova' || row.kind === 'titulo_novo') {
            for (const item of row.items) {
              if (!item.settlementId) continue;
              try {
                await this.deps.ledger.reverseSettlement(inner, ledgerActor, scope, { settlementId: item.settlementId, reason, idempotencyKey: `concil-undo:${row.id}:${item.line}` });
              } catch (error) {
                if ((error as { code?: unknown })?.code !== 'SETTLEMENT_ALREADY_REVERSED') throw error;
              }
            }
          }
          if (row.kind === 'titulo_novo') {
            for (const item of row.items) if (item.documentId) await this.cancelCreatedTitle(inner, ledgerActor, scope, item.documentId, reason);
          }
          if (row.kind === 'transferencia') {
            for (const item of row.items) {
              if (!item.transferId || reversedTransfers.has(item.transferId)) continue;
              reversedTransfers.add(item.transferId);
              try {
                await this.deps.ledger.reverseTransfer(inner, ledgerActor, scope, { transferId: item.transferId, reason });
              } catch (error) {
                if ((error as { code?: unknown })?.code !== 'FINANCE_TRANSFER_ALREADY_REVERSED') throw error;
              }
            }
          }
        }
        for (const row of active) await this.deps.store.setTransactionStatus(inner, scope, row.bankTransactionId, 'pendente', actor.actorId);
        // R27 DIN-1: a linha de mês fechado que tinha pendência volta para a lista de conferência; com o mês reaberto, é uma linha comum.
        const closed = await this.deps.ledgerRepository.closedThrough(inner, scope);
        for (const line of lines) {
          if (closed === null || line.postedOn > closed || !active.some((row) => row.bankTransactionId === line.id)) continue;
          await this.deps.ledger.reopenStatementLine(inner, ledgerActor, scope, line.id, LINE_UNDONE_NOTE);
        }
        // F3-AE: desfazer é um evento novo ligado à conciliação confirmada (nunca a edita). Conciliação de
        // antes da 001770 ganha o evento confirmado que faltou (autor 'migration') antes do desfazer.
        for (const row of active) {
          if (!hasConfirmedEvent(row)) continue;
          const confirmed = reconciliationEventDraft(row, row.items, group, lines);
          await this.deps.ledger.ensureAccountingEvent(inner, scope, confirmed);
          await this.deps.ledger.recordAccountingEvent(inner, scope, {
            type: 'banking.reconciliation.undone', occurredOn: await this.deps.ledger.businessTodayOf(inner, scope), competence: confirmed.competence ?? null,
            source: { domain: 'banking', entity: 'fin_reconciliations', entityId: row.id, eventId: `${row.id}:undo` }, direction: confirmed.direction ?? null,
            lines: confirmed.lines.map((line) => ({ ...line, amountCents: -line.amountCents })), refs: confirmed.refs ?? {},
            reversalOf: accountingEventId(scope, 'banking', row.id), actor: ledgerActor, auditAction: 'reconciliation.undo',
          });
        }
        await this.audit(inner, actor, scope, { action: 'reconciliation.undo', resource: 'fin_reconciliations', recordId: record.id,
          summary: `Conciliação desfeita: ${reason}`.slice(0, 500),
          before: { kind: record.kind, auto: record.auto, bankTransactionIds: active.map((row) => row.bankTransactionId), items: active.flatMap((row) => row.items) },
          after: { reason, status: 'pendente', settlementsKept: record.kind === 'baixa_existente' } });
      });
      return { ...(await this.deps.store.findReconciliation(tx, scope, record.id))!, replayed: false };
    });
  }

  /** Gancho da importação/sincronização: concilia sozinho o que tem regra automática e candidato único. */
  async autoReconcile(tx: Tx, scope: FinanceScope, transactionIds: string[]): Promise<{ reconciled: number }> {
    const actor: ReconciliationActor = { actorId: RECONCILIATION_SYSTEM_ACTOR, access: 'system' };
    const ids = [...new Set(transactionIds.filter(isReconciliationUuid).map(lower))];
    if (ids.length === 0) return { reconciled: 0 };
    const rules = (await this.deps.store.listRules(tx, scope, { active: true })).filter((rule) => rule.action === 'conciliar_automatico');
    if (rules.length === 0) return { reconciled: 0 };
    await this.lockAutomatic(tx, scope, ids, rules);
    let reconciled = 0;
    for (const id of ids) {
      try {
        const done = await this.deps.savepoint(tx, (inner) => this.guard(() => this.autoOne(inner, actor, scope, id, rules)));
        if (done) reconciled += 1;
      } catch {
        // Um item que falha não derruba a importação: fica pendente para a pessoa.
      }
    }
    return { reconciled };
  }

  /* =========================================== internos ======================================= */

  /** Ordem do financeiro (ADR-0007): parcelas por id e depois os títulos, numa chamada só. */
  private async lockInstallmentsAndTitles(tx: Tx, scope: FinanceScope, rows: ReadonlyArray<{ installmentId: string; documentId: string }>): Promise<void> {
    await this.deps.ledgerRepository.lockInstallments(tx, scope, rows.map((row) => row.installmentId));
    await this.deps.ledgerRepository.lockDocuments(tx, scope, rows.map((row) => row.documentId));
  }

  /**
   * FIX-F6-RISCO: a conciliação automática baixa várias parcelas na mesma transação, na ordem das linhas. Trava antes, em ordem, todas
   * as que ela pode baixar; cada linha relê os candidatos depois. Sem isto, cruzava com quem mexesse nas mesmas parcelas.
   */
  private async lockAutomatic(tx: Tx, scope: FinanceScope, ids: string[], rules: readonly ReconciliationRule[]): Promise<void> {
    const wanted: Array<{ installmentId: string; documentId: string }> = [];
    for (const line of await this.deps.store.lockTransactions(tx, scope, ids)) {
      const matching = rules.filter((rule) => ruleMatches(rule, line));
      const partyId = matching.length === 1 ? matching[0]!.partyId : null;
      if (line.status !== 'pendente' || line.twinId !== null || !partyId) continue;
      const { installments } = await this.candidates(tx, scope, 'all', line);
      wanted.push(...installments.filter((row) => row.partyId === partyId && row.direction === directionOfAmount(line.amountCents) && row.openCents === Math.abs(line.amountCents)));
    }
    if (wanted.length > 0) await this.lockInstallmentsAndTitles(tx, scope, wanted);
  }

  private async autoOne(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, id: string, autoRules: readonly ReconciliationRule[]): Promise<boolean> {
    const [line] = await this.deps.store.lockTransactions(tx, scope, [id]);
    if (!line || line.status !== 'pendente' || line.twinId !== null) return false;
    const matching = autoRules.filter((rule) => ruleMatches(rule, line));
    if (matching.length !== 1) return false;
    const rule = matching[0]!;
    const candidates = await this.candidates(tx, scope, 'all', line);
    if (candidates.settlements.length > 0) return false;
    const direction = directionOfAmount(line.amountCents);
    const amount = Math.abs(line.amountCents);
    // R27 DIN-1: linha de mês fechado não é lançada sozinha: vira pendência de quem criou a regra e continua no extrato para conferir.
    const closed = await this.deps.ledgerRepository.closedThrough(tx, scope);
    if (closed !== null && line.postedOn <= closed) {
      await this.deps.ledgerRepository.insertLateFact(tx, scope, { source: 'conciliacao', subjectKind: 'linha_extrato', subjectId: line.id, documentId: null, factDate: line.postedOn,
        postedOn: null, direction, amountCents: amount, ownerId: rule.createdBy, createdBy: actor.actorId });
      return false;
    }
    const exact = candidates.installments.filter((row) => row.direction === direction && row.openCents === amount);
    const options: WriteOptions = { auto: true, ruleId: rule.id, confidence: 95 };
    const key = `auto:${line.id}:${await this.deps.store.countReconciliations(tx, scope, line.id)}`;
    if (rule.partyId) {
      const ofParty = exact.filter((row) => row.partyId === rule.partyId);
      if (ofParty.length > 1) return false;
      if (ofParty.length === 1) {
        await this.confirmIn(tx, actor, scope, { transactionId: line.id, kind: 'baixa_nova', idempotencyKey: key,
          installments: [{ installmentId: ofParty[0]!.installmentId, principalCents: amount, fineCents: 0, interestCents: 0, discountCents: 0 }] }, options);
        await this.deps.store.incrementRuleHits(tx, scope, rule.id, actor.actorId);
        return true;
      }
    } else if (exact.some((row) => Math.abs(daysBetween(row.dueDate, line.postedOn)) <= 10)) {
      return false;
    }
    await this.createTitleIn(tx, actor, scope, { transactionId: line.id, categoryId: rule.categoryId, description: line.description, ruleId: rule.id, idempotencyKey: key,
      ...(rule.partyId ? { partyId: rule.partyId } : {}), ...(rule.costCenterId ? { costCenterId: rule.costCenterId } : {}) }, options);
    return true;
  }

  private async applySuggestion(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, line: BankTransactionView, chosen: ReconciliationSuggestion, key: string): Promise<ReconciliationView> {
    switch (chosen.kind) {
      case 'baixa_existente':
        return this.confirmIn(tx, actor, scope, { transactionId: line.id, kind: 'baixa_existente', settlementIds: chosen.settlementIds ?? [], idempotencyKey: key },
          { ...MANUAL, confidence: chosen.confidence });
      case 'baixa_nova':
      case 'baixa_multipla':
        return this.confirmIn(tx, actor, scope, { transactionId: line.id, kind: 'baixa_nova', installments: chosen.installments ?? [], idempotencyKey: key },
          { ...MANUAL, confidence: chosen.confidence });
      case 'transferencia':
        return this.transferIn(tx, actor, scope, { transactionId: line.id, counterpartTransactionId: chosen.counterpartTransactionId ?? '', idempotencyKey: key });
      case 'titulo_novo_por_regra': {
        const proposed = chosen.proposedDocument!;
        return this.createTitleIn(tx, actor, scope, { transactionId: line.id, categoryId: proposed.categoryId, description: proposed.description, idempotencyKey: key,
          ...(chosen.ruleId ? { ruleId: chosen.ruleId } : {}), ...(proposed.partyId ? { partyId: proposed.partyId } : {}),
          ...(proposed.costCenterId ? { costCenterId: proposed.costCenterId } : {}) }, { ...MANUAL, ruleId: chosen.ruleId ?? null, confidence: chosen.confidence });
      }
      case 'duplicata':
        // F3-FIX10 (item 9, auditoria lote 14): ignorar exige a MESMA permissão da rota própria (/ignore →
        // reconciliation.edit). O lote só exige `create` na entrada; sem `edit`, esta linha volta 403 por linha
        // (ACCESS_ACTION_DENIED) e as outras seguem — o contrato "resultado por linha" fica igual.
        requireReconciliationAction(actor, 'edit');
        return this.ignore(tx, actor, scope, { transactionId: line.id, reason: 'Duplicata da linha irmã (arquivo × Open Finance)' });
    }
  }

  private async confirmIn(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: ConfirmInput, options: WriteOptions): Promise<ReconciliationView> {
    if (!input || typeof input !== 'object') throw invalid('Envie os dados da conciliação.');
    const key = requireKey(input.idempotencyKey);
    if (input.kind !== 'baixa_existente' && input.kind !== 'baixa_nova') throw invalid('Tipo: baixa_existente ou baixa_nova.');
    const line = await this.requireLine(tx, actor, scope, input.transactionId);
    const direction = directionOfAmount(line.amountCents);
    const amount = Math.abs(line.amountCents);
    const id = this.reconciliationId(scope, key);

    if (input.kind === 'baixa_existente') {
      const settlementIds = this.ids(input.settlementIds, 'Baixas', MAX_LINKED_SETTLEMENTS);
      const replay = await this.replay(tx, scope, key, (record) => record.bankTransactionId === line.id && record.kind === 'baixa_existente'
        && record.items.length === settlementIds.length && record.items.every((item, index) => item.settlementId === settlementIds[index]));
      if (replay) return replay;
      this.assertPending(line);
      await this.assertTwinFree(tx, scope, line);
      const found = await this.deps.store.settlementLookup(tx, scope, { ids: settlementIds });
      const visibility = reconciliationVisibilityOf(actor);
      let total = 0;
      for (const settlementId of settlementIds) {
        const row = found.find((item) => item.settlementId === settlementId);
        if (!row || row.kind !== 'baixa' || row.reversed || row.linked || lower(row.bankAccountId) !== lower(line.bankAccountId)
          || !titleVisibleTo(visibility, row.direction, row)) throw new ReconciliationError('RECONCILIATION_SETTLEMENT_UNAVAILABLE');
        if (row.direction !== direction) throw new ReconciliationError('RECONCILIATION_DIRECTION_MISMATCH');
        total += row.totalCents;
      }
      this.assertSum(amount, total);
      return this.write(tx, actor, scope, { action: options.auto ? 'reconciliation.auto' : 'reconciliation.confirm',
        summary: `Lançamento do extrato ligado a ${settlementIds.length} baixa(s) que já existia(m)`, line,
        row: { id, bankTransactionId: line.id, groupId: id, kind: 'baixa_existente', auto: options.auto, ruleId: options.ruleId, confidence: options.confidence, note: null,
          idempotencyKey: key, createdBy: actor.actorId },
        items: settlementIds.map((settlementId, index) => ({ line: index + 1, settlementId, transferId: null, documentId: null })), status: 'conciliada' });
    }

    const installments = this.installments(input.installments);
    const replay = await this.replay(tx, scope, key, (record) => record.bankTransactionId === line.id && record.kind === 'baixa_nova' && record.items.length === installments.length);
    if (replay) {
      // A chave repetida tem de ser o MESMO pedido (parcelas e valores): confere nas baixas gravadas.
      await this.assertSameSettlements(tx, scope, replay, installments);
      return replay;
    }
    this.assertPending(line);
    await this.assertTwinFree(tx, scope, line);
    this.assertSum(amount, installments.reduce((sum, item) => sum + suggestedTotal(item), 0));
    const chosen = new Set(installments.map((item) => item.installmentId));
    const rows = await this.deps.ledgerRepository.lockInstallments(tx, scope, [...chosen]);
    if (rows.length !== chosen.size) throw new ReconciliationError('RECONCILIATION_INPUT_INVALID', 'Parcela não encontrada nesta empresa. Atualize a tela.');
    await this.deps.ledgerRepository.lockDocuments(tx, scope, rows.map((row) => row.documentId));
    const methods = new Map<string, FinancePaymentMethod>();
    for (const row of rows) {
      const aggregate = await this.deps.ledgerRepository.findDocument(tx, scope, row.documentId);
      if (!aggregate || aggregate.document.direction !== direction) throw new ReconciliationError('RECONCILIATION_DIRECTION_MISMATCH');
      methods.set(row.id, row.paymentMethod ?? 'transferencia');
    }
    // Risco nº 1: o dinheiro desta linha já tem baixa livre numa dessas parcelas → ligar, não baixar de novo.
    const window = existingSettlementWindow(line.postedOn);
    const existing = await this.deps.store.settlementLookup(tx, scope, { bankAccountId: line.bankAccountId, from: window.from, to: window.to });
    if (existing.some((row) => chosen.has(row.installmentId) && !row.reversed && !row.linked && row.direction === direction)) {
      throw new ReconciliationError('RECONCILIATION_EXISTING_SETTLEMENT');
    }
    const ledgerActor = this.ledgerActor(actor);
    return this.writeWith(tx, async (inner) => {
      const items: ReconciliationItem[] = [];
      for (const [index, item] of installments.entries()) {
        const settled = await this.deps.ledger.settle(inner, ledgerActor, scope, { installmentId: item.installmentId, paidOn: line.postedOn, bankAccountId: line.bankAccountId,
          method: methods.get(item.installmentId) ?? 'transferencia', principalCents: item.principalCents, fineCents: item.fineCents, interestCents: item.interestCents,
          discountCents: item.discountCents, source: 'conciliacao', sourceRef: id, idempotencyKey: `concil:${id}:${index + 1}` });
        items.push({ line: index + 1, settlementId: settled.settlement.id, transferId: null, documentId: settled.installment.documentId });
      }
      return { action: options.auto ? 'reconciliation.auto' : 'reconciliation.confirm', summary: `Lançamento do extrato baixou ${installments.length} parcela(s)`, line,
        row: { id, bankTransactionId: line.id, groupId: id, kind: 'baixa_nova', auto: options.auto, ruleId: options.ruleId, confidence: options.confidence, note: null,
          idempotencyKey: key, createdBy: actor.actorId }, items, status: 'conciliada' };
    }, actor, scope, key);
  }

  private async createTitleIn(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: CreateTitleInput, options: WriteOptions): Promise<ReconciliationView> {
    if (!input || typeof input !== 'object') throw invalid('Envie os dados do título.');
    const key = requireKey(input.idempotencyKey);
    const categoryId = requireId(input.categoryId, 'Categoria');
    const partyId = input.partyId === undefined ? undefined : requireId(input.partyId, 'Pessoa');
    const costCenterId = input.costCenterId === undefined ? undefined : requireId(input.costCenterId, 'Centro de custo');
    const ruleId = input.ruleId === undefined ? null : requireId(input.ruleId, 'Regra');
    const description = requireText(input.description, 'Descrição', 1, 300);
    const line = await this.requireLine(tx, actor, scope, input.transactionId);
    const id = this.reconciliationId(scope, key);
    const replay = await this.replay(tx, scope, key, (record) => record.bankTransactionId === line.id && record.kind === 'titulo_novo');
    if (replay) return replay;
    this.assertPending(line);
    await this.assertTwinFree(tx, scope, line);
    const direction = directionOfAmount(line.amountCents);
    const amount = Math.abs(line.amountCents);
    const matchText = input.learnRule ? learnMatchText(line.description) : null;
    const ledgerActor = this.ledgerActor(actor);
    return this.writeWith(tx, async (inner) => {
      const document = await this.deps.ledger.createDocument(inner, ledgerActor, scope, {
        direction, description, competenceDate: line.postedOn, origin: 'conciliacao', originRef: id, ownerId: actor.actorId,
        allocations: [{ categoryId, amountCents: amount, ...(costCenterId ? { costCenterId } : {}) }],
        installments: [{ dueDate: line.postedOn, amountCents: amount }], expectedBankAccountId: line.bankAccountId, paymentMethod: 'transferencia',
        notes: `Criado pela conciliação do extrato (${line.postedOn}): ${line.description}`.slice(0, 4000), idempotencyKey: `concil-doc:${id}`,
        ...(partyId ? { partyId } : {}),
      });
      const installment = document.installments[0]!;
      const settled = await this.deps.ledger.settle(inner, ledgerActor, scope, { installmentId: installment.id, paidOn: line.postedOn, bankAccountId: line.bankAccountId,
        method: 'transferencia', principalCents: amount, fineCents: 0, interestCents: 0, discountCents: 0, source: 'conciliacao', sourceRef: id, idempotencyKey: `concil:${id}:1` });
      const effectiveRule = ruleId ?? options.ruleId;
      return {
        action: options.auto ? 'reconciliation.auto' : 'reconciliation.create_title', summary: `Título criado e conciliado: ${description}`, line,
        row: { id, bankTransactionId: line.id, groupId: id, kind: 'titulo_novo', auto: options.auto, ruleId: effectiveRule, confidence: options.confidence, note: null,
          idempotencyKey: key, createdBy: actor.actorId },
        items: [{ line: 1, settlementId: settled.settlement.id, transferId: null, documentId: document.document.id }], status: 'conciliada',
        after: async () => {
          if (effectiveRule) await this.deps.store.incrementRuleHits(inner, scope, effectiveRule, actor.actorId);
          if (matchText) {
            await this.learn(inner, actor, scope, { reconciliationId: id, matchText, direction, categoryId, partyId: partyId ?? null, costCenterId: costCenterId ?? null,
              bankAccountId: line.bankAccountId });
          }
        },
      };
    }, actor, scope, key);
  }

  private async transferIn(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: { transactionId: string; counterpartTransactionId: string; idempotencyKey: string }): Promise<ReconciliationView> {
    if (!input || typeof input !== 'object') throw invalid('Envie os lançamentos da transferência.');
    const key = requireKey(input.idempotencyKey);
    const firstId = requireId(input.transactionId, 'Lançamento');
    const otherId = requireId(input.counterpartTransactionId, 'Lançamento da outra conta');
    if (firstId === otherId) throw new ReconciliationError('RECONCILIATION_TRANSFER_INVALID');
    const locked = await this.lockWithTwins(tx, scope, [firstId, otherId]);
    const accounts = actorAccounts(actor);
    const visible = (line: BankTransactionView | undefined) => line !== undefined && (accounts === 'all' || accounts.has(lower(line.bankAccountId)));
    const first = locked.find((line) => line.id === firstId);
    const other = locked.find((line) => line.id === otherId);
    if (!visible(first) || !visible(other)) throw new ReconciliationError('RECONCILIATION_TRANSACTION_NOT_FOUND');
    const id = this.reconciliationId(scope, key);
    const replay = await this.replay(tx, scope, key, (record) => record.bankTransactionId === first!.id && record.kind === 'transferencia');
    if (replay) return replay;
    this.assertPending(first!);
    this.assertPending(other!);
    if (first!.bankAccountId === other!.bankAccountId || first!.amountCents !== -other!.amountCents) throw new ReconciliationError('RECONCILIATION_TRANSFER_INVALID');
    await this.assertTwinFree(tx, scope, first!);
    await this.assertTwinFree(tx, scope, other!);
    const out = first!.amountCents < 0 ? first! : other!;
    const into = out === first ? other! : first!;
    const pairId = deterministicUuid(ID_INFO.pair, [id]);
    const ledgerActor = this.ledgerActor(actor);
    return this.writeWith(tx, async (inner) => {
      const transfer = await this.deps.ledger.transfer(inner, ledgerActor, scope, { fromAccountId: out.bankAccountId, toAccountId: into.bankAccountId,
        amountCents: Math.abs(out.amountCents), transferDate: out.postedOn, description: `Transferência conciliada: ${out.description}`.slice(0, 300), idempotencyKey: `concil-transf:${id}` });
      const items = [{ line: 1, settlementId: null, transferId: transfer.transfer.id, documentId: null }];
      return {
        action: 'reconciliation.transfer', summary: 'Transferência entre contas conciliada (duas linhas do extrato)', line: first!, counterpart: other!,
        row: { id, bankTransactionId: first!.id, groupId: id, kind: 'transferencia', auto: false, ruleId: null, confidence: 100, note: null, idempotencyKey: key, createdBy: actor.actorId },
        items, status: 'conciliada',
        after: async () => {
          await this.deps.store.insertReconciliation(inner, scope, { id: pairId, bankTransactionId: other!.id, groupId: id, kind: 'transferencia', auto: false, ruleId: null,
            confidence: 100, note: null, idempotencyKey: null, createdBy: actor.actorId }, items);
          await this.deps.store.setTransactionStatus(inner, scope, other!.id, 'conciliada', actor.actorId);
        },
        auditAfter: { counterpartTransactionId: other!.id, transferId: transfer.transfer.id, fromAccountId: out.bankAccountId, toAccountId: into.bankAccountId },
      };
    }, actor, scope, key);
  }

  private async learn(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, input: {
    reconciliationId: string; matchText: string; direction: FinanceDirection; categoryId: string; partyId: string | null; costCenterId: string | null;
    bankAccountId: string;
  }): Promise<void> {
    // F3-FIX5: regra global (sem conta) age em todas as contas; quem não vê todas aprende a regra PRESA à conta
    // da linha (a mesma regra da API de regras: global só com o escopo `all` de contas).
    const bankAccountId = actorAccounts(actor) === 'all' ? null : lower(input.bankAccountId);
    const existing = await this.deps.store.findActiveRule(tx, scope, { bankAccountId, direction: input.direction, matchText: input.matchText });
    if (existing) {
      await this.deps.store.incrementRuleHits(tx, scope, existing.id, actor.actorId);
      return;
    }
    const ruleId = deterministicUuid(ID_INFO.rule, [scope.tenantId, scope.companyId, input.reconciliationId]);
    await this.deps.store.insertRule(tx, scope, { id: ruleId, bankAccountId, matchText: input.matchText, direction: input.direction, amountMinCents: null,
      amountMaxCents: null, partyId: input.partyId, categoryId: input.categoryId, costCenterId: input.costCenterId, action: 'sugerir', active: true,
      createdFromReconciliationId: input.reconciliationId, createdBy: actor.actorId });
    // A conciliação que ensinou a regra conta como o primeiro uso.
    await this.deps.store.incrementRuleHits(tx, scope, ruleId, actor.actorId);
    await this.audit(tx, actor, scope, { action: 'reconciliation.rule_learned', resource: 'fin_reconciliation_rules', recordId: ruleId,
      summary: `Regra de conciliação aprendida: "${input.matchText}"`,
      after: { matchText: input.matchText, direction: input.direction, categoryId: input.categoryId, action: 'sugerir', bankAccountId } });
  }

  /** Cancela o título criado pela conciliação se nenhuma baixa dele continua de pé. */
  private async cancelCreatedTitle(tx: Tx, ledgerActor: FinanceActor, scope: FinanceScope, documentId: string, reason: string): Promise<void> {
    const aggregate = await this.deps.ledgerRepository.findDocument(tx, scope, documentId);
    if (!aggregate || aggregate.document.status !== 'ativo') return;
    const reversed = new Set(aggregate.settlements.map((row) => row.reversalOf).filter((value): value is string => value !== null));
    if (aggregate.settlements.some((row) => row.kind === 'baixa' && !reversed.has(row.id))) return;
    const open = aggregate.installments.filter((row) => row.status === 'aberta' || row.status === 'parcial').map((row) => row.id);
    if (open.length > 0) await this.deps.ledger.cancelInstallments(tx, ledgerActor, scope, { installmentIds: open, reason });
  }

  private async candidates(tx: Tx, scope: FinanceScope, visibility: ReconciliationVisibility, line: BankTransactionView): Promise<Candidates> {
    return (await this.candidatesOf(tx, scope, visibility, [line])).get(line.id)!;
  }

  /** Os candidatos de várias linhas do extrato, com as mesmas consultas de uma só. */
  private async candidatesOf(tx: Tx, scope: FinanceScope, visibility: ReconciliationVisibility, lines: readonly BankTransactionView[]): Promise<Map<string, Candidates>> {
    const { store } = this.deps;
    const settlements = await store.settlementLookups(tx, scope, lines.map((line) => ({ bankAccountId: line.bankAccountId, totalCents: Math.abs(line.amountCents), ...existingSettlementWindow(line.postedOn) })));
    const installments = await store.installmentLookups(tx, scope, lines.map((line) => ({ direction: directionOfAmount(line.amountCents), maxOpenCents: Math.abs(line.amountCents),
      dueFrom: shiftDays(line.postedOn, -120), dueTo: shiftDays(line.postedOn, 60), around: line.postedOn, partyDocument: line.counterpartyDocument })));
    const transfers = await store.transferLookups(tx, scope, lines.map((line) => ({ excludeBankAccountId: line.bankAccountId, postedOn: line.postedOn, amountCents: -line.amountCents })));
    const reconciledTwins = await store.withActiveMoneyReconciliation(tx, scope, lines.flatMap((line) => (line.twinId ? [line.twinId] : [])));
    return new Map(lines.map((line, index) => [line.id, {
      settlements: settlements[index]!.filter((row) => row.kind === 'baixa' && !row.reversed && !row.linked && titleVisibleTo(visibility, row.direction, row)),
      installments: installments[index]!.filter((row) => titleVisibleTo(visibility, row.direction, row)),
      transfers: transfers[index]!.filter((row) => accountVisibleTo(visibility, row.bankAccountId)),
      ...(line.twinId ? { twin: { id: line.twinId, reconciled: reconciledTwins.has(line.twinId) } } : {}),
    }]));
  }

  /** FIX-F6-RISCO: a linha e a irmã dela travadas juntas (ordem do id). Uma depois da outra, as duas irmãs ao mesmo tempo se cruzavam. */
  private async lockWithTwins(tx: Tx, scope: FinanceScope, ids: string[]): Promise<BankTransactionView[]> {
    const twins = (await this.deps.store.lockTransactions(tx, scope, ids, { lock: false })).flatMap((line) => (line.twinId ? [line.twinId] : []));
    return this.deps.store.lockTransactions(tx, scope, [...new Set([...ids, ...twins])]);
  }

  private async requireLine(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, transactionId: unknown): Promise<BankTransactionView> {
    const id = isReconciliationUuid(transactionId) ? lower(transactionId) : null;
    const line = id ? (await this.lockWithTwins(tx, scope, [id])).find((row) => row.id === id) : undefined;
    const accounts = actorAccounts(actor);
    if (!line || (accounts !== 'all' && !accounts.has(lower(line.bankAccountId)))) throw new ReconciliationError('RECONCILIATION_TRANSACTION_NOT_FOUND');
    return line;
  }

  private assertPending(line: BankTransactionView): void {
    if (line.status !== 'pendente') throw new ReconciliationError('RECONCILIATION_ALREADY_RECONCILED');
  }

  /** A irmã (duplicate_of) travada e sem conciliação com dinheiro; senão esta só pode ser ignorada. */
  private async assertTwinFree(tx: Tx, scope: FinanceScope, line: BankTransactionView): Promise<void> {
    if (!line.twinId) return;
    await this.deps.store.lockTransactions(tx, scope, [line.twinId]);
    if (await this.deps.store.hasActiveMoneyReconciliation(tx, scope, line.twinId)) throw new ReconciliationError('RECONCILIATION_DUPLICATE_RECONCILED');
  }

  private assertSum(expected: number, informed: number): void {
    if (expected !== informed) {
      throw new ReconciliationError('RECONCILIATION_AMOUNT_MISMATCH', undefined, { expectedCents: expected, informedCents: informed, differenceCents: expected - informed });
    }
  }

  private ids(value: unknown, label: string, max: number): string[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > max) throw invalid(`${label}: escolha de 1 a ${max}.`);
    const ids = value.map((id) => requireId(id, label));
    if (new Set(ids).size !== ids.length) throw invalid(`${label}: item repetido.`);
    return ids;
  }

  private installments(value: unknown): SuggestedInstallment[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_INSTALLMENTS) throw invalid(`Parcelas: escolha de 1 a ${MAX_INSTALLMENTS}.`);
    const items = value.map((item: Partial<SuggestedInstallment> | undefined) => ({
      installmentId: requireId(item?.installmentId, 'Parcela'), principalCents: cents(item?.principalCents, 'Principal', 1), fineCents: cents(item?.fineCents ?? 0, 'Multa'),
      interestCents: cents(item?.interestCents ?? 0, 'Juros'), discountCents: cents(item?.discountCents ?? 0, 'Desconto'),
    }));
    if (new Set(items.map((item) => item.installmentId)).size !== items.length) throw invalid('Parcelas: parcela repetida.');
    return items;
  }

  private async assertSameSettlements(tx: Tx, scope: FinanceScope, record: ReconciliationRecord, installments: SuggestedInstallment[]): Promise<void> {
    const found = await this.deps.store.settlementLookup(tx, scope, { ids: record.items.map((item) => item.settlementId).filter((id): id is string => id !== null) });
    const stored: SuggestedInstallment[] = [];
    for (const item of record.items) {
      const row = found.find((candidate) => candidate.settlementId === item.settlementId);
      if (!row) throw new ReconciliationError('IDEMPOTENCY_KEY_REUSED');
      const settlement = (await this.deps.ledgerRepository.findSettlement(tx, scope, row.settlementId))!;
      stored.push({ installmentId: settlement.installmentId, principalCents: settlement.principalCents, fineCents: settlement.fineCents, interestCents: settlement.interestCents,
        discountCents: settlement.discountCents });
    }
    if (!SAME_INSTALLMENTS(stored, installments)) throw new ReconciliationError('IDEMPOTENCY_KEY_REUSED');
  }

  private async replay(tx: Tx, scope: FinanceScope, key: string, matches: (record: ReconciliationRecord) => boolean): Promise<ReconciliationView | null> {
    const existing = await this.deps.store.findByIdempotencyKey(tx, scope, key);
    if (!existing) return null;
    const record = await this.deps.store.findReconciliation(tx, scope, existing);
    if (!record || !matches(record)) throw new ReconciliationError('IDEMPOTENCY_KEY_REUSED');
    return { ...record, replayed: true };
  }

  private reconciliationId(scope: FinanceScope, key: string): string {
    return deterministicUuid(ID_INFO.reconciliation, [scope.tenantId, scope.companyId, key]);
  }

  private ledgerActor(actor: ReconciliationActor): FinanceActor {
    // R27 DIN-1: o dinheiro já passou no banco. Linha de mês fechado confirmada por pessoa entra no dia aberto, com pendência.
    return { actorId: actor.actorId, access: actor.access, via: 'conciliacao', lateFacts: 'data_aberta' };
  }

  private write(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, plan: WritePlan): Promise<ReconciliationView> {
    return this.writeWith(tx, async () => plan, actor, scope, plan.row.idempotencyKey);
  }

  /**
   * Grava num ponto de salvamento: o que o razão fizer (`build`), a conciliação, os itens, a situação da
   * linha e a trilha. Conflito da chave (outra conexão gravou primeiro) → desfaz o ponto e devolve a dela.
   */
  private async writeWith(tx: Tx, build: (inner: Tx) => Promise<WritePlan>, actor: ReconciliationActor, scope: FinanceScope, key: string | null): Promise<ReconciliationView> {
    let id: string;
    try {
      id = await this.deps.savepoint(tx, async (inner) => {
        const plan = await build(inner);
        await this.deps.store.insertReconciliation(inner, scope, plan.row, plan.items);
        await this.deps.store.setTransactionStatus(inner, scope, plan.line.id, plan.status, actor.actorId);
        await plan.after?.();
        // R27 DIN-1: a linha foi tratada; se o lançamento caiu em mês fechado, a pendência que fica é a dele.
        for (const treated of [plan.line, ...(plan.counterpart ? [plan.counterpart] : [])]) {
          await this.deps.ledger.resolvePending(inner, this.ledgerActor(actor), scope, { subjectKind: 'linha_extrato', subjectId: treated.id }, LINE_TREATED_NOTE);
        }
        await this.audit(inner, actor, scope, { action: plan.action, resource: 'fin_reconciliations', recordId: plan.row.id, summary: plan.summary.slice(0, 500),
          after: { kind: plan.row.kind, auto: plan.row.auto, ruleId: plan.row.ruleId, bankTransactionId: plan.line.id, bankAccountId: plan.line.bankAccountId,
            postedOn: plan.line.postedOn, amountCents: plan.line.amountCents, items: plan.items, note: plan.row.note, ...(plan.auditAfter ?? {}) } });
        // F3-AE: linha do extrato conciliada com dinheiro (ignorar não é fato contábil).
        if (hasConfirmedEvent(plan.row)) {
          const lines = plan.counterpart ? [plan.line, plan.counterpart] : [plan.line];
          const group = lines.map((line) => ({ groupId: plan.row.groupId, bankTransactionId: line.id }));
          await this.deps.ledger.recordAccountingEvent(inner, scope, { ...reconciliationEventDraft(plan.row, plan.items, group, lines),
            actor: this.ledgerActor(actor), auditAction: plan.action });
        }
        return plan.row.id;
      });
    } catch (error) {
      const translated = translateReconciliationError(error);
      if (!(translated instanceof ReconciliationIdempotencyConflict) || key === null) throw translated;
      const winner = await this.deps.store.findByIdempotencyKey(tx, scope, key);
      if (!winner) throw translated;
      id = winner;
      return { ...(await this.deps.store.findReconciliation(tx, scope, id))!, replayed: true };
    }
    return { ...(await this.deps.store.findReconciliation(tx, scope, id))!, replayed: false };
  }

  private async audit(tx: Tx, actor: ReconciliationActor, scope: FinanceScope, event: Omit<AuditEvent, 'scope'>): Promise<void> {
    await this.deps.audit({ ...event, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, tx, this.ledgerActor(actor));
  }

  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw translateReconciliationError(error);
    }
  }
}

/**
 * F3-FIX10 (item 9): a ação que o lote vai fazer numa linha exige a mesma permissão da rota individual. Ator do sistema
 * (conciliação automática) passa; dono passa; perfil sem a ação → 403 ACCESS_ACTION_DENIED (por linha, no lote).
 */
function requireReconciliationAction(actor: ReconciliationActor, action: 'create' | 'edit'): void {
  if (actor.access === 'system') return;
  const target = { resource: 'reconciliation' as const, action };
  if (!decideAccess(actor.actorId, actor.access, target).allowed) {
    throw new AccessDeniedError('ACCESS_ACTION_DENIED', accessDeniedMessage('ACCESS_ACTION_DENIED', target));
  }
}

type WritePlan = {
  action: string;
  summary: string;
  line: BankTransactionView;
  row: NewReconciliation & { kind: ReconciliationKind };
  items: ReconciliationItem[];
  status: 'conciliada' | 'ignorada';
  after?: () => Promise<void>;
  auditAfter?: Record<string, unknown>;
  /** Transferência: a outra linha do extrato (a irmã do par). */
  counterpart?: BankTransactionView;
};

/** Conciliação que leva evento contábil: a linha principal do grupo, com dinheiro (não a ignorada nem o par da transferência). */
function hasConfirmedEvent(row: Pick<NewReconciliation, 'id' | 'groupId' | 'kind'>): boolean {
  return row.kind !== 'ignorada' && row.id === row.groupId;
}

/**
 * F3-AE: o evento `banking.reconciliation.confirmed` de uma conciliação. Valores fora do razão (o razão já
 * tem a baixa ou a transferência, com o evento delas): a linha do extrato, com sinal e conta.
 */
function reconciliationEventDraft(row: Pick<NewReconciliation, 'id' | 'groupId' | 'kind' | 'auto' | 'ruleId' | 'bankTransactionId'>, items: readonly ReconciliationItem[],
  group: ReadonlyArray<Pick<NewReconciliation, 'groupId' | 'bankTransactionId'>>, lines: readonly BankTransactionView[]): Omit<AccountingEventDraft, 'actor' | 'auditAction'> {
  const groupLines = group.filter((member) => member.groupId === row.groupId).map((member) => member.bankTransactionId);
  const mine = lines.filter((line) => groupLines.includes(line.id) || line.id === row.bankTransactionId);
  const main = mine.find((line) => line.id === row.bankTransactionId) ?? mine[0]!;
  const transfer = row.kind === 'transferencia';
  const settlementIds = items.map((item) => item.settlementId).filter((id): id is string => id !== null);
  const documentIds = items.map((item) => item.documentId).filter((id): id is string => id !== null);
  const transferId = items.find((item) => item.transferId !== null)?.transferId ?? undefined;
  return {
    type: 'banking.reconciliation.confirmed', occurredOn: main.postedOn, competence: competenceOf(main.postedOn),
    source: { domain: 'banking', entity: 'fin_reconciliations', entityId: row.id, eventId: row.id },
    direction: transfer ? null : directionOfAmount(main.amountCents),
    lines: infoLines((transfer ? mine : [main]).map((line) => ({
      role: transfer ? (line.amountCents < 0 ? 'transferencia_saida' : 'transferencia_entrada') : 'principal', amountCents: line.amountCents, bankAccountId: line.bankAccountId,
    }))),
    refs: { reconciliationId: row.id, bankTransactionIds: (transfer ? mine : [main]).map((line) => line.id), origin: row.auto ? 'automatica' : 'manual', ruleId: row.ruleId,
      ...(settlementIds.length > 0 ? { settlementIds } : {}), ...(documentIds.length > 0 ? { documentId: documentIds[0]! } : {}), ...(transferId ? { transferId } : {}) },
  };
}

/** Gancho da importação de extrato e da sincronização do Open Finance (D1/D3): concilia o automático. */
export function reconciliationStatementHooks<Tx>(service: Pick<ReconciliationService<Tx>, 'autoReconcile'>): Required<StatementHooks<Tx>> {
  return {
    onNewTransactions: async (tx, scope, ids) => {
      await service.autoReconcile(tx, scope, [...ids]);
    },
  };
}

/** Montagem no Postgres: repositórios Drizzle, ponto de salvamento e transação por item do lote. */
export function postgresReconciliationDeps(options: {
  database: { withTenantScope<T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> };
  ledger: FinanceLedgerService<DatabaseTransaction>;
  audit: FinanceLedgerAuditWriter<DatabaseTransaction>;
  now?: () => Date;
}): ReconciliationServiceDeps<DatabaseTransaction> {
  return {
    store: new DrizzleReconciliationRepository(),
    ledgerRepository: new DrizzleFinanceLedgerRepository(),
    ledger: options.ledger,
    audit: options.audit,
    savepoint: (tx, work) => tx.transaction(work),
    transaction: (scope, work) => options.database.withTenantScope(scope, work),
    ...(options.now ? { now: options.now } : {}),
  };
}

/** Montagem em memória (app de teste): sem ponto de salvamento real (as conferências vêm antes das gravações). */
export function inMemoryReconciliationDeps(options: {
  store: ReconciliationRepository<unknown>;
  ledgerRepository: FinanceLedgerRepository<unknown>;
  ledger: FinanceLedgerService<unknown>;
  audit: FinanceLedgerAuditWriter<unknown>;
  now?: () => Date;
}): ReconciliationServiceDeps<unknown> {
  return {
    store: options.store, ledgerRepository: options.ledgerRepository, ledger: options.ledger, audit: options.audit,
    savepoint: (tx, work) => work(tx), transaction: (_scope, work) => work(undefined),
    ...(options.now ? { now: options.now } : {}),
  };
}
