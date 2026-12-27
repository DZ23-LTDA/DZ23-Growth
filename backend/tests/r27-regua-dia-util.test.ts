import { describe, expect, it } from 'vitest';

import { nextBankingDay } from '../shared/src/banking-calendar.js';
import { BANKING_DAY_RULE_SINCE, computeAmountDue, lateDaysOf } from '../shared/src/finance.js';
import { overdueThrough } from '../api/src/reports/library/overdue-rule.js';
import { buildDunningService, DUNNING_SCOPE, PARCELA_1, PARTY_MARIA } from './helpers/dunning-fixtures.js';

/*
 * R27 (REV2): a régua de cobrança, os indicadores, a baixa e o boleto usam o MESMO dia para dizer que uma parcela está em atraso. Vencimento
 * em dia sem expediente bancário espera o próximo dia útil (Código Civil, art. 132, § 1º), nas parcelas que vencem a partir de 01/01/2027.
 */
const addDays = (from: string, count: number): string => new Date(Date.parse(`${from}T00:00:00Z`) + count * 86_400_000).toISOString().slice(0, 10);
const at9 = (date: string): Date => new Date(`${date}T12:00:00.000Z`);
const TERMS = { fineBp: 200, interestMonthlyBp: 100, discountCents: 0, discountUntil: null, graceDays: 0 };

/** Roda a régua todo dia, às 9h de Brasília, e devolve o dia em que a mensagem do passo saiu. */
async function daysSent(dueDate: string, offsetDays: number, from: string, count: number): Promise<{ days: string[]; body: string }> {
  let now = at9(from);
  const built = buildDunningService({ now: () => now });
  built.repository.seedInstallment(DUNNING_SCOPE, { id: PARCELA_1, partyId: PARTY_MARIA, dueDate, amountCents: 100_000, number: 1, installmentsCount: 1,
    description: 'Venda nº 10', ownerId: 'user-vendedor' });
  const policy = await built.repository.atomically(() => built.service.policyFor(undefined, DUNNING_SCOPE));
  await built.repository.atomically(() => built.repository.updatePolicy(undefined, DUNNING_SCOPE, policy.id, { allowSunday: true }, 'user-gestor'));
  await built.repository.atomically(() => built.repository.saveSteps(undefined, DUNNING_SCOPE, policy.id, {
    remove: policy.steps.map((step) => step.id), update: [],
    insert: [{ id: '0b0e2b1c-6f0a-4f35-9b51-0d5a1f3b7a01', position: 9, offsetDays, channels: ['email'], templateKey: offsetDays > 0 ? 'atraso_medio' : 'vence_hoje', attachCharge: false }],
  }));
  const days: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const day = addDays(from, index);
    now = at9(day);
    await built.repository.atomically(() => built.service.plan(undefined, DUNNING_SCOPE, now));
    if ((await built.service.send(DUNNING_SCOPE, now)).sent > 0) days.push(day);
  }
  return { days, body: built.channels.email.sent[0]?.body ?? '' };
}

describe('R27: a régua espera o próximo dia útil', () => {
  it.each([
    ['sábado 02/01/2027, 1 dia depois: terça 05/01', '2027-01-02', 1, '2027-01-05'],
    ['Ano-novo, sexta 01/01/2027, 1 dia depois: terça 05/01', '2027-01-01', 1, '2027-01-05'],
    ['sábado de Carnaval 06/02/2027, 1 dia depois: quinta 11/02', '2027-02-06', 1, '2027-02-11'],
    ['sábado 02/01/2027, 10 dias depois: 14/01', '2027-01-02', 10, '2027-01-14'],
    ['quarta 06/01/2027, 1 dia depois: quinta 07/01', '2027-01-06', 1, '2027-01-07'],
    ['no dia do vencimento continua no dia escrito', '2027-01-02', 0, '2027-01-02'],
    ['vencimento de 2026 fica com a regra de antes', '2026-12-26', 1, '2026-12-27'],
  ])('%s', async (_name, dueDate, offset, expected) => {
    expect((await daysSent(dueDate, offset, addDays(dueDate, -1), 20)).days).toEqual([expected]);
  });

  it('nenhum vencimento da virada fica sem o passo nem recebe duas vezes', async () => {
    for (let index = 0; index < 14; index += 1) {
      const dueDate = addDays('2026-12-25', index);
      const { days } = await daysSent(dueDate, 1, dueDate, 12);
      expect({ dueDate, vezes: days.length }).toEqual({ dueDate, vezes: 1 });
      if (dueDate >= BANKING_DAY_RULE_SINCE) expect({ dueDate, vencida: overdueThrough(days[0]!) >= dueDate }).toEqual({ dueDate, vencida: true });
    }
  });

  it('os dias de atraso da mensagem são os da multa e dos juros', async () => {
    const { days, body } = await daysSent('2027-01-02', 10, '2027-01-01', 20);
    expect(lateDaysOf('2027-01-02', days[0]!)).toBe(10);
    expect(body).toContain('em aberto há 10 dias');
  });
});

describe('R27: multa e juros contam do mesmo dia do boleto', () => {
  it('R$ 1.000,00, 2 % e 1 % ao mês, vencimento no sábado 02/01/2027: nada na segunda; na terça, multa e 1 dia de juros', () => {
    const due = (payDate: string) => computeAmountDue({ openCents: 100_000, dueDate: '2027-01-02', payDate, terms: TERMS });
    expect(due('2027-01-04')).toMatchObject({ fineCents: 0, interestCents: 0, lateDays: 0, totalCents: 100_000 });
    expect(due('2027-01-05')).toMatchObject({ fineCents: 2_000, interestCents: 33, lateDays: 1, totalCents: 102_033 });
  });

  it('todo vencimento de 2027: o devido é o do boleto, que sai com o próximo dia útil', () => {
    for (let index = 0; index < 365; index += 1) {
      const dueDate = addDays('2027-01-01', index);
      for (const wait of [0, 1, 3, 5, 8, 40]) {
        const payDate = addDays(dueDate, wait);
        const of = (date: string) => computeAmountDue({ openCents: 100_000, dueDate: date, payDate, terms: TERMS });
        expect({ dueDate, payDate, ...of(dueDate) }).toEqual({ dueDate, payDate, ...of(nextBankingDay(dueDate)) });
      }
    }
  });

  it('vencimento de 2026 não muda: os dias seguem do vencimento escrito', () => {
    // 26/12/2026 é sábado; 28/12, segunda.
    expect(computeAmountDue({ openCents: 100_000, dueDate: '2026-12-26', payDate: '2026-12-29', terms: TERMS })).toMatchObject({ lateDays: 3, interestCents: 100 });
  });
});
