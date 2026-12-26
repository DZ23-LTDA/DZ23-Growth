import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { defaultBankAccountId } from '../api/src/finance/setup/index.js';
import { API_ACTOR, SALE_ACTOR, fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';

/*
 * R27-B6 (D5): cada baixa separa a receita do imposto cobrado, em centavos, com o título já dividido (V02: 920,72 + 79,28; V01: 1.000,00 + 86,10).
 * Juros, multa e desconto não entram nessa divisão; estorno e renegociação carregam o que sobrou de cada parte. Dados SINTETICOS.
 */
async function titulo(receita: number, tributo: number, parcelas: number[]) {
  const fx = fiscalFinanceFixture();
  const scope = await fx.freshScope();
  const vendas = (await fx.setup.categoryBySystemKey(undefined, scope, 'vendas_produtos')).id;
  const cobrado = (await fx.setup.ensureSystemCategory(undefined, scope, 'cbs_ibs_cobrados')).id;
  const { document, installments } = await fx.ledger.createDocument(undefined, SALE_ACTOR, scope, {
    direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2026-12-20', origin: 'venda', originRef: randomUUID(), ownerId: 'pessoa-SINTETICO',
    allocations: [{ categoryId: vendas, amountCents: receita }, { categoryId: cobrado, amountCents: tributo }],
    installments: parcelas.map((amountCents, index) => ({ dueDate: `2027-0${index + 1}-10`, amountCents })), idempotencyKey: `venda-SINTETICO-${randomUUID()}` });
  /** Caixa do principal, por baixa: [receita, tributo]. */
  const principal = async (settlementId?: string) => {
    const rows = (await fx.ledgerRepository.listEntries(undefined, scope, {})).filter((row) => row.basis === 'caixa' && row.sourceKind.includes('baixa_principal') && (!settlementId || row.settlementId === settlementId));
    return [vendas, cobrado].map((id) => rows.filter((row) => row.categoryId === id).reduce((sum, row) => sum + row.amountCents, 0));
  };
  /** Juros, multa e desconto, no caixa, fora das duas partes. */
  const extras = async () => (await fx.ledgerRepository.listEntries(undefined, scope, {})).filter((row) => row.basis === 'caixa' && row.categoryId !== vendas && row.categoryId !== cobrado).reduce((sum, row) => sum + row.amountCents, 0);
  const baixar = async (installmentId: string, principalCents: number, more: { fineCents?: number; interestCents?: number; discountCents?: number } = {}) => {
    const view = await fx.ledger.settle(undefined, API_ACTOR, scope, { installmentId, paidOn: '2026-12-20', bankAccountId: defaultBankAccountId(scope), method: 'pix', principalCents,
      fineCents: 0, interestCents: 0, discountCents: 0, ...more, source: 'manual', idempotencyKey: `baixa-SINTETICO-${randomUUID()}` });
    return view.settlement.id;
  };
  const estornar = (settlementId: string) => fx.ledger.reverseSettlement(undefined, API_ACTOR, scope, { settlementId, reason: 'Estorno SINTETICO', idempotencyKey: `estorno-SINTETICO-${randomUUID()}` });
  return { fx, scope, document, ids: installments.map((row) => row.id), vendas, cobrado, principal, extras, baixar, estornar };
}

describe('R27-B6 (D5): baixa, juros, desconto, estorno e renegociação', () => {
  it('V14: três parcelas de 1.000,00 com imposto dentro fecham receita e tributo no centavo', async () => {
    const t = await titulo(92_072, 7_928, [33_334, 33_333, 33_333]);
    const baixas = [await t.baixar(t.ids[0]!, 33_334), await t.baixar(t.ids[1]!, 33_333), await t.baixar(t.ids[2]!, 33_333)];
    expect(await Promise.all(baixas.map((id) => t.principal(id)))).toEqual([[30_691, 2_643], [30_691, 2_642], [30_690, 2_643]]);
    expect(await t.principal()).toEqual([92_072, 7_928]);
  });

  it('V15: com imposto por fora, juros, multa e desconto não mexem na divisão, e o estorno no meio não perde centavo', async () => {
    const t = await titulo(100_000, 8_610, [36_204, 36_203, 36_203]);
    await t.baixar(t.ids[0]!, 36_204, { fineCents: 724, interestCents: 121 });
    const segunda = await t.baixar(t.ids[1]!, 36_203, { discountCents: 500 });
    expect(await t.extras()).toBe(724 + 121 - 500);
    await t.estornar(segunda);
    expect(await t.extras()).toBe(724 + 121);
    await t.baixar(t.ids[2]!, 36_203);
    await t.baixar(t.ids[1]!, 36_203);
    expect(await t.principal()).toEqual([100_000, 8_610]);
  });

  it('V28 e V29: paga 400,00, renegocia o saldo em 2 × 300,00 e cada parte continua inteira', async () => {
    const t = await titulo(92_072, 7_928, [100_000]);
    expect(await t.principal(await t.baixar(t.ids[0]!, 40_000))).toEqual([36_829, 3_171]);
    const novo = await t.fx.ledger.renegotiate(undefined, SALE_ACTOR, t.scope, { installmentIds: [t.ids[0]!], adjustmentCents: 0, reason: 'Renegociação SINTETICO', idempotencyKey: `reneg-SINTETICO-${randomUUID()}`,
      installments: [{ dueDate: '2027-02-10', amountCents: 30_000 }, { dueDate: '2027-03-10', amountCents: 30_000 }] });
    expect(novo.allocations.map((row) => [row.categoryId, row.amountCents])).toEqual([[t.vendas, 55_243], [t.cobrado, 4_757]]);
    const pagas = [await t.baixar(novo.installments[0]!.id, 30_000), await t.baixar(novo.installments[1]!.id, 30_000)];
    const partes = await Promise.all(pagas.map((id) => t.principal(id)));
    expect(partes.map(([receita, tributo]) => receita! + tributo!)).toEqual([30_000, 30_000]);
    expect(partes).toEqual([[27_622, 2_378], [27_621, 2_379]]);
    expect(await t.principal()).toEqual([92_072, 7_928]);
  });
});
