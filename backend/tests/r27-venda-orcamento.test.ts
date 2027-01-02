import { beforeEach, describe, expect, it } from 'vitest';

import { createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { POS_SYSTEM_ACTOR } from '../api/src/pos/pos-sales.bridge.js';
import { NFCE_RULE, NFE_RULE, NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';
import { TRAVA_FECHADA } from './helpers/r27-trava.js';

import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SalesDocumentCommand } from '../api/src/sales/sales.service.js';
import type { SalesDocumentKind } from '../shared/src/sales.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27-B6 (C2): orçamento, pedido e venda com imposto por fora. O total, as parcelas, o título e o crédito são o que o cliente paga na nota.
 * Cenários V01, V02, V05, V06, V14, V15, V17, V18 e V22 do plano da R27. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-b6v', companyId: 'company-SINTETICO-b6v' };
const EM_2027 = '2027-03-04';
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }) };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let titulos: RecordingReceivablesPort;
let seq = 0;

type Extra = Partial<SalesDocumentCommand> & { expectedTotalCents?: number; acknowledgeFiscalBlock?: { readinessHash: string } };

function vendas(options: { gates?: ReleaseGates; semPorta?: boolean; hoje?: string } = {}) {
  const hoje = options.hoje ?? EM_2027;
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
  const rules = catalogRepository();
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
  return new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: titulos as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje,
    ...(options.semPorta ? {} : { price: createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock,
      gates: options.gates ?? ABERTA }) }),
  });
}

const modo = (priceTaxMode: 'inclui' | 'sem') => h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode }, 'dono'));
const mil = () => [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }];
const pedido = (kind: SalesDocumentKind, extra: Extra = {}) => ({ kind, idempotencyKey: `chave-${(seq += 1)}`, partyId: h.cliente.id, issueDate: EM_2027, items: mil(),
  fiscalOperationRuleId: undefined as unknown as string, ...extra });
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }) => error);
const parcelas = (...valores: number[]) => valores.map((amountCents, index) => ({ number: index + 1, dueDate: `2027-0${index + 4}-04`, amountCents, method: 'pix' as const }));
const contexto = () => h.salesContext();
const ipi = () => h.context.state.operations.set(NFE_RULE, operationFor({ ibsCbs: REFORMA, ipi: { cst: '50', useTipi: true } }));

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  titulos = new RecordingReceivablesPort(SCOPE);
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
});

describe('2027: o total do documento é o que o cliente paga', () => {
  it('V01: preço sem imposto soma CBS e IBS; título, parcelas e composição com o mesmo total', async () => {
    await modo('sem');
    const venda = await vendas().create(contexto(), pedido('venda', { expectedTotalCents: 108_610 }));
    expect(venda.totals).toEqual({ itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: 8_610, totalCents: 108_610 });
    expect(venda.priceTaxMode).toBe('sem');
    expect(venda.installments.map((row) => row.amountCents)).toEqual([108_610]);
    expect((await titulos.statusForSale(SCOPE, venda.id)).map((row) => row.amountCents)).toEqual([108_610]);
    expect(composicoes.rows.get(`venda:${venda.id}`)).toMatchObject({ payableCents: 108_610, netCents: 100_000, lines: [{ itemId: venda.items[0]!.id }] });
  });

  it('V02 e V14: preço com imposto dentro não muda o total nem as parcelas, e a composição fica gravada', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { defaultInstallments: 3 }, 'dono'));
    const venda = await vendas().create(contexto(), pedido('venda'));
    expect(venda.totals).toEqual({ itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 100_000 });
    expect(venda).not.toHaveProperty('priceTaxMode');
    expect(venda.installments.map((row) => row.amountCents)).toEqual([33_334, 33_333, 33_333]);
    expect(composicoes.rows.get(`venda:${venda.id}`)).toMatchObject({ payableCents: 100_000, netCents: 92_072 });
  });

  it('V15: as parcelas padrão dividem o total com imposto', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { defaultInstallments: 3, priceTaxMode: 'sem' }, 'dono'));
    const venda = await vendas().create(contexto(), pedido('venda', { expectedTotalCents: 108_610 }));
    expect(venda.installments.map((row) => row.amountCents)).toEqual([36_204, 36_203, 36_203]);
  });

  it.each([['V05', 'inclui', 88_500], ['V06', 'sem', 96_119]] as const)('%s: desconto da linha, desconto da venda e frete, preço "%s"', async (_caso, mode, total) => {
    await modo(mode);
    const venda = await vendas().create(contexto(), pedido('venda', { items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 50_000, discountCents: 5_000 }],
      discount: { type: 'percentual', value: 1_000 }, freightCents: 3_000, expectedTotalCents: total }));
    expect(venda.totals.totalCents).toBe(total);
    expect(composicoes.rows.get(`venda:${venda.id}`)!.payableCents).toBe(total);
  });

  it.each([['V17', 'inclui', 150_000], ['V18', 'sem', 163_598]] as const)('%s: produto e serviço na mesma venda, preço "%s"', async (_caso, mode, total) => {
    await modo(mode);
    const venda = await vendas().create(contexto(), pedido('venda', { items: [...mil(), { itemId: h.suporte.id, quantity: '1', unitPriceCents: 50_000 }], expectedTotalCents: total }));
    expect(venda.totals.totalCents).toBe(total);
    expect(composicoes.rows.get(`venda:${venda.id}`)).toMatchObject({ payableCents: total, lines: [{ itemId: venda.items[0]!.id }, { itemId: venda.items[1]!.id }] });
  });
});

/** R-R27-B6-04: serviço com ISS de 5 % e imposto dentro do preço: nenhuma conta de nota dá R$ 32,00; a mais próxima sem passar é R$ 31,99. */
describe('preço com imposto dentro sem conta exata', () => {
  const servico = (unitPriceCents = 3_200) => ({ items: [{ itemId: h.suporte.id, quantity: '1', unitPriceCents }] });

  it('orçamento, pedido e venda dele: o mesmo R$ 31,99 em todos, com as parcelas somando isso', async () => {
    const service = vendas();
    const orcamento = await service.create(contexto(), pedido('orcamento', { ...servico(), expectedTotalCents: 3_199 }));
    expect(orcamento.totals).toEqual({ itemsCents: 3_200, discountCents: 0, freightCents: 0, otherCostsCents: 0, taxesOnTopCents: -1, totalCents: 3_199 });
    const encomenda = await service.convert(contexto(), orcamento.id, { to: 'pedido', idempotencyKey: `chave-${(seq += 1)}` });
    expect(encomenda.totals).toEqual(orcamento.totals);
    const venda = await service.invoiceOrder(contexto(), encomenda.id, { idempotencyKey: `chave-${(seq += 1)}`, issueDate: EM_2027 });
    expect(venda.totals).toEqual(orcamento.totals);
    expect(venda.installments.map((row) => row.amountCents)).toEqual([3_199]);
    expect(composicoes.rows.get(`venda:${venda.id}`)).toMatchObject({ payableCents: 3_199 });
  });

  it('venda direta: avisa antes, com os dois valores e em português simples; confirmada, cobra R$ 31,99', async () => {
    const service = vendas();
    const corpo = pedido('venda', servico());
    const recusa = await erro(service.create(contexto(), corpo));
    expect(recusa).toMatchObject({ code: 'SALES_TOTAL_CHANGED', statusCode: 409, details: { agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 } });
    expect(recusa.message).toMatch(/R\$\s32,00.*R\$\s31,99/u);
    expect(recusa.message).not.toMatch(/por fora/u);
    expect((await h.salesRepository.list(SCOPE, { kind: 'venda' })).total).toBe(0);
    const venda = await service.create(contexto(), { ...corpo, expectedTotalCents: 3_199, installments: parcelas(1_600, 1_600) });
    expect(venda.totals.totalCents).toBe(3_199);
    expect(venda.installments.map((row) => row.amountCents)).toEqual([1_600, 1_599]);
    expect((await service.create(contexto(), { ...corpo, expectedTotalCents: 3_199, installments: parcelas(1_600, 1_600) })).id).toBe(venda.id);
  });

  it('orçamento e pedido também avisam ao salvar e ao mudar o preço; mudar outra coisa não pergunta de novo', async () => {
    const service = vendas();
    for (const kind of ['orcamento', 'pedido'] as const) {
      const corpo = pedido(kind, servico());
      const recusa = await erro(service.create(contexto(), corpo));
      expect(recusa).toMatchObject({ code: 'SALES_TOTAL_CHANGED', statusCode: 409, details: { agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 } });
      expect((await h.salesRepository.list(SCOPE, { kind })).total).toBe(0);
      const salvo = await service.create(contexto(), { ...corpo, expectedTotalCents: 3_199 });
      expect(salvo.totals.totalCents).toBe(3_199);
      const anotado = await service.update(contexto(), salvo.id, { version: salvo.version, ...servico(), notes: 'Entregar SINTETICO' });
      expect(anotado.totals.totalCents).toBe(3_199);
      const mudanca = { version: anotado.version, ...servico(3_400) };
      expect(await erro(service.update(contexto(), salvo.id, mudanca))).toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { agreedCents: 3_400, totalCents: 3_399 } });
      expect((await service.get(SCOPE, salvo.id))?.totals.totalCents).toBe(3_199);
      expect((await service.update(contexto(), salvo.id, { ...mudanca, expectedTotalCents: 3_399 })).totals.totalCents).toBe(3_399);
    }
  });

  it('orçamento do funil abre com o ajuste à vista; o do caixa vale o preço da prateleira, e virar venda em Vendas avisa', async () => {
    const service = vendas();
    expect((await service.create(contexto(), { ...pedido('orcamento', servico()), origin: 'funil' })).totals.totalCents).toBe(3_199);
    const caixa = await service.create(contexto(), { ...pedido('orcamento', servico()), origin: 'pdv' });
    expect(caixa.totals.totalCents).toBe(3_200);
    const editado = await service.update(contexto(), caixa.id, { version: caixa.version, ...servico(3_400) });
    expect(editado.totals.totalCents).toBe(3_400);
    const chaveDaVenda = `chave-${(seq += 1)}`;
    expect(await erro(service.convert(contexto(), caixa.id, { to: 'venda', idempotencyKey: chaveDaVenda }))).toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { previousTotalCents: 3_400, totalCents: 3_399 } });
    // A venda é de Vendas, e não do caixa: tem baixa de estoque, nota e relatório próprios.
    expect(await service.convert(contexto(), caixa.id, { to: 'venda', idempotencyKey: chaveDaVenda, expectedTotalCents: 3_399 })).toMatchObject({ origin: 'manual', sourceDocumentId: caixa.id, totals: { totalCents: 3_399 } });
  });

  it('preço que tem conta exata, e qualquer preço em 2026, seguem sem pergunta', async () => {
    expect((await vendas().create(contexto(), pedido('venda', servico(3_199)))).totals.totalCents).toBe(3_199);
    expect((await vendas({ hoje: '2026-12-31' }).create(contexto(), pedido('venda', { ...servico(), issueDate: '2026-12-31' }))).totals.totalCents).toBe(3_200);
  });
});

describe('quem confirma vê o total antes', () => {
  it('imposto por fora sem o total conferido: recusa com preço, imposto e total, e nada é gravado', async () => {
    await modo('sem');
    const service = vendas();
    for (const expectedTotalCents of [undefined, 100_000]) {
      const recusa = await erro(service.create(contexto(), pedido('venda', expectedTotalCents === undefined ? {} : { expectedTotalCents })));
      expect(recusa).toMatchObject({ code: 'SALES_TOTAL_CHANGED', statusCode: 409, details: { agreedCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610 } });
      expect(recusa.message).toMatch(/R\$\s1\.000,00.*R\$\s86,10.*R\$\s1\.086,10/u);
    }
    expect((await h.salesRepository.list(SCOPE, {})).total).toBe(0);
    expect(composicoes.recorded).toBe(0);
  });

  it('parcelas que somam o preço combinado recebem o imposto na proporção; o reenvio devolve a mesma venda', async () => {
    await modo('sem');
    const service = vendas();
    const corpo = pedido('venda', { expectedTotalCents: 108_610, installments: parcelas(25_000, 75_000) });
    const venda = await service.create(contexto(), corpo);
    expect(venda.installments.map((row) => row.amountCents)).toEqual([27_153, 81_457]);
    expect((await service.create(contexto(), corpo)).id).toBe(venda.id);
    expect(await erro(service.create(contexto(), { ...corpo, installments: parcelas(50_000, 50_000) }))).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('parcelas que não somam nem o combinado nem o total: o erro diz os dois valores', async () => {
    await modo('sem');
    const recusa = await erro(vendas().create(contexto(), pedido('venda', { expectedTotalCents: 108_610, installments: parcelas(99_999) })));
    expect(recusa).toMatchObject({ code: 'SALES_INSTALLMENTS_MISMATCH', statusCode: 422, details: { installmentsCents: 99_999, totalCents: 108_610 } });
    expect(recusa.message).toMatch(/R\$\s999,99.*R\$\s1\.086,10/u);
  });

  it('limite de crédito olha o total com imposto', async () => {
    await modo('sem');
    await h.parties.update(undefined, SCOPE, h.cliente.id, { creditLimitCents: 105_000 }, 'dono');
    const recusa = await erro(vendas().create({ ...contexto(), canApprove: false }, pedido('venda', { expectedTotalCents: 108_610 })));
    expect(recusa).toMatchObject({ code: 'CREDIT_LIMIT_EXCEEDED' });
  });

  it('duplo clique: uma venda e uma composição', async () => {
    await modo('sem');
    const service = vendas();
    const corpo = pedido('venda', { expectedTotalCents: 108_610 });
    const [a, b] = await Promise.all([service.create(contexto(), corpo), service.create(contexto(), corpo)]);
    expect(b.id).toBe(a.id);
    expect(composicoes.recorded).toBe(1);
  });
});

describe('orçamento e pedido', () => {
  it('V22: orçamento de dezembro fechado em janeiro com imposto dentro paga o mesmo; fechado em 31/12/2026 fica igual a hoje', async () => {
    for (const [hoje, composto] of [['2026-12-31', false], [EM_2027, true]] as const) {
      const service = vendas({ hoje });
      const orcamento = await service.create(contexto(), pedido('orcamento', { issueDate: '2026-12-10' }));
      const venda = await service.convert(contexto(), orcamento.id, { to: 'venda', idempotencyKey: `converte-${hoje}` });
      expect(venda).toMatchObject({ issueDate: hoje, totals: { totalCents: 100_000 } });
      expect(composicoes.rows.has(`venda:${venda.id}`)).toBe(composto);
    }
  });

  it('o orçamento já mostra o total com imposto, e a venda cobra exatamente ele', async () => {
    await modo('sem');
    const service = vendas();
    const orcamento = await service.create(contexto(), pedido('orcamento', { installments: [1, 2].map((number) => ({ number, dueDate: `2027-0${number + 3}-04`, amountCents: 54_305, method: 'pix' as const })) }));
    expect(orcamento).toMatchObject({ priceTaxMode: 'sem', totals: { taxesOnTopCents: 8_610, totalCents: 108_610 } });
    expect(composicoes.recorded).toBe(0);
    // A empresa muda a configuração no meio: vale a do orçamento.
    await modo('inclui');
    const aberto = await service.convert(contexto(), orcamento.id, { to: 'pedido', idempotencyKey: 'vira-pedido' });
    const venda = await service.invoiceOrder(contexto(), aberto.id, { idempotencyKey: 'fatura' });
    expect(venda).toMatchObject({ priceTaxMode: 'sem', totals: { totalCents: 108_610 }, installments: [{ amountCents: 54_305 }, { amountCents: 54_305 }] });
  });

  it('orçamento de 2026 sem imposto na conta, fechado em 2027: recusa com os dois valores; aceito, divide as parcelas do orçamento pelo total novo', async () => {
    await modo('sem');
    const orcamento = await vendas({ hoje: '2026-12-10' }).create(contexto(), pedido('orcamento', { issueDate: '2026-12-10',
      installments: [1, 2].map((number) => ({ number, dueDate: `2027-0${number + 3}-04`, amountCents: 50_000, method: 'pix' as const })) }));
    expect(orcamento.totals.totalCents).toBe(100_000);
    const service = vendas();
    expect(await erro(service.convert(contexto(), orcamento.id, { to: 'venda', idempotencyKey: 'fecha' })))
      .toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { previousTotalCents: 100_000, totalCents: 108_610 } });
    expect((await h.salesRepository.get(SCOPE, orcamento.id))!.status).toBe('rascunho');
    const venda = await service.convert(contexto(), orcamento.id, { to: 'venda', idempotencyKey: 'fecha', expectedTotalCents: 108_610 });
    expect(venda.installments.map((row) => row.amountCents)).toEqual([54_305, 54_305]);
  });

  it('na edição as parcelas acompanham o imposto: gravadas quando só ele muda, novas quando somam o combinado', async () => {
    await modo('sem');
    const service = vendas();
    const orcamento = await service.create(contexto(), pedido('orcamento', { installments: parcelas(50_000, 50_000) }));
    expect(orcamento.installments.map((row) => row.amountCents)).toEqual([54_305, 54_305]);
    const antigo = await service.update(contexto(), orcamento.id, { version: orcamento.version, issueDate: '2026-12-30', validUntil: '2027-03-30' });
    expect(antigo).toMatchObject({ totals: { totalCents: 100_000 }, installments: [{ amountCents: 50_000 }, { amountCents: 50_000 }] });
    const novo = await service.update(contexto(), orcamento.id, { version: antigo.version, issueDate: EM_2027 });
    expect(novo.installments.map((row) => row.amountCents)).toEqual([54_305, 54_305]);
    const outras = await service.update(contexto(), orcamento.id, { version: novo.version, installments: parcelas(25_000, 75_000) });
    expect(outras.installments.map((row) => row.amountCents)).toEqual([27_153, 81_457]);
  });

  it('mudar o orçamento refaz o imposto; mudar só a observação não', async () => {
    await modo('sem');
    const service = vendas();
    const orcamento = await service.create(contexto(), pedido('orcamento'));
    const dobro = await service.update(contexto(), orcamento.id, { version: orcamento.version, items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 100_000 }] });
    expect(dobro.totals).toMatchObject({ itemsCents: 200_000, taxesOnTopCents: 17_220, totalCents: 217_220 });
    const semPorta = await vendas({ semPorta: true }).update(contexto(), orcamento.id, { notes: 'entregar pela manhã' });
    expect(semPorta).toMatchObject({ priceTaxMode: 'sem', totals: { totalCents: 217_220 } });
  });
});

describe('nota que não vai sair', () => {
  it('trava fechada, imposto dentro: confirma só quem viu o motivo, e a trilha guarda', async () => {
    const service = vendas({ gates: TRAVA_FECHADA });
    const recusa = await erro(service.create(contexto(), pedido('venda')));
    expect(recusa).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', statusCode: 409, details: { readinessHash: expect.stringMatching(/^[0-9a-f]{64}$/u), reasons: [{ code: 'FISCAL_RELEASE_BLOCKED', model: 'nfe' }] } });
    expect(recusa.message).toMatch(/^A nota desta venda não vai sair pelo DZ23\. Motivo: .+ O que fazer: .+/u);
    expect(await erro(service.create(contexto(), pedido('venda', { acknowledgeFiscalBlock: { readinessHash: 'f'.repeat(64) } })))).toMatchObject({ code: 'SALES_FISCAL_NOT_READY' });
    const readinessHash = recusa.details!.readinessHash as string;
    const venda = await service.create(contexto(), pedido('venda', { acknowledgeFiscalBlock: { readinessHash } }));
    expect(venda.totals.totalCents).toBe(100_000);
    expect(h.salesAudits.find((event) => event.action === 'sales.fiscal_block.acknowledge')).toMatchObject({ recordId: venda.id, after: { readinessHash } });
  });

  it('orçamento não espera a nota: sai com a trava fechada', async () => {
    await modo('sem');
    expect((await vendas({ gates: TRAVA_FECHADA }).create(contexto(), pedido('orcamento'))).totals.totalCents).toBe(108_610);
  });

  it('empresa sem emissão configurada: com imposto dentro confirma ciente; com imposto por fora não há total para cobrar', async () => {
    h.context.state.profiles.clear();
    const service = vendas();
    expect(await erro(service.create(contexto(), pedido('venda')))).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', details: { reasons: [{ code: 'FISCAL_NOT_CONFIGURED' }] } });
    await modo('sem');
    for (const kind of ['venda', 'orcamento'] as const) {
      expect(await erro(service.create(contexto(), pedido(kind)))).toMatchObject({ code: 'SALES_TAX_UNKNOWN', statusCode: 422 });
    }
  });

  it('caixa: a nota que daria outro total (IPI por fora) não muda o que foi recebido; a trilha diz por quê, e nenhuma conta é gravada', async () => {
    const venda = (posSaleId: string) => h.store.transaction(SCOPE, (tx) => vendas().createConfirmedSaleInTransaction(tx, h.salesContext(POS_SYSTEM_ACTOR), { idempotencyKey: `pdv-venda:${posSaleId}`, origin: 'pdv', partyId: posConsumerPartyId(SCOPE),
      issueDate: EM_2027, items: mil(), internalNotes: posMirrorMarker(posSaleId), overrideCreditLimit: true }));
    const motivos = () => h.salesAudits.flatMap((event) => (event.after as { reasons?: Array<{ code: string }> } | undefined)?.reasons ?? []).map((reason) => reason.code);
    const comum = await venda('0c5a0000-0000-4000-8000-00000000c001');
    expect(comum.totals.totalCents).toBe(100_000);
    expect(motivos()).toEqual([]);
    expect(composicoes.recorded).toBe(1);
    h.context.state.operations.set(NFCE_RULE, operationFor({ id: NFCE_RULE, documentType: 'nfce', ibsCbs: REFORMA, ipi: { cst: '50', useTipi: true } }));
    const comIpi = await venda('0c5a0000-0000-4000-8000-00000000c002');
    expect(comIpi.totals.totalCents).toBe(100_000);
    expect(motivos()).toEqual(['POS_TOTAL_MISMATCH']);
    expect(composicoes.recorded).toBe(1);
  });

  it('mercadoria e serviço com uma natureza só: orienta a fazer duas vendas, e cada uma sozinha fecha', async () => {
    const mista = [...mil(), { itemId: h.suporte.id, quantity: '1', unitPriceCents: 50_000 }];
    await modo('sem');
    const porFora = await erro(vendas().create(contexto(), pedido('venda', { items: mista, fiscalOperationRuleId: NFE_RULE })));
    expect(porFora).toMatchObject({ statusCode: 422, code: 'SALES_TAX_UNKNOWN', details: { reasons: [{ code: 'SALE_MIXED_ITEMS', model: null }] } });
    expect(porFora.message).toMatch(/mercadoria e serviço/u);
    expect(porFora.message).toMatch(/duas vendas/u);
    await modo('inclui');
    const inclui = await erro(vendas().create(contexto(), pedido('venda', { items: mista, fiscalOperationRuleId: NFSE_RULE })));
    expect(inclui).toMatchObject({ statusCode: 409, code: 'SALES_FISCAL_NOT_READY', details: { reasons: [{ code: 'SALE_MIXED_ITEMS' }] } });
    expect((await vendas().create(contexto(), pedido('venda', { fiscalOperationRuleId: NFE_RULE }))).totals.totalCents).toBe(100_000);
    expect((await vendas().create(contexto(), pedido('venda', { items: [mista[1]!], fiscalOperationRuleId: NFSE_RULE }))).totals.totalCents).toBe(50_000);
    // Em 2026 a venda mista segue como sempre.
    expect((await vendas({ hoje: '2026-12-31' }).create(contexto(), pedido('venda', { issueDate: '2026-12-31', items: mista, fiscalOperationRuleId: NFE_RULE }))).totals.totalCents).toBe(150_000);
  });

  it('falha de leitura não vira motivo fiscal', async () => {
    h.drafts.operationRules = async () => { throw new Error('banco fora do ar'); };
    expect((await erro(vendas().create(contexto(), pedido('venda')))).message).toBe('banco fora do ar');
  });
});

describe('2026', () => {
  const semIds = (doc: unknown) => JSON.parse(JSON.stringify(doc, (key, value) => (['id', 'createdAt', 'updatedAt', 'version', 'number'].includes(key) ? undefined : value)));

  it('venda sem IPI nem ST: idêntica com e sem a conta, também com a trava de 2027 e sem cadastro fiscal', async () => {
    const corpo = () => pedido('venda', { issueDate: '2026-12-31', items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333, discountCents: 99 }, { itemId: h.suporte.id, quantity: '1.5', unitPriceCents: 777 }],
      discount: { type: 'percentual', value: 333 }, freightCents: 1_234, otherCostsCents: 5 });
    const hoje = '2026-12-31';
    const antes = semIds(await vendas({ semPorta: true, hoje }).create(contexto(), corpo()));
    expect(semIds(await vendas({ hoje, gates: TRAVA_FECHADA }).create(contexto(), corpo()))).toEqual(antes);
    await modo('sem');
    const { priceTaxMode, ...resto } = semIds(await vendas({ hoje }).create(contexto(), corpo()));
    expect([priceTaxMode, resto]).toEqual(['sem', antes]);
    await modo('inclui');
    h.context.state.profiles.clear();
    expect(semIds(await vendas({ hoje, gates: TRAVA_FECHADA }).create(contexto(), corpo()))).toEqual(antes);
    expect(composicoes.recorded).toBe(0);
  });

  it('R-R27-B6-01: o IPI da nota entra na cobrança da venda nova', async () => {
    ipi();
    const service = vendas({ hoje: '2026-12-31', gates: TRAVA_FECHADA });
    const corpo = { issueDate: '2026-12-31' };
    expect(await erro(service.create(contexto(), pedido('venda', corpo)))).toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { agreedCents: 100_000, taxesOnTopCents: 3_250, totalCents: 103_250 } });
    const venda = await service.create(contexto(), pedido('venda', { ...corpo, expectedTotalCents: 103_250 }));
    expect(venda).toMatchObject({ totals: { taxesOnTopCents: 3_250, totalCents: 103_250 }, installments: [{ amountCents: 103_250 }] });
    expect(composicoes.rows.get(`venda:${venda.id}`)).toMatchObject({ otherOnTopCents: 3_250, cbsCents: 0, ibsCents: 0, payableCents: 103_250 });
  });
});
