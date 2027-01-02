import { beforeEach, describe, expect, it } from 'vitest';

import { createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import { catalogEntries, catalogRepository, catalogStartingOn, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFE_RULE, NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { createFaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';
import { TRAVA_FECHADA } from './helpers/r27-trava.js';

import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import type { FaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

/*
 * R27-B6 (C5): faturar a ordem de serviço na virada de 2027. A pessoa vê na prévia o preço, o que soma por fora e o total, e o cliente
 * paga o mesmo valor da nota. Cenários V24 e V25 do plano da R27: serviço 200,00 + peça 300,00. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-b6os', companyId: 'company-SINTETICO-b6os' };
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }) };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };
const SALES_TX = Object.freeze({ id: 0 });
const em = (dia: string) => new Date(`${dia}T15:00:00.000Z`);

let h: SalesFiscalHarness;
let env: FaturamentoMemoria;
let composicoes: InMemoryPriceCompositions;
let seq = 0;
const chave = (label: string) => `chave-b6os-${label}-${String(++seq).padStart(6, '0')}`;

/** O faturamento no dia informado, com a conta do preço ligada como no app. */
function faturamento(hoje: string, gates: ReleaseGates = ABERTA, catalogo = catalogEntries()) {
  const clock = { now: () => em(hoje) };
  const rules = catalogRepository(catalogo);
  recordScenarioRules(rules, [{ id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' }], SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
  const sales = new SalesService<unknown>({
    store: env.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: env.pricing }, receivables: env.receivables as never, commissions: env.commissions as never,
    inventory: env.inventory as never, today: () => hoje,
    price: createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates }),
  });
  return createServiceOrderBillingService<unknown>({ module: env.module, sales: salesServiceBillingPort<unknown, unknown>(sales, { salesTx: () => SALES_TX }), clock,
    operationRules: { list: async () => regras } });
}

let regras: Array<{ id: string; name: string; documentType: string; purpose: string }> = [];

async function ordemConcluida() {
  const ctx = env.ctx();
  const { order } = await env.module.orders.open(ctx, {
    customerPartyId: h.cliente.id, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
    items: [{ kind: 'servico', productId: h.suporte.id, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 20_000 },
      { kind: 'peca', productId: h.mesa.id, description: 'Peça SINTETICO', qtyMilli: 2000, unitPriceCents: 15_000, locationId: env.location }],
  }, chave('abrir'));
  env.linkOrder(order);
  await env.module.orders.transition(ctx, order.id, 'em_execucao');
  await env.module.orders.transition(ctx, order.id, 'aguardando_aceite');
  return (await env.module.orders.transition(ctx, order.id, 'concluida')).order;
}

const semImposto = () => h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, 'dono-1'));
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }) => error);
const nada = async () => { expect((await h.salesRepository.list(SCOPE, { kind: 'venda' })).total).toBe(0); };

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  regras = [];
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
  env = await createFaturamentoMemoria(SCOPE, h);
  env.addCustomer(h.cliente.id);
  env.addProduct({ productId: h.mesa.id, name: h.mesa.name });
  env.backend.repository.addProduct(SCOPE, h.suporte.id);
  env.repository.services.set(h.suporte.id, { name: h.suporte.name, salePriceCents: 20_000 });
  await env.seedStock({ productId: h.mesa.id, locationId: env.location, qtyMilli: 10_000, valueCents: 100_000 });
  await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
});

describe('faturar a ordem de serviço cobra o valor da nota', () => {
  it('V24: orçada em 2026 com imposto dentro e faturada em 2027, o cliente paga os mesmos 500,00', async () => {
    const order = await ordemConcluida();
    const billing = faturamento('2027-03-05');
    const previa = await billing.preview(env.ctx(), order.id);
    expect(previa).toMatchObject({ totalCents: 50_000, serviceOrderTotalCents: 50_000 });
    expect(previa).not.toHaveProperty('taxesOnTopCents');
    const { sale } = await billing.bill(env.ctx(), order.id, { previewHash: previa.previewHash, idempotencyKey: chave('faturar') });
    expect(sale.totalCents).toBe(50_000);
    const conta = composicoes.rows.get(`ordem_servico:${order.id}`)!;
    expect(conta).toMatchObject({ mode: 'inclui', payableCents: 50_000 });
    expect(conta.lines.map((line) => [line.netCents, line.cbsCents, line.ibsCents, line.payableCents])).toEqual([[27_622, 2_356, 22, 30_000], [18_185, 1_797, 18, 20_000]]);
  });

  it('V25: sem imposto no preço, a prévia mostra 500,00 + 45,78 = 545,78, e parcelas, venda e título saem com 545,78', async () => {
    const order = await ordemConcluida();
    await semImposto();
    const billing = faturamento('2027-03-05');
    const termos = { installments: 2 };
    const previa = await billing.preview(env.ctx(), order.id, termos);
    expect(previa).toMatchObject({ agreedCents: 50_000, taxesOnTopCents: 4_578, totalCents: 54_578, serviceOrderTotalCents: 50_000, fiscalBlock: null });
    expect(previa.installments.map((item) => item.amountCents)).toEqual([27_289, 27_289]);
    const { sale } = await billing.bill(env.ctx(), order.id, { previewHash: previa.previewHash, idempotencyKey: chave('faturar'), paymentTerms: termos });
    const gravada = (await h.salesRepository.get(SCOPE, sale.id))!;
    expect(gravada.totals).toMatchObject({ totalCents: 54_578 });
    expect(gravada.installments.map((item) => item.amountCents)).toEqual([27_289, 27_289]);
    expect((await env.receivables.statusForSale(SCOPE, sale.id)).reduce((sum, item) => sum + item.amountCents, 0)).toBe(54_578);
    expect(composicoes.rows.get(`ordem_servico:${order.id}`)!.lines.map((line) => line.payableCents)).toEqual([32_582, 21_996]);
  });

  it('R-R27-B6-04: serviço de R$ 32,00 sem conta exata: a prévia mostra R$ 31,99, e a venda e o título cobram isso', async () => {
    const ctx = env.ctx();
    const { order } = await env.module.orders.open(ctx, { customerPartyId: h.cliente.id, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO',
      items: [{ kind: 'servico', productId: h.suporte.id, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 3_200 }] }, chave('abrir'));
    env.linkOrder(order);
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await env.module.orders.transition(ctx, order.id, to);
    const billing = faturamento('2027-03-05');
    const previa = await billing.preview(ctx, order.id);
    expect(previa).toMatchObject({ agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199, fiscalBlock: null });
    const { sale } = await billing.bill(ctx, order.id, { previewHash: previa.previewHash, idempotencyKey: chave('faturar') });
    expect(sale.totalCents).toBe(3_199);
    expect((await env.receivables.statusForSale(SCOPE, sale.id)).map((item) => item.amountCents)).toEqual([3_199]);
  });

  it('P9: cliente órgão público recusa já na prévia de 2027 e não grava venda; em 2026 fatura como sempre', async () => {
    const order = await ordemConcluida();
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'municipio' }, 'dono-1');
    const billing = faturamento('2027-03-05');
    expect(await erro(billing.preview(env.ctx(), order.id))).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED', message: expect.stringMatching(/órgão público.*O que fazer.*contador/su) });
    const antiga = await faturamento('2026-12-31').preview(env.ctx(), order.id);
    expect(await erro(billing.bill(env.ctx(), order.id, { previewHash: antiga.previewHash, idempotencyKey: chave('faturar') }))).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED' });
    await nada();
    const { sale } = await faturamento('2026-12-31').bill(env.ctx(), order.id, { previewHash: antiga.previewHash, idempotencyKey: chave('faturar') });
    expect(sale.totalCents).toBe(50_000);
  });
  it('peça devolvida ao estoque sai da conta: o imposto é só do que é cobrado', async () => {
    const order = await ordemConcluida();
    await semImposto();
    await env.execution.parts.returnPart(env.ctx(), order.id, { itemId: order.items.find((item) => item.kind === 'peca')!.id, qtyMilli: 2000, reason: 'Sobrou SINTETICO', idempotencyKey: chave('devolver') }, true);
    expect(await faturamento('2027-03-05').preview(env.ctx(), order.id)).toMatchObject({ agreedCents: 20_000, taxesOnTopCents: 1_996, totalCents: 21_996 });
  });

  it('31/12/2026: a prévia, o código de conferência e a venda são os de sempre, com qualquer configuração de preço', async () => {
    const order = await ordemConcluida();
    const antes = await env.billing.preview(env.ctx(), order.id, { firstDueDate: '2027-04-01' });
    await semImposto();
    const depois = await faturamento('2026-12-31').preview(env.ctx(), order.id, { firstDueDate: '2027-04-01' });
    expect(depois).toEqual(antes);
    const { sale } = await faturamento('2026-12-31').bill(env.ctx(), order.id, { previewHash: antes.previewHash, idempotencyKey: chave('faturar'), paymentTerms: { firstDueDate: '2027-04-01' } });
    expect(sale.totalCents).toBe(50_000);
    expect(composicoes.recorded).toBe(0);
  });

  it('o imposto mudou depois da prévia: recusa e pede para conferir de novo', async () => {
    const order = await ordemConcluida();
    const velha = await faturamento('2027-03-05').preview(env.ctx(), order.id);
    await semImposto();
    expect(await erro(faturamento('2027-03-05').bill(env.ctx(), order.id, { previewHash: velha.previewHash, idempotencyKey: chave('faturar') }))).toMatchObject({ code: 'SERVICE_ORDER_PREVIEW_STALE' });
    await nada();
  });

  it('nota que não vai sair: a prévia avisa, e faturar pede a ciência da pessoa', async () => {
    const order = await ordemConcluida();
    const billing = faturamento('2027-03-05', TRAVA_FECHADA);
    const previa = await billing.preview(env.ctx(), order.id);
    expect(previa.fiscalBlock!.reasons.map((item) => item.model)).toEqual(['nfe', 'nfse']);
    const corpo = { previewHash: previa.previewHash, idempotencyKey: chave('faturar') };
    const recusa = await erro(billing.bill(env.ctx(), order.id, corpo));
    expect(recusa).toMatchObject({ statusCode: 409, code: 'SALES_FISCAL_NOT_READY', details: { readinessHash: previa.fiscalBlock!.readinessHash } });
    await nada();
    const { sale } = await billing.bill(env.ctx(), order.id, { ...corpo, acknowledgeFiscalBlock: { readinessHash: previa.fiscalBlock!.readinessHash } });
    expect(sale.totalCents).toBe(50_000);
  });

  it('preço sem imposto que não dá para calcular: a prévia diz o que falta e nada é faturado', async () => {
    const order = await ordemConcluida();
    await semImposto();
    h.context.state.operations.delete(NFSE_RULE);
    const billing = faturamento('2027-03-05');
    expect(await erro(billing.preview(env.ctx(), order.id))).toMatchObject({ statusCode: 422, code: 'SALES_TAX_UNKNOWN' });
    expect(await erro(billing.bill(env.ctx(), order.id, { previewHash: 'a'.repeat(64), idempotencyKey: chave('faturar') }))).toMatchObject({ statusCode: 422, code: 'SALES_TAX_UNKNOWN' });
    await nada();
  });

  it('regras de imposto ainda da versão anterior: a prévia diz o que falta e nada é faturado com CBS e IBS antes do início', async () => {
    const order = await ordemConcluida();
    await semImposto();
    const billing = faturamento('2027-01-15', ABERTA, catalogStartingOn('2027-01-01'));
    expect(await erro(billing.preview(env.ctx(), order.id))).toMatchObject({ statusCode: 422, code: 'FISCAL_RULES_OUTDATED' });
    expect(await erro(billing.bill(env.ctx(), order.id, { previewHash: 'a'.repeat(64), idempotencyKey: chave('faturar') }))).toMatchObject({ statusCode: 422, code: 'FISCAL_RULES_OUTDATED' });
    await nada();
  });

  it('falta escolher a natureza da peça: a prévia abre, diz que o total depende dela e mostra o total depois da escolha', async () => {
    const order = await ordemConcluida();
    await semImposto();
    const outra = '0c5a0000-0000-4000-8000-00000000b0f1';
    h.context.state.operations.set(outra, operationFor({ id: outra, name: 'Venda de produção própria SINTETICO', ibsCbs: REFORMA }));
    regras = [NFE_RULE, outra].map((id) => ({ id, name: h.context.state.operations.get(id)!.name, documentType: 'nfe', purpose: 'normal' }));
    const billing = faturamento('2027-03-05');
    expect(await billing.preview(env.ctx(), order.id)).toMatchObject({ totalPending: true, productFiscalOperation: { required: true, chosen: null } });
    const escolhida = await billing.preview(env.ctx(), order.id, undefined, { fiscalOperationRuleId: NFE_RULE });
    expect(escolhida).toMatchObject({ totalCents: 54_578 });
    expect(escolhida).not.toHaveProperty('totalPending');
  });
});
