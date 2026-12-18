import { splitInstallments } from '../../../shared/src/money.js';
import { cardFee } from '../pos/tef/card-fee.js';

import type { AcquirerLineRow, CardPaymentCandidate, MatchDecision, MatchReason } from './card-reconciliation.types.js';

/**
 * F5-D5: casamento determinístico de UMA linha do adquirente com os pagamentos em cartão do PDV (função PURA; o serviço
 * chama linha a linha, na ordem do arquivo, e marca a parcela tomada antes da próxima linha).
 *
 * Regras, nesta ordem:
 *   (1) NSU + autorização da cobrança aprovada na maquininha (D4) e a mesma forma → `nsu_autorizacao` (confiança 100; dia
 *       da venda diferente → `data_diferente`, 90; total de parcelas do PDV diferente do adquirente → `divergente`
 *       com `parcelamento_diferente`);
 *   (2) sem (1): mesmo dia da venda, mesma forma, mesmo total de parcelas, bandeira compatível (a do PDV, quando houve TEF)
 *       e o valor da parcela — com UMA só candidata → `valor_data` (80); mais de uma → `sem_par` (`ambigua`); nenhuma →
 *       `sem_par` (`nenhuma_venda`). Pagamento com NSU de outra cobrança não entra na (2).
 *   (3) o resto: `sem_par`.
 *
 * Valor: a parcela esperada é a divisão do valor do pagamento pelo total de parcelas com os centavos que sobram na 1ª
 * (`splitInstallments`, a mesma regra do financeiro). Diferença 0 → ok. Diferença de 1 centavo em venda da ROTA ANTIGA do
 * PDV (ADR-0008 §9, FIX-F5-O4/O4b: o ajuste de 1 centavo do arredondamento em reais pode ter ido para o pagamento do cartão)
 * → conciliado com `arredondamento_rota_antiga` (não é divergência). Qualquer outra diferença → `divergente`
 * (`valor_diferente`).
 * Taxa (venda e liquidação): a MDR da linha × a taxa contratada da configuração do PDV (`pos_settings.card_fee_ppm`, mesma
 * função da D4, NBR 5891) → acima: `divergente` (`taxa_acima_contratada`, com a diferença); abaixo: só informa. Sem taxa
 * configurada: não compara. A taxa de antecipação não tem contrato configurado: entra na despesa, sem comparar.
 * Liquidação com líquido maior que o valor registrado no PDV → `divergente` (`liquido_acima_do_registrado`).
 * Por tipo: venda/liquidação de venda cancelada no PDV → `divergente`; cancelamento de venda cancelada → conciliado (senão
 * `cancelado_no_adquirente`); chargeback → sempre `divergente` (pede ação de gente).
 */
export function parcelKey(saleId: string, paymentIndex: number, kind: string, installmentNumber: number): string {
  return `${saleId.toLowerCase()}:${paymentIndex}:${kind}:${installmentNumber}`;
}

export function pairKey(saleId: string, paymentIndex: number): string {
  return `${saleId.toLowerCase()}:${paymentIndex}`;
}

/** Parcela esperada do pagamento (centavos que sobram na 1ª). Total de parcelas inválido → `null`. */
export function expectedParcelCents(amountCents: number, installmentsTotal: number, installmentNumber: number): number | null {
  if (!Number.isSafeInteger(installmentsTotal) || installmentsTotal < 1 || installmentNumber < 1 || installmentNumber > installmentsTotal) return null;
  return splitInstallments(amountCents, installmentsTotal)[installmentNumber - 1] ?? null;
}

export type MatchOptions = {
  /** Parcelas já tomadas por outra linha ativa (`parcelKey`). */
  taken: ReadonlySet<string>;
  /** Pares (`pairKey`) que esta linha já teve e foram desfeitos: não voltam sozinhos. */
  excluded: ReadonlySet<string>;
  /** `pos_settings.card_fee_ppm` da empresa (ou `null`). */
  feeConfig: unknown;
};

const upper = (value: string | null) => (value === null ? null : value.trim().toUpperCase());

function noPair(reason: MatchReason): MatchDecision {
  return { rule: 'sem_par', state: 'sem_par', reasons: [reason], confidence: 0, candidate: null, expectedGrossCents: null, differenceCents: 0,
    contractedFeeCents: null, feeDifferenceCents: null, legacyRounding: false };
}

function available(line: AcquirerLineRow, candidate: CardPaymentCandidate, options: MatchOptions): boolean {
  return candidate.method === line.method
    && !options.taken.has(parcelKey(candidate.saleId, candidate.paymentIndex, line.kind, line.installmentNumber))
    && !options.excluded.has(pairKey(candidate.saleId, candidate.paymentIndex));
}

function amountFits(line: AcquirerLineRow, candidate: CardPaymentCandidate): boolean {
  const expected = expectedParcelCents(candidate.amountCents, line.installmentsTotal, line.installmentNumber);
  if (expected === null) return false;
  const difference = Math.abs(line.grossCents - expected);
  return difference === 0 || (difference === 1 && candidate.legacy);
}

function compare(line: AcquirerLineRow, candidate: CardPaymentCandidate, rule: 'nsu_autorizacao' | 'valor_data', options: MatchOptions): MatchDecision {
  const reasons: MatchReason[] = [];
  let divergent = false;
  const expected = expectedParcelCents(candidate.amountCents, line.installmentsTotal, line.installmentNumber);
  const differenceCents = expected === null ? line.grossCents : line.grossCents - expected;
  let legacyRounding = false;
  if (differenceCents !== 0) {
    if (Math.abs(differenceCents) === 1 && candidate.legacy && expected !== null) {
      legacyRounding = true;
      reasons.push('arredondamento_rota_antiga');
    } else {
      reasons.push('valor_diferente');
      divergent = true;
    }
  }
  // O NSU da (1) não confere o parcelamento: PDV registrou N× e o adquirente parcelou diferente → divergente (FIX-O5 D-21).
  if (candidate.installments !== line.installmentsTotal) {
    reasons.push('parcelamento_diferente');
    divergent = true;
  }
  let confidence = rule === 'nsu_autorizacao' ? 100 : 80;
  if (line.saleDate !== candidate.saleDate) {
    reasons.push('data_diferente');
    confidence -= 10;
  }
  let contractedFeeCents: number | null = null;
  let feeDifferenceCents: number | null = null;
  if (line.kind === 'venda' || line.kind === 'liquidacao') {
    const fee = cardFee(options.feeConfig, { method: line.method, installments: line.installmentsTotal, brand: line.brand, amountCents: line.grossCents });
    if (fee) {
      contractedFeeCents = fee.cents;
      feeDifferenceCents = line.mdrFeeCents - fee.cents;
      if (feeDifferenceCents > 0) {
        reasons.push('taxa_acima_contratada');
        divergent = true;
      } else if (feeDifferenceCents < 0) {
        reasons.push('taxa_abaixo_contratada');
      }
    }
    if (candidate.saleStatus === 'cancelada') {
      reasons.push('venda_cancelada_no_pdv');
      divergent = true;
    }
    if (line.kind === 'liquidacao' && expected !== null && line.netCents > expected) {
      reasons.push('liquido_acima_do_registrado');
      divergent = true;
    }
  } else if (line.kind === 'cancelamento') {
    if (candidate.saleStatus !== 'cancelada') {
      reasons.push('cancelado_no_adquirente');
      divergent = true;
    }
  } else {
    reasons.push('chargeback');
    divergent = true;
  }
  return {
    rule, state: divergent ? 'divergente' : 'conciliado', reasons, confidence, candidate, expectedGrossCents: expected, differenceCents,
    contractedFeeCents, feeDifferenceCents, legacyRounding,
  };
}

/**
 * Decide o casamento de `line` entre `candidates` (os pagamentos em cartão da empresa no período). A ordem dos candidatos
 * não muda o resultado (a busca é por igualdade e a escolha só acontece com UMA candidata).
 */
export function matchLine(line: AcquirerLineRow, candidates: readonly CardPaymentCandidate[], options: MatchOptions): MatchDecision {
  const nsu = upper(line.nsu);
  const authorization = upper(line.authorizationCode);
  const byNsu = candidates.filter((candidate) => available(line, candidate, options) && candidate.nsu !== null
    && upper(candidate.nsu) === nsu && upper(candidate.authorizationCode) === authorization);
  if (byNsu.length === 1) return compare(line, byNsu[0]!, 'nsu_autorizacao', options);
  if (byNsu.length > 1) return noPair('ambigua');

  const byValue = candidates.filter((candidate) => available(line, candidate, options)
    && candidate.nsu === null
    && candidate.saleDate === line.saleDate
    && candidate.installments === line.installmentsTotal
    && (candidate.brand === null || upper(candidate.brand) === upper(line.brand))
    && amountFits(line, candidate));
  if (byValue.length === 1) return compare(line, byValue[0]!, 'valor_data', options);
  return noPair(byValue.length > 1 ? 'ambigua' : 'nenhuma_venda');
}
