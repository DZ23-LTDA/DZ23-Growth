import { computeAmountDue } from '../../../../shared/src/finance.js';
import { sumCents } from '../../../../shared/src/money.js';

import type { AmountDue } from '../../../../shared/src/finance.js';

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
};

export type ChargesCredit = { fineCents: number; interestCents: number };

/**
 * Multa e juros já pagos ADIANTADOS pelo principal que ainda está aberto (efeito da imputação juros → multa →
 * principal). O cálculo do devido (`computeAmountDue`) cobra multa e juros sobre o principal aberto desde o
 * vencimento; sem este crédito, o que a baixa anterior pagou de encargos desse principal seria cobrado de novo.
 *
 * Para cada baixa ativa (estornos e baixas estornadas saem), em ordem de data e gravação: "encargos próprios" =
 * multa e juros do principal que ela quitou, do vencimento até a data dela (mesma conta do devido). O que pagou
 * acima disso entra no crédito; o que pagou abaixo consome o crédito (nunca abaixo de zero — dispensa ou baixa
 * antiga sem encargos não ressuscita cobrança). Cada encargo tem o seu crédito; arredondamento por baixa (NBR 5891).
 */
export function chargesCredit(
  settlements: readonly ImputationSettlement[],
  installment: { dueDate: string },
  terms: { fineBp: number; interestMonthlyBp: number },
): ChargesCredit {
  const reversed = new Set(settlements.filter((row) => row.kind === 'estorno' && row.reversalOf).map((row) => row.reversalOf!.toLowerCase()));
  const active = settlements
    .filter((row) => row.kind === 'baixa' && !reversed.has(row.id.toLowerCase()))
    .sort((left, right) => (left.paidOn === right.paidOn ? (left.createdAt === right.createdAt ? left.id.localeCompare(right.id) : left.createdAt.localeCompare(right.createdAt))
      : left.paidOn.localeCompare(right.paidOn)));
  let fine = 0;
  let interest = 0;
  for (const row of active) {
    const own = computeAmountDue({ openCents: row.principalCents, dueDate: installment.dueDate, payDate: row.paidOn,
      terms: { fineBp: terms.fineBp, interestMonthlyBp: terms.interestMonthlyBp, discountCents: 0, discountUntil: null, graceDays: 0 } });
    fine = Math.max(0, sumCents([fine, row.fineCents, -own.fineCents]));
    interest = Math.max(0, sumCents([interest, row.interestCents, -own.interestCents]));
  }
  return { fineCents: fine, interestCents: interest };
}

/** O devido do dia menos o crédito de encargos (cada encargo para em zero); o total é refeito. */
export function applyChargesCredit(due: AmountDue, credit: ChargesCredit): AmountDue {
  if (credit.fineCents === 0 && credit.interestCents === 0) return due;
  const fineCents = Math.max(0, due.fineCents - credit.fineCents);
  const interestCents = Math.max(0, due.interestCents - credit.interestCents);
  const totalCents = Math.max(0, sumCents([due.principalCents, fineCents, interestCents, -due.discountCents]));
  return { ...due, fineCents, interestCents, totalCents };
}
