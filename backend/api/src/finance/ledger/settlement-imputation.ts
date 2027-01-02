import { computeAmountDue } from '../../../../shared/src/finance.js';
import { sumCents } from '../../../../shared/src/money.js';
import { LEGACY_ROUNDING_RULE_VERSION, MONEY_ROUNDING_RULE_VERSION, divideByRule, divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import type { AmountDue } from '../../../../shared/src/finance.js';
import type { MoneyRoundingRuleVersion } from '../../../../shared/src/rounding.js';

/**
 * F3-ARRED (ADR-0001 L-02; PEND-13 decidido em autonomia, aguarda ratificação da dona e do jurídico):
 * imputação do pagamento a menor pelo Código Civil, art. 354 — havendo capital e juros, o pagamento imputa-se
 * PRIMEIRO nos juros vencidos e depois no capital, salvo estipulação em contrário. Entre os encargos, os juros de
 * mora vêm antes da multa. Ordem padrão do DZ23: juros → multa → principal.
 *
 * Não há onde a empresa ou o contrato registre a estipulação "principal primeiro" (nem tela nem coluna); por isso a
 * ordem é fixa (`PAYMENT_IMPUTATION_ORDER`). Quem precisar de outra ordem cria a configuração junto com a tela,
 * em tarefa própria. A baixa manual com valores explícitos continua sendo escolha de quem baixa.
 *
 * Pagamento que nem cobre os encargos vira baixa SÓ de encargos (principal 0): a parcela segue aberta, e o que foi
 * pago de multa e juros não volta a ser cobrado (`chargesCredit`).
 */
export const PAYMENT_IMPUTATION_ORDER = Object.freeze(['juros', 'multa', 'principal'] as const);

export type PaymentImputation = { principalCents: number; fineCents: number; interestCents: number; discountCents: number; excessCents: number };

/**
 * Reparte `paidCents` contra o devido do dia (`due`, já líquido do crédito de encargos). Pago o devido (ou mais):
 * tudo quitado, com o desconto, e o que passar vira `excessCents`. Pago a menor: juros, depois multa, depois
 * principal (até o aberto); sem desconto (o desconto só vale no pagamento integral).
 */
export function imputePayment(paidCents: number, openCents: number, due: AmountDue): PaymentImputation {
  if (paidCents >= due.totalCents) {
    return { principalCents: openCents, fineCents: due.fineCents, interestCents: due.interestCents, discountCents: due.discountCents, excessCents: paidCents - due.totalCents };
  }
  let rest = paidCents;
  const interestCents = Math.min(rest, due.interestCents);
  rest -= interestCents;
  const fineCents = Math.min(rest, due.fineCents);
  rest -= fineCents;
  const principalCents = Math.min(rest, openCents);
  return { principalCents, fineCents, interestCents, discountCents: 0, excessCents: rest - principalCents };
}

/** Baixa já gravada da parcela (o que o crédito precisa saber). */
export type ImputationSettlement = {
  id: string; kind: 'baixa' | 'estorno'; reversalOf: string | null; paidOn: string; createdAt: string;
  principalCents: number; fineCents: number; interestCents: number;
  /**
   * F3-FIX9 — retrato gravado NA BAIXA (001801): multa e juros do PRÓPRIO principal que ela quitou, pelas condições do
   * título e pela regra de arredondamento daquele dia. `null`/ausente = baixa legada (antes da 001801).
   */
  ownFineCents?: number | null; ownInterestCents?: number | null; chargesRoundingRule?: string | null;
};

export type ChargesCredit = { fineCents: number; interestCents: number };

/** Encargos próprios de `principalCents` pagos em `paidOn` (sem desconto, sem carência), pela regra dada. */
export function ownCharges(principalCents: number, installment: { dueDate: string }, paidOn: string,
  terms: { fineBp: number; interestMonthlyBp: number }, rule: MoneyRoundingRuleVersion = MONEY_ROUNDING_RULE_VERSION): ChargesCredit {
  const due = computeAmountDue({ openCents: principalCents, dueDate: installment.dueDate, payDate: paidOn,
    terms: { fineBp: terms.fineBp, interestMonthlyBp: terms.interestMonthlyBp, discountCents: 0, discountUntil: null, graceDays: 0 } });
  if (rule === MONEY_ROUNDING_RULE_VERSION) return { fineCents: due.fineCents, interestCents: due.interestCents };
  // Regra antiga (half-away-v1): multa uma vez e juros simples / 30 dias, com o empate e os dias daquela época (do vencimento escrito). O que a
  // baixa antiga já pagou não é refeito pela regra de hoje.
  if (due.lateDays === 0) return { fineCents: 0, interestCents: 0 };
  const lateDays = Math.round((Date.parse(paidOn) - Date.parse(installment.dueDate)) / 86_400_000);
  const base = BigInt(principalCents);
  return {
    fineCents: Number(divideByRule(base * BigInt(terms.fineBp), 10_000n, rule)),
    interestCents: Number(divideByRule(base * BigInt(terms.interestMonthlyBp) * BigInt(lateDays), 300_000n, rule)),
  };
}

/**
 * Parte de uma porção (`baseCents` do aberto `openCents`) no crédito: proporcional, NBR 5891; a porção que quita o
 * aberto inteiro leva o crédito inteiro (a soma das partes fecha no centavo).
 */
export function chargesCreditShare(credit: ChargesCredit, baseCents: number, openCents: number): ChargesCredit {
  if (baseCents >= openCents || openCents <= 0) return { ...credit };
  if (baseCents <= 0) return { fineCents: 0, interestCents: 0 };
  const part = (value: number) => Number(divideRoundHalfEven(BigInt(value) * BigInt(baseCents), BigInt(openCents)));
  return { fineCents: part(credit.fineCents), interestCents: part(credit.interestCents) };
}

/**
 * Multa e juros já pagos ADIANTADOS pelo principal que ainda está aberto (efeito da imputação juros → multa →
 * principal). O cálculo do devido (`computeAmountDue`) cobra multa e juros sobre o principal aberto desde o
 * vencimento; sem este crédito, o que a baixa anterior pagou de encargos desse principal seria cobrado de novo.
 *
 * Para cada baixa ativa (estornos e baixas estornadas saem), em ordem de data e gravação:
 * - "encargos próprios" = multa e juros do principal que ela quitou, do vencimento até a data dela. F3-FIX9: vêm do
 *   RETRATO gravado na baixa (condições e regra daquele dia); baixa legada sem retrato refaz a conta com as condições
 *   atuais e a regra `half-away-v1` (a que gerou os valores dela) — o cálculo de antes;
 * - baixa com retrato: consome do crédito só a PARTE da porção dela (proporcional ao principal quitado sobre o aberto
 *   antes dela) e, se pagou acima de "encargos próprios − parte", o excesso entra no crédito. Pagar abaixo (dispensa)
 *   não come a parte das outras porções;
 * - baixa legada: crédito = max(0, crédito + pago − encargos próprios) (o cálculo de antes).
 * Cada encargo tem o seu crédito.
 */
export function chargesCredit(
  settlements: readonly ImputationSettlement[],
  installment: { dueDate: string; amountCents: number },
  terms: { fineBp: number; interestMonthlyBp: number },
): ChargesCredit {
  const reversed = new Set(settlements.filter((row) => row.kind === 'estorno' && row.reversalOf).map((row) => row.reversalOf!.toLowerCase()));
  const active = settlements
    .filter((row) => row.kind === 'baixa' && !reversed.has(row.id.toLowerCase()))
    .sort((left, right) => (left.paidOn === right.paidOn ? (left.createdAt === right.createdAt ? left.id.localeCompare(right.id) : left.createdAt.localeCompare(right.createdAt))
      : left.paidOn.localeCompare(right.paidOn)));
  let credit: ChargesCredit = { fineCents: 0, interestCents: 0 };
  let open = installment.amountCents;
  for (const row of active) {
    const snapshot = snapshotOf(row);
    if (snapshot) {
      const share = chargesCreditShare(credit, row.principalCents, open);
      const step = (pool: number, part: number, own: number, paid: number) => {
        const used = Math.min(part, own);
        return sumCents([pool, -used, Math.max(0, sumCents([paid, -sumCents([own, -used])]))]);
      };
      credit = { fineCents: step(credit.fineCents, share.fineCents, snapshot.fineCents, row.fineCents),
        interestCents: step(credit.interestCents, share.interestCents, snapshot.interestCents, row.interestCents) };
    } else {
      const own = ownCharges(row.principalCents, installment, row.paidOn, terms, LEGACY_ROUNDING_RULE_VERSION);
      credit = { fineCents: Math.max(0, sumCents([credit.fineCents, row.fineCents, -own.fineCents])),
        interestCents: Math.max(0, sumCents([credit.interestCents, row.interestCents, -own.interestCents])) };
    }
    open = Math.max(0, open - row.principalCents);
  }
  return credit;
}

function snapshotOf(row: ImputationSettlement): ChargesCredit | null {
  if (row.ownFineCents === null || row.ownFineCents === undefined || row.ownInterestCents === null || row.ownInterestCents === undefined) return null;
  return { fineCents: row.ownFineCents, interestCents: row.ownInterestCents };
}

/** O devido do dia menos o crédito de encargos (cada encargo para em zero); o total é refeito. */
export function applyChargesCredit(due: AmountDue, credit: ChargesCredit): AmountDue {
  if (credit.fineCents === 0 && credit.interestCents === 0) return due;
  const fineCents = Math.max(0, due.fineCents - credit.fineCents);
  const interestCents = Math.max(0, due.interestCents - credit.interestCents);
  const totalCents = Math.max(0, sumCents([due.principalCents, fineCents, interestCents, -due.discountCents]));
  return { ...due, fineCents, interestCents, totalCents };
}
