import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { splitPayment } from '../api/src/payments/webhooks/index.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../shared/src/rounding.js';
import { apiActor, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';

import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { SettlementRow } from '../api/src/finance/ledger/ledger.types.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { F3ArredHarness } from './f3-arred-contract.js';
import type { ServiceFixture } from './helpers/finance-ledger-service-contract.js';

/*
 * F3-FIX9 — o MESMO contrato roda em memória (f3-fix9.test.ts) e no Postgres real (f3-fix9.integration.test.ts):
 *   1. AccountingEvent.timezone = fuso da empresa (America/Rio_Branco), não o texto fixo de São Paulo;
 *   2. cada baixa guarda os encargos do PRÓPRIO principal que quitou (multa e juros pelas condições e pela regra de
 *      arredondamento daquele dia: snapshot) e o crédito de encargos usa esse retrato, não as condições atuais do título;
 *      a baixa de uma porção consome só a PARTE dela no crédito (dispensar juros de uma porção não come o crédito da outra);
 *      o segundo pagamento depois de uma baixa só de encargos cobra os encargos uma vez só.
 * Título: R$ 100,00 a receber, vencimento 10/03/2027 (quarta), multa 2 %, juros 1 % a.m.
 *   25/03/2027 (15 dias): R$ 50,00 pagos → juros 0,50, multa 2,00, principal 47,50. Encargos próprios dos 47,50:
 *   multa 0,95, juros 0,2375 → 0,24 (NBR 5891). Crédito: multa 1,05, juros 0,26.
 */
export type F3Fix9Harness = F3ArredHarness & {
  /** Fuso de negócio da empresa (memória: setup; Postgres: public.companies.timezone). */
  setTimeZone(scope: FinanceScope, timeZone: string): Promise<void>;
};

const cobranca: FinanceActor = { actorId: 'sistema-cobranca', access: 'system', via: 'cobranca' };
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

export function f3Fix9Contract(harness: () => F3Fix9Harness): void {
  const h = () => harness();

  async function title(fx: ServiceFixture): Promise<{ installmentId: string; documentId: string }> {
    const view = await h().run(fx.scope, (tx) => h().service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 10_000 }],
      installments: { count: 1, firstDueDate: '2027-03-10', every: 'mes' },
    })));
    return { installmentId: view.installments[0]!.id, documentId: view.document.id };
  }

  const due = (fx: ServiceFixture, installmentId: string, payDate: string) =>
    h().run(fx.scope, (tx) => h().service.amountDue(tx, fx.scope, installmentId, payDate));

  async function payByCharge(fx: ServiceFixture, installmentId: string, paidOn: string, paidCents: number) {
    const amount = await due(fx, installmentId, paidOn);
    const installment = (await h().run(fx.scope, (tx) => h().ledger.readInstallments(tx, fx.scope, [installmentId])))[0]!;
    const split = splitPayment(paidCents, installment.amountCents - installment.paidCents, amount);
    expect(split.excessCents).toBe(0);
    return h().run(fx.scope, (tx) => h().service.settle(tx, cobranca, fx.scope, {
      installmentId, paidOn, bankAccountId: fx.accountX, method: 'boleto_pix',
      principalCents: split.principalCents, fineCents: split.fineCents, interestCents: split.interestCents, discountCents: split.discountCents,
      source: 'cobranca', sourceRef: `prov-${randomUUID()}`, idempotencyKey: `cobranca:${randomUUID()}`,
    }));
  }

  const stored = async (scope: FinanceScope, id: string): Promise<SettlementRow> =>
    (await h().run(scope, (tx) => h().ledger.findSettlement(tx, scope, id)))!;

  it('F3-FIX9 (1): empresa em America/Rio_Branco → o evento contábil da baixa diz America/Rio_Branco (São Paulo segue o padrão)', async () => {
    const fx = await serviceFixture(h());
    await h().setTimeZone(fx.scope, 'America/Rio_Branco');
    const { installmentId } = await title(fx);
    const paid = await payByCharge(fx, installmentId, '2027-03-25', 5000);
    const event = await h().run(fx.scope, (tx) => h().events.findBySource(tx, fx.scope, 'finance', paid.settlement.id));
    expect(event).toMatchObject({ type: 'finance.settlement.created', timezone: 'America/Rio_Branco', occurredOn: '2027-03-25' });
    const created = await h().run(fx.scope, (tx) => h().events.list(tx, fx.scope, { types: ['finance.document.created'] }));
    expect(created.items.map((item) => item.timezone)).toEqual(['America/Rio_Branco']);

    const sp = await serviceFixture(h());
    const other = await title(sp);
    const spPaid = await payByCharge(sp, other.installmentId, '2027-03-25', 5000);
    expect(await h().run(sp.scope, (tx) => h().events.findBySource(tx, sp.scope, 'finance', spPaid.settlement.id))).toMatchObject({ timezone: 'America/Sao_Paulo' });
  });

  it('F3-FIX9 (2): a baixa guarda os encargos do próprio principal e a regra de arredondamento (snapshot por baixa)', async () => {
    const fx = await serviceFixture(h());
    const { installmentId } = await title(fx);
    const first = await payByCharge(fx, installmentId, '2027-03-25', 5000);
    expect(first.settlement).toMatchObject({ principalCents: 4750, fineCents: 200, interestCents: 50 });
    expect(await stored(fx.scope, first.settlement.id)).toMatchObject({ ownFineCents: 95, ownInterestCents: 24, chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION });
    // Baixa só de encargos (principal 0): encargos próprios 0, tudo o que pagou é crédito.
    const fx2 = await serviceFixture(h());
    const other = await title(fx2);
    const onlyInterest = await payByCharge(fx2, other.installmentId, '2027-03-25', 30);
    expect(await stored(fx2.scope, onlyInterest.settlement.id)).toMatchObject({ principalCents: 0, interestCents: 30, ownFineCents: 0, ownInterestCents: 0,
      chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION });
  });

  it('F3-FIX9 (2): multa e juros do título alterados depois da baixa parcial não mudam o crédito do que já foi pago', async () => {
    const fx = await serviceFixture(h());
    const { installmentId, documentId } = await title(fx);
    await payByCharge(fx, installmentId, '2027-03-25', 5000);
    // Condições novas: multa 10 %, juros 5 % a.m. Aberto 52,50 em 09/04: multa 5,25, juros 2,625 → 2,62.
    await h().run(fx.scope, (tx) => h().ledger.updateDocument(tx, fx.scope, documentId, { fineBp: 1000, interestMonthlyBp: 500, updatedBy: 'teste-fix9' }));
    // Crédito pelo retrato da 1ª baixa (multa 1,05, juros 0,26), não pelas condições novas (que zerariam o crédito).
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ principalCents: 5250, fineCents: 420, interestCents: 236, totalCents: 5906 });
  });

  it('F3-FIX9 (2): baixa posterior que dispensa juros e multa de uma porção não come o crédito da outra porção', async () => {
    const fx = await serviceFixture(h());
    const { installmentId } = await title(fx);
    await payByCharge(fx, installmentId, '2027-03-25', 5000);
    // 09/04: baixa manual de R$ 20,00 dispensando multa e juros (valores explícitos 0). A parte dela no crédito:
    // multa 1,05 × 20/52,50 = 0,40; juros 0,26 × 20/52,50 = 0,099 → 0,10. Sobram multa 0,65 e juros 0,16 para os 32,50.
    await h().run(fx.scope, (tx) => h().service.settle(tx, apiActor, fx.scope, { installmentId, paidOn: '2027-04-09', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', principalCents: 2000, fineCents: 0, interestCents: 0, discountCents: 0, idempotencyKey: `baixa-${randomUUID()}` }));
    // Aberto 32,50 em 09/04: multa 0,65 (já paga) → 0; juros 0,325 → 0,32 − 0,16 = 0,16 (antes: 0,32 − 0,06 = 0,26).
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ principalCents: 3250, fineCents: 0, interestCents: 16, totalCents: 3266 });
  });

  it('F3-FIX9 (2): baixa parcial calculada (sem valores explícitos) usa a parte da porção no crédito e o total de juros fecha', async () => {
    const fx = await serviceFixture(h());
    const { installmentId } = await title(fx);
    await payByCharge(fx, installmentId, '2027-03-25', 5000);
    const part = await h().run(fx.scope, (tx) => h().service.settle(tx, apiActor, fx.scope, { installmentId, paidOn: '2027-04-09', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', principalCents: 2000, idempotencyKey: `baixa-${randomUUID()}` }));
    // Porção 20,00: multa 0,40 − 0,40 = 0; juros 0,20 − 0,10 = 0,10.
    expect(part.settlement).toMatchObject({ principalCents: 2000, fineCents: 0, interestCents: 10 });
    const rest = await h().run(fx.scope, (tx) => h().service.settle(tx, apiActor, fx.scope, { installmentId, paidOn: '2027-04-09', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(rest.settlement).toMatchObject({ principalCents: 3250, fineCents: 0, interestCents: 16 });
    const cash = (await h().run(fx.scope, (tx) => h().ledger.listEntries(tx, fx.scope, {}))).filter((row) => row.basis === 'caixa');
    expect(sum(cash.filter((row) => row.sourceKind === 'baixa_multa').map((row) => row.amountCents))).toBe(200);
    // 50 + 10 + 16 = 76: o mesmo total de juros de quitar o resto de uma vez (50 + 26).
    expect(sum(cash.filter((row) => row.sourceKind === 'baixa_juros').map((row) => row.amountCents))).toBe(76);
  });

  it('F3-FIX9 (2): segundo pagamento depois de uma baixa só de encargos cobra os juros uma vez só e quita a parcela', async () => {
    const fx = await serviceFixture(h());
    const { installmentId } = await title(fx);
    await payByCharge(fx, installmentId, '2027-03-25', 30);
    // 09/04: multa 2,00; juros 1,00 − 0,30 já pagos = 0,70.
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ principalCents: 10_000, fineCents: 200, interestCents: 70, totalCents: 10_270 });
    const second = await payByCharge(fx, installmentId, '2027-04-09', 10_270);
    expect(second.settlement).toMatchObject({ principalCents: 10_000, fineCents: 200, interestCents: 70 });
    expect(second.installment).toMatchObject({ status: 'paga', paidCents: 10_000 });
    expect(await stored(fx.scope, second.settlement.id)).toMatchObject({ ownFineCents: 200, ownInterestCents: 100, chargesRoundingRule: MONEY_ROUNDING_RULE_VERSION });
    const cash = (await h().run(fx.scope, (tx) => h().ledger.listEntries(tx, fx.scope, {}))).filter((row) => row.basis === 'caixa');
    expect(sum(cash.filter((row) => row.sourceKind === 'baixa_juros').map((row) => row.amountCents))).toBe(100);
    expect(sum(cash.map((row) => row.amountCents))).toBe(10_300);
  });
}
