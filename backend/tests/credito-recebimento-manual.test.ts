import { describe, expect, it } from 'vitest';

import { acquisitionCreditRules } from '../shared/src/acquisition-credits.js';
import { xmlItemCosts, xmlItemCredits } from '../api/src/purchases/xml-entry/xml-entry-lines.js';
import { InMemoryOpenManualReceiptStore } from '../api/src/purchases/payables/index.js';
import { receiptPreviewHash } from '../api/src/purchases/receipts/receipt-math.js';
import { P, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { AcquisitionCreditPolicy } from '../shared/src/acquisition-credits.js';
import type { XmlCostItem } from '../api/src/purchases/xml-entry/xml-entry-lines.js';
import type { ConfirmedReceipt, ReceiptInvoiceInput, ReceiptLineInput, ReceiptPayablePort } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * O recebimento feito à mão, com os dados da nota de papel, dá o MESMO custo da mesma nota importada por XML: a regra do regime, a data de corte
 * da CBS e o rateio são os mesmos. A conta a pagar e a devolução continuam pelo que o fornecedor cobrou. Dados SINTETICOS.
 */
const REAL: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' };
const PRESUMIDO: AcquisitionCreditPolicy = { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' };
const SIMPLES: AcquisitionCreditPolicy = { regime: 'simples_nacional', pisCofinsRegime: null };
const ZERO = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };
const JANEIRO: ReceiptInvoiceInput = { issuedOn: '2027-01-10', supplierRegime: 'normal' };
const MARCO: ReceiptInvoiceInput = { issuedOn: '2027-03-01', supplierRegime: 'normal' };

/** 10 UN a 100,00 = 1.000,00. */
const linha = (icmsCents: number | null, over: Partial<ReceiptLineInput> = {}, pisCofinsTaxed = true): ReceiptLineInput => ({
  orderLineId: null, productId: P.productA, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 10_000, discountCents: 0, ipiCents: 0, icmsStCents: 0,
  ...(icmsCents === null ? {} : { invoiceTax: { icmsCents, pisCofinsTaxed, ownUse: false } }), ...over,
});

function montar(policies: AcquisitionCreditPolicy[], today = '2027-03-10') {
  const contas: ConfirmedReceipt[] = [];
  const payable: ReceiptPayablePort<unknown> = { ensurePayable: async (_tx, _ctx, receipt) => { contas.push(receipt); return { payableDocumentId: null, created: false }; } };
  const f = receiptFixture({ today, now: () => new Date(`${today}T15:00:00.000Z`), payable });
  for (const id of [P.productA, P.productB]) f.backend.catalog.setNcm(PURCHASE_SCOPE, id, '73181500');
  const perfil = { policies, pedidos: [] as string[] };
  f.backend.acquisitionPolicies = async (_tx, scope, onDate) => {
    expect(scope).toMatchObject(PURCHASE_SCOPE);
    perfil.pedidos.push(onDate);
    return perfil.policies;
  };
  const who = f.ctx('comprador-1');
  const conferir = async (lines: ReceiptLineInput[], invoice?: ReceiptInvoiceInput, header = ZERO) => {
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    return f.receipts.setLines(who, receipt.id, lines, receipt.version, header, invoice);
  };
  const confirmar = async (id: string, chargedCents?: number) => {
    const preview = await f.receipts.preview(who, id);
    return f.receipts.confirm(who, id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds, ...(chargedCents ? { chargedCents } : {}) });
  };
  return { ...f, contas, perfil, who, conferir, confirmar };
}
const erro = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code: string; message: string });

describe('recebimento feito à mão: o crédito sai pela regra da nota importada', () => {
  it.each([
    ['Real, fornecedor do regime normal, ICMS 180,00: 820,00 menos PIS 13,53 e Cofins 62,32', REAL, 'normal', 18_000, true, 74_415, [18_000, 1_353, 6_232]],
    ['Real, fornecedor do Simples sem crédito de ICMS: 1.000,00 menos 16,50 e 76,00', REAL, 'simples', 0, true, 90_750, [0, 1_650, 7_600]],
    ['Real, fornecedor do Simples com crédito de ICMS de 33,30', REAL, 'simples', 3_330, true, 87_728, [3_330, 1_595, 7_347]],
    ['Real, fornecedor MEI: nada', REAL, 'mei', 0, true, 100_000, [0, 0, 0]],
    ['Real, item monofásico ou com alíquota zero: só o ICMS', REAL, 'normal', 18_000, false, 82_000, [18_000, 0, 0]],
    ['Presumido: só o ICMS', PRESUMIDO, 'normal', 18_000, true, 82_000, [18_000, 0, 0]],
    ['Simples: nada', SIMPLES, 'normal', 18_000, true, 100_000, [0, 0, 0]],
  ] as const)('%s', async (_nome, policy, supplierRegime, icms, taxed, custo, [icmsCents, pisCents, cofinsCents]) => {
    const f = montar([policy]);
    const receipt = await f.conferir([linha(icms, {}, taxed)], { issuedOn: '2027-01-10', supplierRegime });
    expect(receipt).toMatchObject({ goodsCents: 100_000, totalCostCents: custo });
    expect(receipt.lines[0]!.invoiceTax).toEqual({ issuedOn: '2027-01-10', supplierRegime, icmsCents: icms, pisCofinsTaxed: taxed, ownUse: false, credits: { icmsCents, pisCents, cofinsCents } });
    expect(f.perfil.pedidos).toContain('2027-01-10');
  });

  it('com frete, desconto, IPI e ICMS-ST em dois itens, o custo é o da mesma nota importada', async () => {
    const f = montar([REAL]);
    const header = { freightCents: 5_001, insuranceCents: 700, otherCents: 333, discountCents: 1_999 };
    const receipt = await f.conferir([
      linha(17_250, { discountCents: 1_234, ipiCents: 5_000, icmsStCents: 2_500 }), linha(5_999, { productId: P.productB, unitPriceCents: 3_333 }),
    ], JANEIRO, header);
    const item = (itemNumber: number, productCents: number, over: Partial<XmlCostItem>): XmlCostItem => ({
      itemNumber, productCents, discountCents: 0, freightCents: null, insuranceCents: null, otherCents: null, ipiCents: 0, icmsStCents: 0, pisCst: '01', cofinsCst: '01', ...over });
    const items = [item(1, 100_000, { discountCents: 1_234, ipiCents: 5_000, icmsStCents: 2_500, icmsCents: 17_250 }), item(2, 33_330, { icmsCents: 5_999 })];
    const rules = acquisitionCreditRules(REAL);
    const importada = xmlItemCosts(items, header, rules);
    expect(receipt.lines.map((line) => line.costCents)).toEqual([importada.get(1), importada.get(2)]);
    expect(receipt.lines.map((line) => line.invoiceTax!.credits)).toEqual([1, 2].map((number) => {
      const { totalCents: _total, ...credits } = xmlItemCredits(items, rules, header).get(number)!;
      return credits;
    }));
  });

  it('nota emitida até 28/02/2027 dá PIS e Cofins; de 01/03/2027 em diante, só o ICMS, mesmo recebida no mesmo dia', async () => {
    const f = montar([REAL]);
    expect((await f.conferir([linha(18_000)], { ...JANEIRO, issuedOn: '2027-02-28' })).totalCostCents).toBe(74_415);
    expect((await f.conferir([linha(18_000)], MARCO)).totalCostCents).toBe(82_000);
  });

  it('sem os dados da nota o custo fica como antes e a prévia diz o que falta; no Simples não há o que avisar', async () => {
    const f = montar([REAL]);
    const receipt = await f.conferir([linha(null)]);
    expect(receipt.totalCostCents).toBe(100_000);
    expect(receipt.lines[0]).not.toHaveProperty('invoiceTax');
    expect((await f.receipts.preview(f.who, receipt.id)).acquisitionCredit).toEqual({ status: 'nao_informado', asksPisCofinsBefore: '2027-03-01', message: expect.stringMatching(/Lucro Real.*data da nota.*ICMS/su) as string });
    const s = montar([SIMPLES]);
    expect(await s.receipts.preview(s.who, (await s.conferir([linha(null)])).id)).not.toHaveProperty('acquisitionCredit');
  });
});

describe('recebimento feito à mão: a conta e a devolução ficam no valor cobrado', () => {
  it('o estoque recebe 744,15 e a conta sai por 1.000,00, com a parte de cada linha guardada para a devolução', async () => {
    const f = montar([REAL], '2027-01-15');
    const receipt = await f.conferir([linha(18_000), linha(0, { productId: P.productB, unitPriceCents: 5_000 }, false)], JANEIRO);
    const result = await f.confirmar(receipt.id);
    expect(result.movements.map((movement) => movement.valueCents)).toEqual([74_415, 50_000]);
    expect(result.receipt.lines.map((line) => line.reform)).toEqual([100_000, 50_000].map((payableCents) => expect.objectContaining({ amountDueSource: 'digitado', issuedOn: '2027-01-10', payableCents, cbsCents: 0, creditStatus: 'sem_credito' }) as unknown));
    const { receiptBilledCents } = await import('../api/src/purchases/receipts/receipt-credits.js');
    expect(receiptBilledCents(f.contas[0]!)).toBe(150_000);
    // Não é o "valor cobrado informado" de quando a CBS é por fora.
    expect(result).not.toHaveProperty('chargedAmount');
  });

  it('com a CBS por fora e o valor cobrado informado, a conta é a informada e a soma das partes fecha com ela', async () => {
    const f = montar([REAL]);
    const receipt = await f.conferir([linha(18_000), linha(0, { productId: P.productB, unitPriceCents: 5_000 })], MARCO);
    const result = await f.confirmar(receipt.id, 163_501);
    expect(result.receipt.lines.map((line) => line.reform!.amountDueSource)).toEqual(['informado', 'informado']);
    expect(result.receipt.lines.reduce((sum, line) => sum + line.reform!.payableCents, 0)).toBe(163_501);
    expect(result.receipt.lines[0]!.reform!.payableCents).toBe(109_001);
  });

  it('com a CBS por fora e sem o valor cobrado, continua avisando que ele falta', async () => {
    const f = montar([REAL]);
    const result = await f.confirmar((await f.conferir([linha(18_000)], MARCO)).id);
    expect(result.chargedAmount).toEqual({ status: 'nao_informado' });
  });

  it('a conta a pagar de verdade e o aviso de recebimento sem nota usam 1.000,00, e não o custo do estoque', async () => {
    const f = await payableFixture();
    f.backend.acquisitionPolicies = async () => [REAL];
    const who = f.ctx('comprador-1');
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [linha(18_000)], receipt.version, ZERO, JANEIRO);
    const preview = await f.receipts.preview(who, receipt.id);
    const done = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(done.receipt.totalCostCents).toBe(74_415);
    expect((await f.documentsOf('compra', receipt.id)).map((doc) => doc.document.totalCents)).toEqual([100_000]);
    const note = { emitterCnpj: '11222333000181', issuedAt: done.receipt.confirmedAt, entered: false };
    const store = new InMemoryOpenManualReceiptStore({ receipts: () => [done.receipt], partyDocument: async () => note.emitterCnpj, note: async () => note, enteredNotes: async () => [] } as never);
    expect((await store.openFor(undefined, PURCHASE_SCOPE, 'nota')).map((open) => open.totalCostCents)).toEqual([100_000]);
  });

  it('mudar o que foi informado da nota muda o código da prévia, mesmo com o custo igual', async () => {
    const f = montar([SIMPLES]);
    const receipt = await f.conferir([linha(18_000)], JANEIRO);
    const outro = { ...receipt, lines: receipt.lines.map((line) => ({ ...line, invoiceTax: { ...line.invoiceTax!, supplierRegime: 'mei' as const } })) };
    expect(receiptPreviewHash(outro)).not.toBe(receiptPreviewHash(receipt));
  });

  it('sem crédito nenhum, nada novo é gravado', async () => {
    const f = montar([SIMPLES], '2027-01-15');
    const result = await f.confirmar((await f.conferir([linha(18_000)], JANEIRO)).id);
    expect(result.receipt.lines[0]).not.toHaveProperty('reform');
  });
});

describe('recebimento feito à mão: o produto e o destino da compra decidem o crédito', () => {
  const imposto = (icmsCents: number, ownUse = false) => ({ invoiceTax: { icmsCents, pisCofinsTaxed: true, ownUse } });

  it.each([
    ['perfume do Simples', '33030010', 'simples', 0, 100_000, 'concentrado'],
    ['cerveja do regime normal: só o ICMS', '22030000', 'normal', 18_000, 82_000, 'bebida'],
    ['bateria do Simples, que pode ser autopeça', '85071000', 'simples', 0, 100_000, 'produto_a_conferir'],
    ['bateria do regime normal, com PIS e Cofins comuns', '85071000', 'normal', 18_000, 74_415, null],
    ['produto do Simples sem NCM no cadastro', null, 'simples', 0, 100_000, 'sem_ncm'],
  ] as const)('%s', async (_nome, ncm, supplierRegime, icms, custo, reason) => {
    const f = montar([REAL]);
    f.backend.catalog.setNcm(PURCHASE_SCOPE, P.productA, ncm ?? '');
    const receipt = await f.conferir([linha(icms)], { issuedOn: '2027-01-10', supplierRegime });
    expect(receipt.totalCostCents).toBe(custo);
    const credit = (await f.receipts.preview(f.who, receipt.id)).acquisitionCredit!;
    expect(credit.items ?? []).toEqual(reason === null ? [] : [{ lineId: receipt.lines[0]!.id, reason, message: expect.stringContaining('contador') as string }]);
  });

  it('compra para uso da empresa fica pelo valor cheio, no Real e no Presumido, e o outro item segue com crédito', async () => {
    for (const [policy, revenda] of [[REAL, 74_415], [PRESUMIDO, 82_000]] as const) {
      const f = montar([policy]);
      const receipt = await f.conferir([linha(18_000, imposto(18_000, true)), linha(18_000, { productId: P.productB })], JANEIRO);
      expect(receipt.lines.map((line) => line.costCents)).toEqual([100_000, revenda]);
      expect(receipt.lines[0]!.invoiceTax).toMatchObject({ icmsCents: 18_000, ownUse: true, credits: { icmsCents: 0, pisCents: 0, cofinsCents: 0 } });
      expect((await f.receipts.preview(f.who, receipt.id)).acquisitionCredit!.items).toMatchObject([{ reason: 'uso_proprio' }]);
    }
  });

  it('sem dizer para que é a compra, o item é recusado', async () => {
    const falha = await erro(montar([REAL]).conferir([linha(null, { invoiceTax: { icmsCents: 18_000, pisCofinsTaxed: true } as never })], JANEIRO));
    expect(falha).toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID', message: expect.stringMatching(/Item 1.*revender ou produzir/u) as string });
  });

  it('NCM corrigido depois da conferência: a confirmação pede para salvar de novo', async () => {
    const f = montar([REAL], '2027-01-15');
    const receipt = await f.conferir([linha(0)], { issuedOn: '2027-01-10', supplierRegime: 'simples' });
    f.backend.catalog.setNcm(PURCHASE_SCOPE, P.productA, '33030010');
    expect(await erro(f.confirmar(receipt.id))).toMatchObject({ code: 'PURCHASE_RECEIPT_PREVIEW_STALE' });
  });

  it('a prévia diz até que dia a nota pede PIS e Cofins, e só no Lucro Real', async () => {
    for (const [policies, before] of [[[REAL], '2027-03-01'], [[PRESUMIDO], undefined]] as const) {
      const f = montar([...policies]);
      const receipt = await f.conferir([linha(null)]);
      const credit = (await f.receipts.preview(f.who, receipt.id)).acquisitionCredit!;
      expect([credit.status, credit.asksPisCofinsBefore]).toEqual(['nao_informado', before]);
    }
  });
});

describe('recebimento feito à mão: o que é recusado', () => {
  it.each([
    ['ICMS igual ao valor do item', [linha(100_000)], JANEIRO, /ICMS.*menor que o valor/u],
    ['nota com data de amanhã', [linha(18_000)], { ...JANEIRO, issuedOn: '2027-03-11' }, /data da nota.*futuro/iu],
    ['data impossível', [linha(18_000)], { ...JANEIRO, issuedOn: '2027-02-30' }, /data da nota/iu],
    ['tipo de fornecedor desconhecido', [linha(18_000)], { ...JANEIRO, supplierRegime: 'outro' as 'normal' }, /tipo do fornecedor/iu],
    ['imposto do item sem os dados da nota', [linha(18_000)], undefined, /data da nota e o tipo do fornecedor/u],
    ['um item com e outro sem o imposto', [linha(18_000), linha(null, { productId: P.productB })], JANEIRO, /Item 2.*ICMS/u],
  ] as const)('%s', async (_nome, lines, invoice, mensagem) => {
    const f = montar([REAL]);
    const falha = await erro(f.conferir([...lines], invoice));
    expect(falha).toMatchObject({ code: 'PURCHASE_RECEIPT_INVALID' });
    expect(falha!.message).toMatch(mensagem);
  });

  it('estabelecimentos com regimes diferentes: nada é abatido e a prévia explica', async () => {
    const f = montar([REAL, PRESUMIDO]);
    const receipt = await f.conferir([linha(18_000)], JANEIRO);
    expect(receipt.totalCostCents).toBe(100_000);
    expect((await f.receipts.preview(f.who, receipt.id)).acquisitionCredit).toMatchObject({ status: 'sem_credito', message: expect.stringContaining('regimes diferentes') as string });
  });

  it('regime trocado depois da conferência: a confirmação pede para salvar de novo', async () => {
    const f = montar([REAL], '2027-01-15');
    const receipt = await f.conferir([linha(18_000)], JANEIRO);
    f.perfil.policies = [SIMPLES];
    expect(await erro(f.confirmar(receipt.id))).toMatchObject({ code: 'PURCHASE_RECEIPT_PREVIEW_STALE' });
    expect(f.contas).toHaveLength(0);
  });
});
