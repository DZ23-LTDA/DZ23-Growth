import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';

import { splitPayment } from '../api/src/payments/webhooks/index.js';
import { MONEY_ROUNDING_RULE_VERSION } from '../shared/src/rounding.js';
import { apiActor, receivable, serviceFixture } from './helpers/finance-ledger-service-contract.js';

import type { AccountingEvent, AccountingEventReader } from '../api/src/accounting-events/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { LedgerEntryRow, SettlementRow } from '../api/src/finance/ledger/ledger.types.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FinanceLedgerServiceHarness, ServiceFixture } from './helpers/finance-ledger-service-contract.js';

/*
 * F3-ARRED (PEND-13 decidido em autonomia; Código Civil art. 354): pagamento a menor é imputado primeiro nos
 * juros, depois na multa e só então no principal. O MESMO contrato roda em memória (f3-arred-imputacao.test.ts)
 * e no Postgres real (f3-arred.integration.test.ts):
 *   - a repartição é a da cobrança (`splitPayment`) e a baixa usa esses valores explícitos (como o aviso do provedor);
 *   - pagamento que nem cobre os encargos vira baixa SÓ de encargos (principal 0): a parcela segue aberta;
 *   - o que já foi pago de multa e juros não é cobrado de novo na baixa seguinte (crédito de encargos);
 *   - razão e AccountingEvent fecham com a baixa: differenceCents = 0.
 * Título: R$ 100,00 a receber, vencimento 10/03/2027 (quarta), multa 2 %, juros 1 % a.m.
 *   25/03/2027 (15 dias): multa R$ 2,00, juros R$ 0,50 → devido R$ 102,50.
 */
export type F3ArredHarness = FinanceLedgerServiceHarness & { events: AccountingEventReader<unknown> };

const cobranca: FinanceActor = { actorId: 'sistema-cobranca', access: 'system', via: 'cobranca' };
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

export function f3ArredImputationContract(harness: () => F3ArredHarness): void {
  const h = () => harness();

  async function title(fx: ServiceFixture): Promise<string> {
    const view = await h().run(fx.scope, (tx) => h().service.createDocument(tx, apiActor, fx.scope, receivable(fx, {
      allocations: [{ categoryId: fx.income, costCenterId: fx.centerA, amountCents: 10_000 }],
      installments: { count: 1, firstDueDate: '2027-03-10', every: 'mes' },
    })));
    return view.installments[0]!.id;
  }

  const due = (fx: ServiceFixture, installmentId: string, payDate: string) =>
    h().run(fx.scope, (tx) => h().service.amountDue(tx, fx.scope, installmentId, payDate));

  /** O que a cobrança faz com um aviso de `paidCents`: reparte e baixa com os valores explícitos. */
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

  async function eventOf(scope: FinanceScope, settlementId: string): Promise<AccountingEvent> {
    const event = await h().run(scope, (tx) => h().events.findBySource(tx, scope, 'finance', settlementId));
    expect(event, `evento da baixa ${settlementId}`).not.toBeNull();
    return event!;
  }

  /** Razão da baixa × baixa × evento: caixa = total pago; linhas do evento = linhas do razão (differenceCents 0). */
  async function assertCoherent(scope: FinanceScope, settlement: SettlementRow, entries: readonly LedgerEntryRow[]): Promise<void> {
    const mine = entries.filter((row) => row.settlementId === settlement.id);
    const cash = mine.filter((row) => row.basis === 'caixa');
    expect(sum(cash.map((row) => row.amountCents)) - settlement.totalCents, 'differenceCents caixa × baixa').toBe(0);
    expect(cash.filter((row) => row.sourceKind === 'baixa_principal').reduce((total, row) => total + row.amountCents, 0)).toBe(settlement.principalCents);
    const event = await eventOf(scope, settlement.id);
    expect(event.type).toBe('finance.settlement.created');
    expect(event.ruleVersion.money).toBe(MONEY_ROUNDING_RULE_VERSION);
    expect(sum(event.lines.map((line) => line.amountCents)) - sum(mine.map((row) => row.amountCents)), 'differenceCents evento × razão').toBe(0);
    expect(event.totalCents).toBe(sum(event.lines.map((line) => line.amountCents)));
    expect(new Set(event.lines.map((line) => line.ledgerEntryId))).toEqual(new Set(mine.map((row) => row.id)));
  }

  it('F3-ARRED: R$ 0,30 pagos de R$ 102,50 → só juros (principal 0); a parcela segue aberta e depois cobra juros − 0,30', async () => {
    const fx = await serviceFixture(h());
    const installmentId = await title(fx);
    expect(await due(fx, installmentId, '2027-03-25')).toMatchObject({ principalCents: 10_000, fineCents: 200, interestCents: 50, totalCents: 10_250 });

    const paid = await payByCharge(fx, installmentId, '2027-03-25', 30);
    expect(paid.settlement).toMatchObject({ principalCents: 0, fineCents: 0, interestCents: 30, discountCents: 0, totalCents: 30 });
    expect(paid.installment).toMatchObject({ status: 'aberta', paidCents: 0, amountCents: 10_000 });
    await assertCoherent(fx.scope, paid.settlement, paid.entries);
    expect(paid.entries.filter((row) => row.settlementId === paid.settlement.id).map((row) => [row.basis, row.sourceKind, row.amountCents]).sort())
      .toEqual([['caixa', 'baixa_juros', 30], ['competencia', 'baixa_juros', 30]]);

    // 09/04 (30 dias): multa 200 inteira (nada dela foi paga) e juros 100 − 30 já pagos.
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ principalCents: 10_000, fineCents: 200, interestCents: 70, totalCents: 10_270 });
  });

  it('F3-ARRED: R$ 50,00 pagos de R$ 102,50 → juros 0,50, multa 2,00, principal 47,50; o resto cobra só os juros novos (sem multa de novo)', async () => {
    const fx = await serviceFixture(h());
    const installmentId = await title(fx);
    const first = await payByCharge(fx, installmentId, '2027-03-25', 5000);
    expect(first.settlement).toMatchObject({ interestCents: 50, fineCents: 200, principalCents: 4750, totalCents: 5000 });
    expect(first.installment).toMatchObject({ status: 'parcial', paidCents: 4750 });
    await assertCoherent(fx.scope, first.settlement, first.entries);

    // 09/04: aberto 52,50. Juros do principal aberto desde o vencimento: 52,5 → 52 (NBR 5891); já pagos por ele 26 (50 − 24
    // dos 47,50 quitados) → 26 = juros de 15 dias sobre 52,50 (26,25). Multa: 2 % de 52,50 = 1,05, já paga → 0.
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ principalCents: 5250, fineCents: 0, interestCents: 26, totalCents: 5276 });
    const rest = await h().run(fx.scope, (tx) => h().service.settle(tx, apiActor, fx.scope, { installmentId, paidOn: '2027-04-09', bankAccountId: fx.accountX,
      method: 'pix', source: 'manual', idempotencyKey: `baixa-${randomUUID()}` }));
    expect(rest.settlement).toMatchObject({ principalCents: 5250, fineCents: 0, interestCents: 26, totalCents: 5276 });
    expect(rest.installment).toMatchObject({ status: 'paga', paidCents: 10_000 });
    await assertCoherent(fx.scope, rest.settlement, rest.entries);

    // Multa total = 2 % de R$ 100,00 (nunca acima: CDC art. 52 § 1º); juros = 50 + 26.
    const all = await h().run(fx.scope, (tx) => h().ledger.listEntries(tx, fx.scope, {}));
    const cash = all.filter((row) => row.basis === 'caixa');
    expect(sum(cash.filter((row) => row.sourceKind === 'baixa_multa').map((row) => row.amountCents))).toBe(200);
    expect(sum(cash.filter((row) => row.sourceKind === 'baixa_juros').map((row) => row.amountCents))).toBe(76);
    expect(sum(cash.map((row) => row.amountCents))).toBe(10_276);
  });

  it('F3-ARRED: estornar a baixa só de juros devolve o devido cheio (o crédito some com o estorno)', async () => {
    const fx = await serviceFixture(h());
    const installmentId = await title(fx);
    const paid = await payByCharge(fx, installmentId, '2027-03-25', 30);
    const reversed = await h().run(fx.scope, (tx) => h().service.reverseSettlement(tx, apiActor, fx.scope, { settlementId: paid.settlement.id,
      reason: 'Aviso do provedor duplicado', idempotencyKey: `estorno-${randomUUID()}` }));
    expect(reversed.settlement).toMatchObject({ kind: 'estorno', principalCents: 0, interestCents: 30, totalCents: 30 });
    expect(await due(fx, installmentId, '2027-04-09')).toMatchObject({ fineCents: 200, interestCents: 100, totalCents: 10_300 });
    const cash = (await h().run(fx.scope, (tx) => h().ledger.listEntries(tx, fx.scope, {}))).filter((row) => row.basis === 'caixa');
    expect(sum(cash.map((row) => row.amountCents))).toBe(0);
  });

  it('F3-ARRED: baixa sem principal e sem encargos continua recusada (nada a baixar)', async () => {
    const fx = await serviceFixture(h());
    const installmentId = await title(fx);
    await expect(h().run(fx.scope, (tx) => h().service.settle(tx, cobranca, fx.scope, { installmentId, paidOn: '2027-03-25', bankAccountId: fx.accountX,
      method: 'pix', principalCents: 0, fineCents: 0, interestCents: 0, discountCents: 0, source: 'cobranca', idempotencyKey: `cobranca:${randomUUID()}` })))
      .rejects.toMatchObject({ code: 'FINANCE_INPUT_INVALID' });
  });
}
