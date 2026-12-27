/**
 * F3-A2: vocabulário e contas do financeiro (compartilhado com o front).
 *
 * Dinheiro em centavos inteiros (`*Cents`), percentuais em pontos-base (`*Bp`), datas `AAAA-MM-DD`
 * e competência `AAAA-MM`, sempre como texto. Toda conta de dinheiro passa por `money.ts` (BigInt).
 */

import { BankingCalendarError, nextBankingDay } from './banking-calendar.js';
import { DEFAULT_BUSINESS_TIME_ZONE, businessToday as businessTodayIn } from './business-date.js';
import { applyBp, proRataInterest, sumCents } from './money.js';
import { daysInMonth, isValidIsoDate } from './recurrence.js';

export { competenceOf } from './recurrence.js';

export const FINANCE_DIRECTIONS = ['receber', 'pagar'] as const;
export type FinanceDirection = (typeof FINANCE_DIRECTIONS)[number];

export const INSTALLMENT_STATUSES = ['aberta', 'parcial', 'paga', 'cancelada', 'renegociada'] as const;
export type InstallmentStatus = (typeof INSTALLMENT_STATUSES)[number];

/**
 * F3-TARIFA: `cobranca` = título gerado pela liquidação de uma cobrança (tarifa do provedor e a devolução dela; migração 001802).
 * F4-H4 (ADR-0006): `nota_fiscal` = crédito do cliente pela devolução de uma nota emitida; `nota_recebida` = conta a pagar
 * lançada a partir de uma nota recebida (F4-F3). Só o fiscal cria títulos destas origens (migração 001370).
 * F5-C4: `compra` = conta a pagar de um recebimento de compra SEM nota fiscal (`origin_ref` = id do recebimento, uma por
 * recebimento: índice `fin_documents_purchase_receipt_payable_key`, migração 20261213000800). Recebimento com nota usa
 * `nota_recebida` (uma por nota). Só o recebimento cria títulos desta origem (a API de títulos não aceita origem no corpo).
 */
export const FINANCE_ORIGINS = ['manual', 'venda', 'contrato', 'pdv', 'comissao', 'conciliacao', 'dda',
  'importacao', 'migracao', 'renegociacao', 'recorrencia', 'agente', 'cobranca', 'nota_fiscal', 'nota_recebida', 'compra'] as const;

/** F5-C4: origens que só nascem das compras (recebimento sem nota). */
export const PURCHASE_FINANCE_ORIGINS = ['compra'] as const;
export type FinanceOrigin = (typeof FINANCE_ORIGINS)[number];

/** F4-H4: origens que só o fiscal cria (via `fiscal` do razão). */
export const FISCAL_FINANCE_ORIGINS = ['nota_fiscal', 'nota_recebida'] as const;

/** Origens com referência única pelo índice `fin_documents_origin_key` (migração 000300). */
export const ORIGIN_KEY_ORIGINS = ['venda', 'contrato', 'pdv', 'comissao'] as const;

/**
 * Títulos destas origens só são alterados pela própria origem (venda, contrato, PDV, comissão).
 * F3-FIX10: + `cobranca` — o título da tarifa do provedor só muda pelo fluxo da cobrança (a referência dele é única por
 * outro índice, `fin_documents_provider_fee_key`, migração 001802).
 */
export const LOCKED_ORIGINS = [...ORIGIN_KEY_ORIGINS, 'cobranca'] as const;
export type LockedOrigin = (typeof LOCKED_ORIGINS)[number];

/** 22 formas de pagamento (paridade com a Conta Azul). */
export const FINANCE_PAYMENT_METHODS = ['dinheiro', 'pix', 'pix_automatico', 'boleto', 'boleto_pix',
  'cartao_credito', 'cartao_debito', 'link_cartao', 'transferencia', 'ted', 'debito_automatico', 'cheque',
  'deposito', 'carteira_digital', 'credito_loja', 'vale_alimentacao', 'vale_refeicao', 'vale_presente',
  'cashback', 'permuta', 'a_combinar', 'outro'] as const;
export type FinancePaymentMethod = (typeof FINANCE_PAYMENT_METHODS)[number];

export const DRE_GROUPS = ['receita_bruta', 'deducoes', 'custos', 'despesas_operacionais',
  'receitas_financeiras', 'despesas_financeiras', 'outras_receitas', 'outras_despesas',
  'impostos_sobre_lucro', 'investimentos', 'retiradas', 'tributos_cobrados'] as const;
export type DreGroup = (typeof DRE_GROUPS)[number];

/** Condições de cobrança: multa (bp, uma vez), juros ao mês (bp, pro rata), desconto até uma data e carência da multa. */
export interface ChargeTerms {
  fineBp: number;
  interestMonthlyBp: number;
  discountCents: number;
  discountUntil: string | null;
  graceDays: number;
}

export const DEFAULT_CHARGE_TERMS: ChargeTerms = Object.freeze({
  fineBp: 200,
  interestMonthlyBp: 100,
  discountCents: 0,
  discountUntil: null,
  graceDays: 0,
});

/** Teto da multa em relação de consumo (CDC, art. 52, § 1º: 2 %). Quem valida o título decide se se aplica. */
export const MAX_CONSUMER_FINE_BP = 200;

export type FinanceErrorCode = 'FINANCE_AMOUNT_INVALID' | 'FINANCE_DATE_INVALID' | 'FINANCE_TERMS_INVALID';

const messages: Record<FinanceErrorCode, string> = {
  FINANCE_AMOUNT_INVALID: 'Valor inválido: use centavos inteiros, sem valor negativo.',
  FINANCE_DATE_INVALID: 'Data inválida. Use AAAA-MM-DD com um dia que exista.',
  FINANCE_TERMS_INVALID: 'Condições de cobrança inválidas: confira multa, juros, desconto e carência.',
};

export class FinanceError extends Error {
  constructor(readonly code: FinanceErrorCode) {
    super(messages[code]);
    this.name = 'FinanceError';
  }
}

export interface AmountDue {
  principalCents: number;
  fineCents: number;
  interestCents: number;
  discountCents: number;
  totalCents: number;
  /** Dias corridos de atraso (`lateDaysOf`); 0 quando o pagamento está em dia. */
  lateDays: number;
}

const MAX_BP = 10_000;
const DAY_MS = 86_400_000;

/**
 * Vencimento em dia sem expediente bancário: desde quando a régua, a inadimplência dos indicadores e os DIAS de atraso esperam o próximo
 * dia útil. Fonte: Código Civil, art. 132, § 1º (o prazo que vence em feriado vai até o dia útil seguinte) e Lei 7.089/1983, art. 1º (nos bancos, sem
 * juros de mora do título vencido em sábado, domingo ou feriado e pago no primeiro dia depois). É também o vencimento que já vai no boleto
 * e no Pix. Parcela com vencimento de antes desta data segue contando os dias do vencimento escrito nela.
 */
export const BANKING_DAY_RULE_SINCE = '2027-01-01';

/** Dia em que o atraso começa a contar: o próximo dia útil, ou (vencimento de antes de `BANKING_DAY_RULE_SINCE`) o próprio vencimento. */
export function lateCountFrom(dueDate: string): string {
  return dueDate >= BANKING_DAY_RULE_SINCE ? effectiveDueDate(dueDate) : dueDate;
}

/** Dias corridos de atraso em `day`; 0 até o próximo dia útil do vencimento. A mesma conta na baixa, na cobrança, na régua e no Início. */
export function lateDaysOf(dueDate: string, day: string): number {
  return day > effectiveDueDate(dueDate) ? daysBetween(lateCountFrom(dueDate), day) : 0;
}

/**
 * Quanto pagar de um título em aberto numa data:
 * - até o vencimento (ou até o próximo dia útil, se o vencimento não for dia útil) → sem multa nem juros;
 * - em atraso → multa uma vez sobre o aberto (`applyBp`) só depois de `graceDays` dias de atraso, e
 *   juros `proRataInterest(aberto, interestMonthlyBp, dias)`, com os dias de `lateDaysOf`;
 * - desconto só se `payDate <= discountUntil`, limitado ao aberto;
 * - `totalCents = principal + multa + juros − desconto`, nunca negativo.
 */
export function computeAmountDue(input: { openCents: number; dueDate: string; payDate: string; terms: ChargeTerms }): AmountDue {
  const { openCents, dueDate, payDate } = input;
  if (typeof openCents !== 'number' || !Number.isSafeInteger(openCents) || openCents < 0) throw new FinanceError('FINANCE_AMOUNT_INVALID');
  if (!isValidIsoDate(dueDate) || !isValidIsoDate(payDate)) throw new FinanceError('FINANCE_DATE_INVALID');
  const terms = validTerms(input.terms);

  const lateDays = lateDaysOf(dueDate, payDate);
  const late = lateDays > 0;
  const fineCents = late && lateDays > terms.graceDays ? applyBp(openCents, terms.fineBp) : 0;
  const interestCents = late ? proRataInterest(openCents, terms.interestMonthlyBp, lateDays) : 0;
  const discountCents = terms.discountUntil !== null && payDate <= terms.discountUntil
    ? Math.min(terms.discountCents, openCents)
    : 0;
  const totalCents = Math.max(0, sumCents([openCents, fineCents, interestCents, -discountCents]));
  return { principalCents: openCents, fineCents, interestCents, discountCents, totalCents, lateDays };
}

/**
 * "Hoje" da empresa como `AAAA-MM-DD`: delega à função única de `business-date.ts` (F3-FUSO). O fuso é o da empresa
 * (`public.companies.timezone`); sem ele, `America/Sao_Paulo`.
 */
export function businessToday(now: Date = new Date(), timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new FinanceError('FINANCE_DATE_INVALID');
  return businessTodayIn(now, timeZone);
}

/** Soma meses (pode ser negativo) e prende no último dia do mês: 31/01 + 1 → 28/02 (ou 29). */
export function addMonthsClamped(date: string, months: number): string {
  if (!isValidIsoDate(date) || !Number.isSafeInteger(months)) throw new FinanceError('FINANCE_DATE_INVALID');
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const monthIndex = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(monthIndex / 12);
  const targetMonth = monthIndex - targetYear * 12 + 1;
  if (targetYear < 1 || targetYear > 9999) throw new FinanceError('FINANCE_DATE_INVALID');
  const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

function validTerms(terms: ChargeTerms): ChargeTerms {
  const isBp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_BP;
  const isNonNegativeInt = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (
    typeof terms !== 'object' || terms === null
    || !isBp(terms.fineBp) || !isBp(terms.interestMonthlyBp)
    || !isNonNegativeInt(terms.discountCents) || !isNonNegativeInt(terms.graceDays)
    || !(terms.discountUntil === null || isValidIsoDate(terms.discountUntil))
  ) {
    throw new FinanceError('FINANCE_TERMS_INVALID');
  }
  return terms;
}

/** Último dia para pagar sem encargos: o vencimento, ou o próximo dia útil se ele não for dia útil. */
function effectiveDueDate(dueDate: string): string {
  try {
    return nextBankingDay(dueDate);
  } catch (error) {
    if (error instanceof BankingCalendarError) throw new FinanceError('FINANCE_DATE_INVALID');
    throw error;
  }
}

function daysBetween(from: string, to: string): number {
  const toUtc = (date: string) => {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    return Date.UTC(year, month - 1, day);
  };
  return Math.round((toUtc(to) - toUtc(from)) / DAY_MS);
}
