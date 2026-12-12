import { isBankingDay } from '../../../../shared/src/banking-calendar.js';
import { computeAmountDue } from '../../../../shared/src/finance.js';
import { applyChargesCredit } from '../../finance/ledger/settlement-imputation.js';

import { directionOfAmount, normalizeMatchText, rankRules, ruleMatches } from './rule-matcher.js';

import type {
  BankTransactionView,
  Candidates,
  InstallmentCandidate,
  ReconciliationRule,
  ReconciliationSuggestion,
  SettlementCandidate,
  SuggestedInstallment,
} from './reconciliation.types.js';

/**
 * F3-D4: motor de sugestões — função PURA (recebe a linha, os candidatos já filtrados pela visibilidade de
 * quem pede e as regras; devolve as sugestões em ordem). Regras, nesta ordem:
 *
 *   (1) BAIXA QUE JÁ EXISTE (cobrança paga pelo aviso, baixa manual, PDV) na mesma conta, mesma direção,
 *       mesmo valor, data ±3 dias úteis e ainda sem conciliação → `baixa_existente`. Havendo uma, o
 *       motor NÃO sugere mais nada que baixe o mesmo dinheiro (risco nº 1 do plano: baixa em dobro);
 *   (2) regra aprendida que casa → `titulo_novo_por_regra` (categoria, pessoa e centro da regra);
 *   (3) parcela em aberto da mesma direção com o valor em aberto, ou com o valor devido na data (multa,
 *       juros pro rata e desconto pelo calendário bancário) → `baixa_nova`. Confiança: valor 50, mesmo
 *       CPF/CNPJ da contraparte +30, vencimento perto (até ±10 dias) até +10, nome parecido +5;
 *   (4) de 2 a 5 parcelas da mesma pessoa somando o valor → `baixa_multipla`;
 *   (5) linha de sinal oposto e mesmo valor no mesmo dia em outra conta da empresa → `transferencia`.
 *
 * Linha cuja irmã (duplicate_of: a mesma transação pelo arquivo e pelo Open Finance) já está conciliada
 * com dinheiro: a ÚNICA sugestão é `duplicata` (ignorar) — nunca baixa as duas.
 * Saída: maior confiança primeiro; empate na ordem das regras acima.
 */
export const EXISTING_SETTLEMENT_WINDOW_BANKING_DAYS = 3;
export const DUE_PROXIMITY_DAYS = 10;
export const MAX_MULTIPLE_INSTALLMENTS = 5;
/** Parcelas por pessoa olhadas na busca da soma (a mais perto do vencimento primeiro). */
const MULTIPLE_SEARCH_LIMIT = 12;

const DAY_MS = 86_400_000;

function shiftDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function daysBetween(left: string, right: string): number {
  return Math.round((Date.parse(`${right}T00:00:00Z`) - Date.parse(`${left}T00:00:00Z`)) / DAY_MS);
}

/** Anda `n` dias úteis bancários (para trás quando negativo), pulando fim de semana e feriado. */
export function shiftBankingDays(date: string, n: number): string {
  let current = date;
  let left = Math.abs(n);
  const step = n < 0 ? -1 : 1;
  for (let guard = 0; left > 0 && guard < 400; guard += 1) {
    current = shiftDays(current, step);
    if (isBankingDay(current)) left -= 1;
  }
  return current;
}

/** Janela de datas da regra (1): ±3 dias úteis em volta da data da linha. */
export function existingSettlementWindow(postedOn: string): { from: string; to: string } {
  return { from: shiftBankingDays(postedOn, -EXISTING_SETTLEMENT_WINDOW_BANKING_DAYS), to: shiftBankingDays(postedOn, EXISTING_SETTLEMENT_WINDOW_BANKING_DAYS) };
}

const brDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
const digits = (value: string | null | undefined) => (value ?? '').toUpperCase().replace(/[^0-9A-Z]/gu, '');
const clamp = (value: number) => Math.max(0, Math.min(99, value));

const SOURCE_LABEL: Record<SettlementCandidate['source'], string> = {
  manual: 'baixa manual', conciliacao: 'conciliação', cobranca: 'cobrança paga', pdv: 'PDV', lote: 'pagamento em lote', migracao: 'migração', renegociacao: 'renegociação',
  // F4-H4: baixas sem caixa da nota fiscal (não casam com o extrato: não têm conta).
  retencao: 'retenção na fonte', devolucao: 'abatimento por devolução',
};

/** O que pagar da parcela na data da linha: o devido (multa, juros, desconto) ou só o aberto. */
function installmentPayment(line: BankTransactionView, installment: InstallmentCandidate, amount: number): SuggestedInstallment | null {
  // F3-FIX9 (4b): o devido é o mesmo da baixa e da cobrança — menos a multa e os juros já pagos adiantado.
  const due = applyChargesCredit(computeAmountDue({ openCents: installment.openCents, dueDate: installment.dueDate, payDate: line.postedOn, terms: {
    fineBp: installment.fineBp, interestMonthlyBp: installment.interestMonthlyBp, discountCents: installment.discountCents, discountUntil: installment.discountUntil, graceDays: 0,
  } }), installment.chargesCredit ?? { fineCents: 0, interestCents: 0 });
  if (due.totalCents === amount) {
    return { installmentId: installment.installmentId, principalCents: due.principalCents, fineCents: due.fineCents, interestCents: due.interestCents, discountCents: due.discountCents };
  }
  if (installment.openCents === amount) return { installmentId: installment.installmentId, principalCents: amount, fineCents: 0, interestCents: 0, discountCents: 0 };
  return null;
}

function nameMatches(line: BankTransactionView, name: string | null): boolean {
  const haystack = ` ${normalizeMatchText(`${line.description} ${line.counterpartyName ?? ''}`)} `;
  return normalizeMatchText(name).split(' ').some((word) => word.length >= 3 && haystack.includes(` ${word} `));
}

function proximityScore(days: number): number {
  const distance = Math.abs(days);
  if (distance <= 3) return 10;
  if (distance <= DUE_PROXIMITY_DAYS) return 6;
  return 0;
}

/** Até 5 parcelas (da lista) cujo aberto soma exatamente `amount`; a menor combinação primeiro. */
function findSubset(parts: readonly InstallmentCandidate[], amount: number): InstallmentCandidate[] | null {
  const pool = parts.slice(0, MULTIPLE_SEARCH_LIMIT);
  for (let size = 2; size <= Math.min(MAX_MULTIPLE_INSTALLMENTS, pool.length); size += 1) {
    const found = combine(pool, size, 0, amount, []);
    if (found) return found;
  }
  return null;
}

function combine(pool: readonly InstallmentCandidate[], size: number, start: number, remaining: number, chosen: InstallmentCandidate[]): InstallmentCandidate[] | null {
  if (chosen.length === size) return remaining === 0 ? [...chosen] : null;
  for (let index = start; index < pool.length; index += 1) {
    const part = pool[index]!;
    if (part.openCents > remaining) continue;
    chosen.push(part);
    const found = combine(pool, size, index + 1, remaining - part.openCents, chosen);
    chosen.pop();
    if (found) return found;
  }
  return null;
}

export function suggest(line: BankTransactionView, candidates: Candidates, rules: readonly ReconciliationRule[]): ReconciliationSuggestion[] {
  if (line.amountCents === 0) return [];
  if (candidates.twin?.reconciled) {
    return [{ kind: 'duplicata', confidence: 99, counterpartTransactionId: candidates.twin.id,
      reasons: ['A mesma transação já foi conciliada pela linha irmã (arquivo × Open Finance): ignore esta como duplicata.'] }];
  }
  const direction = directionOfAmount(line.amountCents);
  const amount = Math.abs(line.amountCents);
  const lineDocument = digits(line.counterpartyDocument);

  // (1) Baixa que já existe para este dinheiro.
  const window = existingSettlementWindow(line.postedOn);
  const existing = candidates.settlements.filter((row) => row.direction === direction && row.bankAccountId.toLowerCase() === line.bankAccountId.toLowerCase()
    && row.totalCents === amount && row.paidOn >= window.from && row.paidOn <= window.to);
  if (existing.length > 0) {
    const ambiguity = existing.length > 1 ? 5 : 0;
    return existing
      .map((row) => ({ row, distance: Math.abs(daysBetween(row.paidOn, line.postedOn)) }))
      .sort((left, right) => left.distance - right.distance || (left.row.settlementId < right.row.settlementId ? -1 : 1))
      .map(({ row, distance }) => ({
        kind: 'baixa_existente' as const,
        confidence: clamp(90 + (distance === 0 ? 8 : distance <= 1 ? 5 : 2) - ambiguity),
        settlementIds: [row.settlementId],
        origin: { source: row.source, documentOrigin: row.documentOrigin, providerFee: row.documentOrigin === 'cobranca', paidOn: row.paidOn, documentId: row.documentId },
        reasons: [`Dinheiro já baixado em ${brDate(row.paidOn)} (${SOURCE_LABEL[row.source]}): ${row.description}.`, 'Mesmo valor e mesma conta: ligue a linha a essa baixa (nada é baixado de novo).'],
      }));
  }

  const ordered: ReconciliationSuggestion[] = [];

  // (2) Regras aprendidas.
  for (const rule of rankRules(rules.filter((candidate) => ruleMatches(candidate, line)))) {
    ordered.push({
      kind: 'titulo_novo_por_regra',
      confidence: rule.action === 'conciliar_automatico' ? 95 : 85,
      ruleId: rule.id,
      proposedDocument: {
        direction, categoryId: rule.categoryId, description: line.description,
        ...(rule.partyId ? { partyId: rule.partyId } : {}), ...(rule.costCenterId ? { costCenterId: rule.costCenterId } : {}),
      },
      reasons: [`Regra aprendida: "${rule.matchText}" (usada ${rule.hits} vez${rule.hits === 1 ? '' : 'es'}).`],
    });
  }

  // (3) Parcela em aberto com o valor.
  const sameDirection = candidates.installments.filter((row) => row.direction === direction && row.openCents > 0);
  for (const installment of sameDirection) {
    const payment = installmentPayment(line, installment, amount);
    if (!payment) continue;
    const documentMatch = lineDocument !== '' && digits(installment.partyDocument) === lineDocument;
    const days = daysBetween(installment.dueDate, line.postedOn);
    const reasons = [payment.fineCents + payment.interestCents + payment.discountCents > 0 ? 'Valor devido na data (com multa, juros ou desconto).' : 'Mesmo valor em aberto.'];
    if (documentMatch) reasons.push('CPF/CNPJ da contraparte é o da pessoa do título.');
    if (Math.abs(days) <= DUE_PROXIMITY_DAYS) reasons.push(`Vencimento em ${brDate(installment.dueDate)}.`);
    const named = nameMatches(line, installment.partyName);
    if (named) reasons.push('Nome parecido na descrição.');
    ordered.push({ kind: 'baixa_nova', confidence: clamp(50 + (documentMatch ? 30 : 0) + proximityScore(days) + (named ? 5 : 0)), installments: [payment], reasons });
  }

  // (4) Várias parcelas da mesma pessoa somando o valor.
  const byParty = new Map<string, InstallmentCandidate[]>();
  for (const row of sameDirection) {
    if (!row.partyId || row.openCents >= amount) continue;
    byParty.set(row.partyId, [...(byParty.get(row.partyId) ?? []), row]);
  }
  for (const parts of byParty.values()) {
    const sorted = [...parts].sort((left, right) => Math.abs(daysBetween(left.dueDate, line.postedOn)) - Math.abs(daysBetween(right.dueDate, line.postedOn))
      || (left.installmentId < right.installmentId ? -1 : 1));
    const subset = findSubset(sorted, amount);
    if (!subset) continue;
    const documentMatch = lineDocument !== '' && digits(subset[0]!.partyDocument) === lineDocument;
    ordered.push({
      kind: 'baixa_multipla',
      confidence: clamp(60 + (documentMatch ? 30 : 0)),
      installments: subset.map((row) => ({ installmentId: row.installmentId, principalCents: row.openCents, fineCents: 0, interestCents: 0, discountCents: 0 })),
      reasons: [`${subset.length} parcelas da mesma pessoa somam o valor.`, ...(documentMatch ? ['CPF/CNPJ da contraparte é o da pessoa.'] : [])],
    });
  }

  // (5) Transferência entre contas da empresa.
  const transfers = candidates.transfers.filter((row) => row.amountCents === -line.amountCents && row.postedOn === line.postedOn
    && row.bankAccountId.toLowerCase() !== line.bankAccountId.toLowerCase());
  for (const row of transfers) {
    ordered.push({ kind: 'transferencia', confidence: transfers.length === 1 ? 90 : 80, counterpartTransactionId: row.transactionId,
      reasons: ['Lançamento de sinal oposto e mesmo valor no mesmo dia em outra conta da empresa.'] });
  }

  return ordered.map((suggestion, index) => ({ suggestion, index }))
    .sort((left, right) => right.suggestion.confidence - left.suggestion.confidence || left.index - right.index)
    .map(({ suggestion }) => suggestion);
}

/** Valor total de uma parcela sugerida (principal + multa + juros − desconto). */
export function suggestedTotal(item: SuggestedInstallment): number {
  return item.principalCents + item.fineCents + item.interestCents - item.discountCents;
}
