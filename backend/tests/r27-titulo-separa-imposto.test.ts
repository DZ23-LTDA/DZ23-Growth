import { describe, expect, it } from 'vitest';

import { inMemoryLedgerReceivables } from '../api/src/finance/ledger-receivables.adapter.js';

import type { SaleTaxSplit } from '../shared/src/price-tax.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * R27-B6 (P4): o título cobra o total da nota, e o rateio separa a receita do imposto que a empresa só recebe para repassar.
 * Sem conta gravada, o rateio é o de sempre. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-SINTETICO-p4', companyId: 'empresa-SINTETICO-p4' };
const tx = { scope };
const VENDA = '11111111-1111-4111-8111-111111111111';
const CLIENTE = '22222222-2222-4222-8222-222222222222';
const [MESA, SERVICO] = ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'];

type Linha = { itemId: string; net: number; cbs?: number; ibs?: number; outros?: number };

async function lancar(options: { linhas: Linha[]; split?: boolean; categoria?: boolean; splitTotal?: number }) {
  const env = inMemoryLedgerReceivables({ now: () => new Date('2027-01-04T15:00:00.000Z') });
  await env.setup.provisionDefaults(scope);
  env.parties.add(scope, { id: CLIENTE, kind: 'pj', documentKind: 'cnpj' });
  env.store.setItemTypes(scope, { [MESA]: 'produto', [SERVICO]: 'servico' });
  const categoria = (await env.setup.saveCategory(null, scope, { name: 'Vendas de balcão SINTETICO', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono')).id;
  const lines = options.linhas.map((linha, lineIndex) => {
    const [cbsCents, ibsCents, otherOnTopCents] = [linha.cbs ?? 0, linha.ibs ?? 0, linha.outros ?? 0];
    return { itemId: `linha-${lineIndex + 1}`, lineIndex, netCents: linha.net, cbsCents, ibsCents, otherOnTopCents, payableCents: linha.net + cbsCents + ibsCents + otherOnTopCents };
  });
  const soma = (key: 'netCents' | 'cbsCents' | 'ibsCents' | 'otherOnTopCents' | 'payableCents') => lines.reduce((total, line) => total + line[key], 0);
  const totalCents = soma('payableCents');
  const split: SaleTaxSplit = { compositionId: 'composicao-1', compositionHash: 'a'.repeat(64), mode: 'sem', payableCents: options.splitTotal ?? totalCents, netCents: soma('netCents'),
    cbsCents: soma('cbsCents'), ibsCents: soma('ibsCents'), otherOnTopCents: soma('otherOnTopCents'), lines };
  if (options.split !== false) env.store.setPriceSplit(scope, VENDA, split);
  const metade = Math.floor(totalCents / 2);
  const sale: SalesDocument = {
    id: VENDA, kind: 'venda', number: 7, status: 'confirmada', partyId: CLIENTE, issueDate: '2027-01-04', ...(options.categoria ? { financeCategoryId: categoria } : {}),
    items: options.linhas.map((linha, index) => ({ id: `linha-${index + 1}`, itemId: linha.itemId, description: 'Item SINTETICO', quantity: '1', unitPriceCents: linha.net, lineTotalCents: linha.net, allocatedDiscountCents: 0 })),
    discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0,
    totals: { itemsCents: soma('netCents'), discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: totalCents - soma('netCents'), totalCents },
    installments: [{ number: 1, dueDate: '2027-02-04', amountCents: metade, method: 'pix' }, { number: 2, dueDate: '2027-03-04', amountCents: totalCents - metade, method: 'boleto' }],
    origin: 'manual', ownerId: 'dono', isDemo: false, createdAt: '2027-01-04T12:00:00.000Z', updatedAt: '2027-01-04T12:00:00.000Z', version: 'v1',
  };
  await env.adapter.createForSale(tx, { sale, party: { id: CLIENTE, name: 'Cliente SINTETICO' }, effectKey: `sale:${VENDA}:receivables` });
  const id = await env.ledger.findByIdempotencyKey(null, scope, 'document', `venda:${VENDA}`);
  const doc = (await env.ledger.findDocument(null, scope, id!))!;
  const categorias = await env.setup.listCategories(null, scope);
  const rateio = Object.fromEntries(doc.allocations.map((row) => {
    const category = categorias.find((entry) => entry.id === row.categoryId)!;
    return [category.systemKey ?? category.name, row.amountCents];
  }));
  return { totalCents: doc.document.totalCents, rateio, categorias };
}

describe('R27-B6: o título separa a receita do imposto cobrado', () => {
  it('V01, preço sem imposto: receita 1.000,00 e imposto 86,10, na categoria escolhida na venda', async () => {
    expect(await lancar({ categoria: true, linhas: [{ itemId: MESA, net: 100_000, cbs: 8_528, ibs: 82 }] }))
      .toMatchObject({ totalCents: 108_610, rateio: { 'Vendas de balcão SINTETICO': 100_000, cbs_ibs_cobrados: 8_610 } });
  });

  it('V02, preço com imposto dentro: o cliente paga 1.000,00 e a receita é 920,72', async () => {
    expect(await lancar({ linhas: [{ itemId: MESA, net: 92_072, cbs: 7_852, ibs: 76 }] }))
      .toMatchObject({ totalCents: 100_000, rateio: { vendas_produtos: 92_072, cbs_ibs_cobrados: 7_928 } });
  });

  it('V17, produto e serviço: cada receita com o valor das suas linhas, sem proporção', async () => {
    const { rateio } = await lancar({ linhas: [{ itemId: MESA, net: 92_072, cbs: 7_852, ibs: 76 }, { itemId: SERVICO, net: 50_001, cbs: 4_264, ibs: 41 }] });
    expect(rateio).toEqual({ vendas_produtos: 92_072, servicos: 50_001, cbs_ibs_cobrados: 12_233 });
  });

  it('IPI e ICMS-ST de 2026 entram no título e ficam fora da receita', async () => {
    const { totalCents, rateio, categorias } = await lancar({ linhas: [{ itemId: MESA, net: 100_000, outros: 5_000 }] });
    expect([totalCents, rateio]).toEqual([105_000, { vendas_produtos: 100_000, ipi_st_cobrados: 5_000 }]);
    expect(categorias.find((entry) => entry.systemKey === 'ipi_st_cobrados')).toMatchObject({ kind: 'receita', dreGroup: 'tributos_cobrados' });
    // A categoria para lançar a guia já existe quando a primeira cobrança é feita.
    expect(categorias.find((entry) => entry.systemKey === 'ipi_st_recolhidos')).toMatchObject({ kind: 'despesa', dreGroup: 'tributos_cobrados' });
  });

  it('sem conta gravada: o rateio de sempre e nenhuma categoria nova', async () => {
    const { rateio, categorias } = await lancar({ split: false, linhas: [{ itemId: MESA, net: 100_000 }] });
    expect(rateio).toEqual({ vendas_produtos: 100_000 });
    expect(categorias.some((entry) => entry.dreGroup === 'tributos_cobrados')).toBe(false);
  });

  it('conta gravada diferente do total da venda, ou imposto sem conta: nada é lançado', async () => {
    const recusa = { code: 'RECEIVABLES_PRICE_MISMATCH', statusCode: 409 };
    await expect(lancar({ splitTotal: 1, linhas: [{ itemId: MESA, net: 100_000 }] })).rejects.toMatchObject(recusa);
    await expect(lancar({ split: false, linhas: [{ itemId: MESA, net: 100_000, cbs: 8_528, ibs: 82 }] })).rejects.toMatchObject(recusa);
  });
});
