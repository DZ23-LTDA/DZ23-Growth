import { describe, expect, it } from 'vitest';

import {
  addMonthsClamped,
  businessToday,
  competenceOf,
  computeAmountDue,
  DEFAULT_CHARGE_TERMS,
  DRE_GROUPS,
  FINANCE_DIRECTIONS,
  FINANCE_ORIGINS,
  FINANCE_PAYMENT_METHODS,
  FinanceError,
  INSTALLMENT_STATUSES,
  LOCKED_ORIGINS,
  MAX_CONSUMER_FINE_BP,
  type ChargeTerms,
} from '../shared/src/finance.js';

/*
 * F3-A2: juros, multa e desconto de um título em aberto, competência e "hoje" no fuso de São Paulo.
 * Valores fixos do plano (Tarefa A2, Passo 1).
 */

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(FinanceError);
    return (error as FinanceError).code;
  }
  return 'NO_ERROR';
}

describe('constantes do financeiro', () => {
  it('listas fechadas do plano', () => {
    expect(FINANCE_DIRECTIONS).toEqual(['receber', 'pagar']);
    expect(INSTALLMENT_STATUSES).toEqual(['aberta', 'parcial', 'paga', 'cancelada', 'renegociada']);
    // F3-TARIFA (migração 001802): + 'cobranca' (tarifa do provedor e a devolução dela) — eram 12.
    // F4-H4 (migração 001370): + 'nota_fiscal' e 'nota_recebida' (títulos que só o fiscal cria) — eram 13.
    // F5-C4 (migração 20261213000800): + 'compra' (conta a pagar do recebimento sem nota) — eram 15.
    expect(FINANCE_ORIGINS).toHaveLength(16);
    expect(FINANCE_ORIGINS.at(-1)).toBe('compra');
    // F3-FIX10: + 'cobranca' (tarifa do provedor: só o fluxo da cobrança muda o título).
    expect(LOCKED_ORIGINS).toEqual(['venda', 'contrato', 'pdv', 'comissao', 'cobranca']);
    for (const origin of LOCKED_ORIGINS) expect(FINANCE_ORIGINS).toContain(origin);
    expect(FINANCE_PAYMENT_METHODS).toHaveLength(22);
    expect(new Set(FINANCE_PAYMENT_METHODS).size).toBe(22);
    // R27: o imposto cobrado do cliente (tributos_cobrados) é o décimo segundo.
    expect(DRE_GROUPS).toHaveLength(12);
  });

  it('condições padrão: multa 2 %, juros 1 % ao mês, sem desconto nem carência', () => {
    expect(DEFAULT_CHARGE_TERMS).toEqual({ fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 });
    expect(MAX_CONSUMER_FINE_BP).toBe(200);
    expect(Object.isFrozen(DEFAULT_CHARGE_TERMS)).toBe(true);
  });
});

describe('computeAmountDue', () => {
  it('2 dias de atraso: multa 2 % uma vez e juros pro rata (exemplo do plano)', () => {
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-12', terms: DEFAULT_CHARGE_TERMS })).toEqual({
      principalCents: 40000, fineCents: 800, interestCents: 27, discountCents: 0, totalCents: 40827, lateDays: 2,
    });
  });

  it('pago no vencimento ou antes: sem multa nem juros', () => {
    for (const payDate of ['2027-03-10', '2027-03-01']) {
      expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate, terms: DEFAULT_CHARGE_TERMS })).toEqual({
        principalCents: 40000, fineCents: 0, interestCents: 0, discountCents: 0, totalCents: 40000, lateDays: 0,
      });
    }
  });

  it('vencimento num sábado pago na segunda: sem multa nem juros', () => {
    // 2027-03-13 é sábado; 2027-03-15, segunda.
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-13', payDate: '2027-03-15', terms: DEFAULT_CHARGE_TERMS })).toMatchObject({
      fineCents: 0, interestCents: 0, totalCents: 40000, lateDays: 0,
    });
  });

  it('vencimento no sábado pago na terça: juros contados do vencimento original', () => {
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-13', payDate: '2027-03-16', terms: DEFAULT_CHARGE_TERMS })).toEqual({
      principalCents: 40000, fineCents: 800, interestCents: 40, discountCents: 0, totalCents: 40840, lateDays: 3,
    });
  });

  it('vencimento na sexta-feira antes do Carnaval pago na quarta de cinzas: em dia', () => {
    // 2027-02-05 sexta; 08 e 09 Carnaval; 10 (quarta) é o próximo dia útil.
    expect(computeAmountDue({ openCents: 1000, dueDate: '2027-02-06', payDate: '2027-02-10', terms: DEFAULT_CHARGE_TERMS })).toMatchObject({
      totalCents: 1000, lateDays: 0,
    });
  });

  it('desconto só até discountUntil (inclusive)', () => {
    const terms: ChargeTerms = { ...DEFAULT_CHARGE_TERMS, discountCents: 1000, discountUntil: '2027-03-05' };
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-05', terms })).toMatchObject({
      discountCents: 1000, totalCents: 39000,
    });
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-06', terms })).toMatchObject({
      discountCents: 0, totalCents: 40000,
    });
  });

  it('carência: multa só depois de graceDays; juros desde o vencimento', () => {
    const terms: ChargeTerms = { ...DEFAULT_CHARGE_TERMS, graceDays: 3 };
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-13', terms })).toMatchObject({
      fineCents: 0, interestCents: 40, totalCents: 40040, lateDays: 3,
    });
    expect(computeAmountDue({ openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-14', terms })).toMatchObject({
      fineCents: 800, interestCents: 53, totalCents: 40853, lateDays: 4,
    });
  });

  it('total nunca negativo: desconto maior que o aberto fica limitado ao aberto', () => {
    const terms: ChargeTerms = { ...DEFAULT_CHARGE_TERMS, discountCents: 5000, discountUntil: '2027-03-10' };
    expect(computeAmountDue({ openCents: 3000, dueDate: '2027-03-10', payDate: '2027-03-10', terms })).toEqual({
      principalCents: 3000, fineCents: 0, interestCents: 0, discountCents: 3000, totalCents: 0, lateDays: 0,
    });
  });

  it('aberto zero não gera multa nem juros', () => {
    expect(computeAmountDue({ openCents: 0, dueDate: '2027-03-10', payDate: '2027-04-10', terms: DEFAULT_CHARGE_TERMS })).toMatchObject({
      fineCents: 0, interestCents: 0, totalCents: 0, lateDays: 31,
    });
  });

  it('entrada inválida → erro com código', () => {
    const base = { openCents: 40000, dueDate: '2027-03-10', payDate: '2027-03-12', terms: DEFAULT_CHARGE_TERMS };
    expect(codeOf(() => computeAmountDue({ ...base, openCents: -1 }))).toBe('FINANCE_AMOUNT_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, openCents: 1.5 }))).toBe('FINANCE_AMOUNT_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, dueDate: '2027-02-29' }))).toBe('FINANCE_DATE_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, payDate: '12/03/2027' }))).toBe('FINANCE_DATE_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, fineBp: -1 } }))).toBe('FINANCE_TERMS_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, fineBp: 10001 } }))).toBe('FINANCE_TERMS_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, interestMonthlyBp: 0.5 } }))).toBe('FINANCE_TERMS_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, discountCents: -1 } }))).toBe('FINANCE_TERMS_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, graceDays: -1 } }))).toBe('FINANCE_TERMS_INVALID');
    expect(codeOf(() => computeAmountDue({ ...base, terms: { ...DEFAULT_CHARGE_TERMS, discountUntil: '2027-13-01' } }))).toBe('FINANCE_TERMS_INVALID');
  });
});

describe('datas do financeiro', () => {
  it('competenceOf', () => {
    expect(competenceOf('2027-03-15')).toBe('2027-03');
  });

  it('businessToday usa America/Sao_Paulo', () => {
    expect(businessToday(new Date('2027-03-11T02:30:00Z'))).toBe('2027-03-10');
    expect(businessToday(new Date('2027-03-11T03:00:00Z'))).toBe('2027-03-11');
    expect(businessToday(new Date('2027-12-31T23:59:00-03:00'))).toBe('2027-12-31');
  });

  it('addMonthsClamped prende no último dia do mês', () => {
    expect(addMonthsClamped('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonthsClamped('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonthsClamped('2027-03-31', -1)).toBe('2027-02-28');
    expect(addMonthsClamped('2027-12-15', 1)).toBe('2028-01-15');
    expect(addMonthsClamped('2027-01-15', -13)).toBe('2025-12-15');
    expect(addMonthsClamped('2027-05-10', 0)).toBe('2027-05-10');
  });

  it('addMonthsClamped recusa data ou meses inválidos', () => {
    expect(codeOf(() => addMonthsClamped('2027-02-30', 1))).toBe('FINANCE_DATE_INVALID');
    expect(codeOf(() => addMonthsClamped('2027-01-31', 1.5))).toBe('FINANCE_DATE_INVALID');
  });
});
