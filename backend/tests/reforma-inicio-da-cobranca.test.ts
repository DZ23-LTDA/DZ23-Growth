import { beforeEach, describe, expect, it } from 'vitest';

import { draftOfRequest } from '../api/src/fiscal/events/returns/return-origin.js';
import { createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { readNoteAmountDue } from '../api/src/fiscal/received/reform-xml.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { bindTaxRuleResolver, calculateTaxes } from '../api/src/fiscal/tax-engine/index.js';
import { FiscalPreviewService, fiscalEngineDependencies } from '../api/src/fiscal/tax-engine/preview.service.js';
import { REFORM_CHARGE_SINCE, applyNationalTaxRules, normalizeRuleContent, reformChargeStart } from '../api/src/fiscal/tax-rules/index.js';
import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob, salesServiceBillingPort } from '../api/src/recurring-contracts/billing.job.js';
import { InMemoryHandCharges } from '../api/src/recurring-contracts/hand-charge.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { COMPANY, MATRIZ, TENANT, catalogEntries, catalogRepository, catalogStartingOn, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { chaveNota, notaXml } from './helpers/nfe-reforma-fixtures.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';
import { TRAVA_FECHADA } from './helpers/r27-trava.js';

import type { FiscalProfileVersion } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { TaxCalculationInput } from '../api/src/fiscal/tax-engine/index.js';
import type { CatalogClient, NationalTaxRulesFile } from '../api/src/fiscal/tax-rules/index.js';
import type { BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * Início da cobrança de CBS, IBS e Imposto Seletivo: 01/03/2027 (STF, ADIs 8.053 e 8.071, decisão de 21/12/2026; comunicado conjunto
 * CGIBS e RFB de 23/12/2026). Até 28/02/2027 a CBS de 10,4 % e o IBS de 0,1 % são destaque de teste, fora do que o cliente paga, e PIS e
 * COFINS continuam. A data é a vigência do catálogo de regras: a troca por outra data é provada no fim. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-inicio', companyId: 'company-SINTETICO-inicio' };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };
/** A trava da nota fica aberta aqui: o que se mede é o valor, não a liberação. */
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }) };
const REGRAS = [
  { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms' as const, match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
  { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms' as const, match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
    etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
];
const PRESUMIDO = {};
const REAL = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' } as const;
const SIMPLES = { regime: 'simples_nacional', crt: '1', pisCofinsRegime: 'simples', ibsCbsRegime: 'simples' } as const;
const MEI = { ...SIMPLES, regime: 'mei', crt: '4' } as const;
type Catalogo = ReturnType<typeof catalogEntries>;

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let titulos: RecordingReceivablesPort;
let seq = 0;
let ultima = '';

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  titulos = new RecordingReceivablesPort(SCOPE);
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
});

/** `cobraDesde` = o início que o programa publicado conhece; sem ele, o do catálogo carregado. */
function vendas(hoje: string, catalogo: Catalogo = catalogEntries(), gates: ReleaseGates = ABERTA, cobraDesde = reformChargeStart(catalogo as never)) {
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
  const rules = catalogRepository(catalogo);
  recordScenarioRules(rules, REGRAS, SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-12-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
  return new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: titulos as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje,
    price: createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates, chargesSince: cobraDesde }),
  });
}
const modo = (priceTaxMode: 'inclui' | 'sem') => h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode }, 'dono'));

/** Uma venda de 1.000,00 no dia: o que o cliente paga, conferido no total, nas parcelas e nos títulos (o valor do boleto é o do título). */
async function vende(dia: string, catalogo?: Catalogo, vencimentos?: Array<[string, number]>): Promise<number> {
  const pedido = { kind: 'venda' as const, idempotencyKey: `chave-${(seq += 1)}`, partyId: h.cliente.id, issueDate: dia,
    items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }],
    ...(vencimentos ? { installments: vencimentos.map(([dueDate, amountCents], index) => ({ number: index + 1, dueDate, amountCents, method: 'boleto' as const })) } : {}) };
  const service = vendas(dia, catalogo);
  // Quando há imposto por fora, a pessoa confirma o total novo, como na tela.
  const venda = await service.create(h.salesContext(), pedido).catch((error: { code?: string; details?: { totalCents?: number } }) => {
    if (error.code !== 'SALES_TOTAL_CHANGED') throw error;
    return service.create(h.salesContext(), { ...pedido, expectedTotalCents: error.details!.totalCents! });
  });
  const soma = (rows: ReadonlyArray<{ amountCents: number }>) => rows.reduce((total, row) => total + row.amountCents, 0);
  expect(soma(venda.installments)).toBe(venda.totals.totalCents);
  expect(soma(await titulos.statusForSale(SCOPE, venda.id))).toBe(venda.totals.totalCents);
  ultima = venda.id;
  return venda.totals.totalCents;
}
/** CBS e IBS que a venda guarda como cobrados: é o que a margem da mercadoria e a conferência diária descontam. */
const cobradoNaUltima = () => {
  const split = composicoes.rows.get(`venda:${ultima}`);
  return split ? split.cbsCents + split.ibsCents : 0;
};

/** O cálculo de um produto de 1.000,00 no dia: o que vai na nota. */
async function nota(dia: string, profile: Partial<FiscalProfileVersion> = PRESUMIDO, catalogo: Catalogo = catalogEntries(), extra: { ncm?: string; selective?: boolean } = {}) {
  const rules = catalogRepository(catalogo);
  recordScenarioRules(rules, REGRAS);
  const simples = profile.crt === '1' || profile.crt === '4';
  const input: TaxCalculationInput = {
    documentType: 'nfe', purpose: 'normal', factDate: dia, knownAt: new Date('2027-12-01T12:00:00.000Z'),
    emitter: { establishmentId: MATRIZ, uf: 'SP', cityIbge: '3550308', profile: profileFor(MATRIZ, profile) },
    recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
    operation: operationFor({ ibsCbs: REFORMA, ...(simples ? { icms: { cst: null, csosn: '102' } } : {}) }),
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    items: [{ itemId: 'i1', description: 'Item SINTETICO', ncm: extra.ncm ?? '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 100_000, discountCents: 0 }],
  };
  const resolve = bindTaxRuleResolver(resolverOf(rules, '2027-12-31T00:00:00.000Z'), { tenantId: TENANT, companyId: COMPANY, establishmentId: MATRIZ });
  const result = await calculateTaxes(input, fiscalEngineDependencies({ resolve, codes: officialCodeLookup() }, { selectiveTaxTrigger: () => extra.selective ?? false, originalFactDate: null }));
  const linha = (kind: string) => result.items[0]!.taxes.find((tax) => tax.taxKind === kind);
  return { cobra: result.totals.payableCents ?? result.totals.documentCents, cbs: linha('cbs'), ibs: linha('ibs_uf'), pis: linha('pis'), cofins: linha('cofins'), is: linha('is') };
}

const SEM_COBRANCA = ['2026-12-31', '2027-01-01', '2027-02-28'];

it('catálogo nacional: a venda de 02/01 e a de 28/02/2027 acham a regra de PIS e COFINS; em 01/03 os dois acabam e a CBS passa a ser cobrada', async () => {
  const aliquotas = async (dia: string, perfil: Partial<FiscalProfileVersion>) => {
    const { pis, cofins, cbs } = await nota(dia, perfil);
    return [pis?.ratePpm ?? null, cofins?.ratePpm ?? null, cbs ? (cbs.informative ? 'destaque' : 'cobrada') : null];
  };
  for (const dia of ['2027-01-02', '2027-02-28']) {
    expect(await aliquotas(dia, PRESUMIDO), dia).toEqual([6_500, 30_000, 'destaque']);
    expect(await aliquotas(dia, REAL), dia).toEqual([16_500, 76_000, 'destaque']);
    expect((await aliquotas(dia, SIMPLES)).slice(0, 2), dia).toEqual([null, null]);
  }
  for (const perfil of [PRESUMIDO, REAL]) expect(await aliquotas('2027-03-01', perfil)).toEqual([null, null, 'cobrada']);
  expect((await aliquotas('2027-03-01', SIMPLES)).slice(0, 2)).toEqual([null, null]);
});

describe('venda, parcela e título', () => {
  it.each(SEM_COBRANCA)('%s: o cliente paga o preço combinado nos dois modos de preço', async (dia) => {
    for (const mode of ['sem', 'inclui'] as const) {
      await modo(mode);
      expect(await vende(dia), mode).toBe(100_000);
      expect(composicoes.rows.size, 'o destaque de teste não vira imposto cobrado').toBe(0);
    }
  });

  it('01/03/2027: o preço sem imposto soma CBS e IBS; o preço final continua o mesmo', async () => {
    await modo('sem');
    expect([await vende('2027-03-01'), cobradoNaUltima()]).toEqual([108_610, 8_610]);
    await modo('inclui');
    // 1.000,00 ÷ 1,105 não fecha por causa do ICMS por dentro: o líquido sai da conta do motor, e o imposto é o que falta.
    expect(await vende('2027-03-01')).toBe(100_000);
    expect(cobradoNaUltima()).toBeGreaterThan(7_500);
  });

  it('parcelas que vencem depois do início seguem a data da venda', async () => {
    await modo('sem');
    expect(await vende('2027-02-28', undefined, [['2027-02-28', 30_000], ['2027-03-28', 30_000], ['2027-04-28', 40_000]])).toBe(100_000);
  });

  it.each([['Simples', SIMPLES], ['MEI', MEI]] as const)('%s: o valor não muda em nenhuma das datas', async (_nome, profile) => {
    h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, profile));
    for (const [id, rule] of h.context.state.operations) if (rule.icms) h.context.state.operations.set(id, { ...rule, icms: { ...rule.icms, cst: null, csosn: '102' } });
    await modo('sem');
    for (const dia of [...SEM_COBRANCA, '2027-03-01']) expect(await vende(dia), dia).toBe(100_000);
  });
});

describe('preço feito com a data antiga de cobrança', () => {
  const ANTIGO = () => catalogStartingOn('2027-01-01');
  const pedido = (dia: string) => ({ partyId: h.cliente.id, issueDate: dia, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] });

  it('o total visto com imposto por fora não é cobrado: a venda volta com o total certo para conferir', async () => {
    await modo('sem');
    const venda = (expectedTotalCents: number) => vendas('2027-01-15').create(h.salesContext(), { ...pedido('2027-01-15'), kind: 'venda', idempotencyKey: `velha-${expectedTotalCents}`, expectedTotalCents });
    await expect(venda(108_610)).rejects.toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { totalCents: 100_000 } });
    expect((await venda(100_000)).totals.totalCents).toBe(100_000);
  });

  it('orçamento gravado com imposto por fora vira venda pelo total certo, depois de conferido', async () => {
    await modo('sem');
    const orcamento = await vendas('2027-01-10', ANTIGO()).create(h.salesContext(), { ...pedido('2027-01-10'), kind: 'orcamento' });
    expect(orcamento.totals.totalCents, 'controle: o orçamento de antes da correção').toBe(108_610);
    const converte = (extra: object) => vendas('2027-01-15').convert(h.salesContext(), orcamento.id, { to: 'venda', idempotencyKey: 'converte-velho', ...extra });
    await expect(converte({})).rejects.toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { totalCents: 100_000 } });
    expect((await converte({ expectedTotalCents: 100_000 })).totals.totalCents).toBe(100_000);
  });
});

it('a trava pede ciência antes de confirmar a venda; com ela, venda, parcela e título seguem pelo valor certo', async () => {
  await modo('sem');
  for (const [dia, total] of [['2027-01-15', 100_000], ['2027-03-15', 108_610]] as const) {
    const service = vendas(dia, catalogEntries(), TRAVA_FECHADA);
    const venda = (extra: object) => service.create(h.salesContext(), { kind: 'venda', idempotencyKey: `trava-${dia}`, partyId: h.cliente.id, issueDate: dia, expectedTotalCents: total,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], ...extra });
    const recusa = await venda({}).then(() => { throw new Error('era para recusar'); }, (error: { code: string; details: { readinessHash: string } }) => error);
    expect(recusa.code, dia).toBe('SALES_FISCAL_NOT_READY');
    const feita = await venda({ acknowledgeFiscalBlock: { readinessHash: recusa.details.readinessHash } });
    expect([feita.totals.totalCents, feita.installments.reduce((sum, row) => sum + row.amountCents, 0), (await titulos.statusForSale(SCOPE, feita.id)).reduce((sum, row) => sum + row.amountCents, 0)], dia).toEqual([total, total, total]);
  }
});

describe('nota', () => {
  it.each([['Presumido', PRESUMIDO, 6_500, 30_000], ['Real', REAL, 16_500, 76_000]] as const)('%s: destaque de teste com PIS e COFINS até 28/02; cobrança sem os dois desde 01/03', async (_nome, profile, pis, cofins) => {
    for (const dia of ['2027-01-01', '2027-02-28']) {
      const feita = await nota(dia, profile);
      expect(feita, dia).toMatchObject({ cobra: 100_000, cbs: { ratePpm: 104_000, informative: true }, ibs: { ratePpm: 500, informative: true }, pis: { ratePpm: pis }, cofins: { ratePpm: cofins } });
    }
    const marco = await nota('2027-03-01', profile);
    expect(marco).toMatchObject({ cobra: 108_610, cbs: { ratePpm: 104_000, informative: false }, ibs: { ratePpm: 500, informative: false } });
    expect([marco.pis, marco.cofins]).toEqual([undefined, undefined]);
  });

  it.each([['Simples', SIMPLES], ['MEI', MEI]] as const)('%s: sem CBS e IBS na nota até 28/02', async (_nome, profile) => {
    for (const dia of ['2027-01-01', '2027-02-28']) expect(await nota(dia, profile)).toMatchObject({ cobra: 100_000, cbs: undefined, ibs: undefined });
  });

  it.each(['24022000', '22030000', '87032100', '26011100', '27090010'])('NCM %s: sem Imposto Seletivo até 28/02', async (ncm) => {
    for (const dia of ['2027-01-01', '2027-02-15', '2027-02-28']) expect((await nota(dia, PRESUMIDO, catalogEntries(), { ncm, selective: true })).is, dia).toBeUndefined();
  });
});

const contratoMensal = (nextBillingDate: string, generateDaysBefore = 0) => h.contracts.transaction((tx) => h.contracts.create(tx, SCOPE, { number: 1, partyId: h.cliente.id, status: 'ativo', ownerId: 'user-dono', priceTaxMode: 'sem',
    items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore, installmentsPerBilling: 1 },
    adjustment: null, nextBillingDate, activatedAt: '2026-12-01T12:00:00.000Z' }, 'user-dono'));
/** A rotina do dia, com as vendas daquele programa e daquele catálogo. Devolve os avisos que ela deixou. */
async function rotina(dia: string, servico: SalesService<unknown> = vendas(dia)) {
  const lease: BillingLease = { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) };
  const [audit, notices] = [async () => undefined, new InMemoryContractNotices()];
  await new RecurringBillingJob<unknown>({ store: inMemoryContractsStore(h.contracts) as never, locks: inMemoryAdjustmentLocks as never, sales: salesServiceBillingPort(servico as never, audit) as never,
    notices, runs: new InMemoryBillingRuns(), parties: new InMemoryBillingParties(), indexRates: () => ({ accumulated12m: async () => ({ missing: [] }) }),
    handCharges: new InMemoryHandCharges(), companies: { list: async () => [SCOPE] }, lease, audit }).run({ now: new Date(`${dia}T15:00:00.000Z`) });
  return notices.notices.map(({ kind, code, message }) => ({ kind, code, message }));
}
const cobrancasDe = async (contrato: { id: string }) => [...await h.contracts.listBillings(SCOPE, contrato.id)].sort((a, b) => a.competence.localeCompare(b.competence)).map((row) => [row.competence, row.amountCents]);

describe('contrato mensal', () => {
  beforeEach(() => modo('sem'));

  it('a competência de março é a primeira com CBS e IBS', async () => {
    const contrato = await contratoMensal('2027-01-10');
    for (const dia of ['2027-01-10', '2027-02-10', '2027-03-10']) await rotina(dia);
    // 1.500,00 com ISS de 5 %: base 1.425,00; CBS 148,20; IBS 0,71 + 0,71.
    expect(await cobrancasDe(contrato)).toEqual([['2027-01', 150_000], ['2027-02', 150_000], ['2027-03', 164_962]]);
  });

  it('a cobrança de março gerada em fevereiro soma CBS e IBS e espera a nota poder sair', async () => {
    const contrato = await contratoMensal('2027-03-10', 15);
    const avisos = await rotina('2027-02-25', vendas('2027-02-25', catalogEntries(), TRAVA_FECHADA));
    expect(await cobrancasDe(contrato)).toEqual([]);
    expect(avisos).toMatchObject([{ kind: 'cobranca_falhou', code: 'SALES_FISCAL_NOT_READY' }]);
    await rotina('2027-02-26', vendas('2027-02-26'));
    expect(await cobrancasDe(contrato)).toEqual([['2027-03', 164_962]]);
  });

  it('a cobrança de fevereiro gerada em janeiro sai pelo combinado, com o aviso da nota', async () => {
    const contrato = await contratoMensal('2027-02-10', 15);
    const avisos = await rotina('2027-01-28', vendas('2027-01-28', catalogEntries(), TRAVA_FECHADA));
    expect([await cobrancasDe(contrato), avisos.map((aviso) => aviso.kind)]).toEqual([[['2027-02', 150_000]], ['nota_travada']]);
  });
});

describe('programa publicado antes da carga das regras', () => {
  const ANTIGO = () => catalogStartingOn('2027-01-01');
  const programaNovo = (dia: string, gates?: ReleaseGates) => vendas(dia, ANTIGO(), gates, REFORM_CHARGE_SINCE);
  const pedido = { partyId: '', issueDate: '2027-01-15', items: [{ itemId: '', quantity: '1', unitPriceCents: 100_000 }] };
  const mesa = () => ({ ...pedido, partyId: h.cliente.id, items: [{ ...pedido.items[0]!, itemId: h.mesa.id }] });

  it.each([['aberta', ABERTA], ['fechada', TRAVA_FECHADA]] as const)('trava %s: a rotina do contrato não cobra, avisa o motivo e cobra certo depois da carga', async (_nome, gates) => {
    await modo('sem');
    const contrato = await contratoMensal('2027-01-10');
    const avisos = await rotina('2027-01-10', programaNovo('2027-01-10', gates));
    expect(await cobrancasDe(contrato)).toEqual([]);
    expect(avisos).toMatchObject([{ kind: 'cobranca_falhou', code: 'FISCAL_RULES_OUTDATED',
      message: expect.stringMatching(/não foi gerada porque as regras de imposto do DZ23 ainda não foram atualizadas para este mês\..*Você não precisa cobrar por fora/su) }]);
    await rotina('2027-01-11', vendas('2027-01-11', catalogEntries(), gates));
    expect(await cobrancasDe(contrato)).toEqual([['2027-01', 150_000]]);
  });

  it('a tela do contrato diz por que a próxima cobrança não sai', async () => {
    await modo('sem');
    const contrato = await contratoMensal('2027-02-10');
    const tela = (servico: SalesService<unknown>) => new ContractsService<unknown>({ store: inMemoryContractsStore(h.contracts) as never, lookups: {} as never, indexProjection: { latestAccumulated12m: async () => null },
      today: () => '2027-01-15', now: () => new Date('2027-01-15T15:00:00.000Z'), charges: salesServiceChargePort(servico, h.salesRepository) }).detail(SCOPE, contrato);
    expect((await tela(programaNovo('2027-01-15'))).nextCharge).toMatchObject({ competence: '2027-02', totalCents: null, fiscalBlock: { reasons: [{ code: 'FISCAL_RULES_OUTDATED' }] } });
    expect(await tela(vendas('2027-01-15'))).not.toHaveProperty('nextCharge');
  });

  it.each(['venda', 'orcamento'] as const)('%s com preço sem imposto é recusada, mesmo com o total conferido', async (kind) => {
    await modo('sem');
    for (const extra of [{}, { expectedTotalCents: 108_610 }, { expectedTotalCents: 100_000 }]) {
      await expect(programaNovo('2027-01-15').create(h.salesContext(), { ...mesa(), kind, ...(kind === 'venda' ? { idempotencyKey: 'janela' } : {}), ...extra }))
        .rejects.toMatchObject({ code: 'FISCAL_RULES_OUTDATED', statusCode: 422 });
    }
    expect(composicoes.rows.size).toBe(0);
  });

  it('com imposto dentro do preço a venda segue pelo combinado, sem imposto gravado e com aviso', async () => {
    await modo('inclui');
    const service = programaNovo('2027-01-15');
    const venda = (extra: object) => service.create(h.salesContext(), { ...mesa(), kind: 'venda', idempotencyKey: 'janela-dentro', ...extra });
    const recusa = await venda({}).then(() => { throw new Error('era para avisar'); }, (error: { code: string; details: { readinessHash: string; reasons: Array<{ code: string }> } }) => error);
    expect([recusa.code, recusa.details.reasons.map((reason) => reason.code)]).toEqual(['SALES_FISCAL_NOT_READY', ['FISCAL_RULES_OUTDATED']]);
    const feita = await venda({ acknowledgeFiscalBlock: { readinessHash: recusa.details.readinessHash } });
    expect([feita.totals.totalCents, composicoes.rows.size]).toEqual([100_000, 0]);
  });
});

it('devolução de venda de fevereiro: CBS e IBS continuam só destaque; PIS e COFINS voltam até 28/02 e não entram na de março', () => {
  const linha = (taxKind: string, ratePpm: number, amountCents: number) => ({ taxKind, baseCents: 82_000, ratePpm, amountCents, informative: false });
  const original = { accessKey: '3'.repeat(44), factDate: '2027-02-28', recipient: {}, header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    items: [{ itemId: 'i1', description: 'Mesa', quantity: '1', unitCents: 100_000, grossCents: 100_000, discountCents: 0,
      ibsCbs: { cclasstrib: '000001', baseCents: 82_000, valueCents: 100_000, lines: [['cbs', 104_000, 8_528], ['ibs_uf', 500, 41], ['ibs_mun', 500, 41]].map(([taxKind, ratePpm, amountCents]) => ({ taxKind, ratePpm, amountCents, informative: true })) },
      taxes: { pisCofins: true, lines: [linha('icms', 180_000, 18_000), linha('pis', 6_500, 533), linha('cofins', 30_000, 2_460)] } }] };
  const devolve = (factDate: string) => draftOfRequest({ kind: 'devolucao', original, lines: [{ itemId: 'i1', quantity: '1' }], complement: null, operationRuleId: 'regra', factDate } as never, []).items[0]!;
  for (const dia of ['2027-02-28', '2027-03-01']) expect(devolve(dia).originalIbsCbs!.lines.every((line) => line.informative), dia).toBe(true);
  const copiados = (dia: string) => devolve(dia).originalTaxes!.lines.map((line) => line.taxKind);
  expect(copiados('2027-02-28')).toEqual(['icms', 'pis', 'cofins']);
  expect(copiados('2027-03-01')).toEqual(['icms']);
});

it('compra: a conta do fornecedor é o total da nota até 28/02 e o total com CBS e IBS desde 01/03', () => {
  const devido = (dia: string) => readNoteAmountDue(Buffer.from(notaXml({ accessKey: chaveNota(1), dhEmi: `${dia}T10:00:00-03:00`,
    itens: [{ code: 'P1', vProd: '1000.00', vICMS: '180.00', vCBS: '85.28', vIBS: '0.82' }], totais: { vProd: '1000.00', vNF: '1000.00', vCBS: '85.28', vIBS: '0.82', vNFTot: '1086.10' } })), null);
  expect(devido('2027-01-01')).toEqual({ source: 'vnf', cents: null });
  expect(devido('2027-02-28')).toEqual({ source: 'vnf', cents: null });
  expect(devido('2027-03-01')).toEqual({ source: 'vnftot', cents: 108_610 });
});

/** O catálogo no banco, em memória, com as recusas de lá. */
function bancoDeRegras() {
  type Linha = { id: string; version: number; taxKind: string; scope: string; match: string; from: string; to: string | null; aberta: boolean; fechadaEm?: number; row: Record<string, unknown> };
  const banco: Linha[] = [];
  let transacao = 0;
  const client: CatalogClient = { query: async (text, values = []) => {
    if (text.includes('pg_advisory_xact_lock')) transacao += 1;
    if (text.startsWith('SELECT rule_id')) return { rows: banco.filter((linha) => linha.id === values[0] && linha.aberta).map((linha) => linha.row) };
    if (text.startsWith('UPDATE')) for (const linha of banco) if (linha.id === values[0] && linha.version === values[1]) Object.assign(linha, { aberta: false, fechadaEm: transacao });
    if (text.startsWith('SELECT DISTINCT')) return { rows: [...new Set(banco.filter((linha) => linha.aberta).map((linha) => linha.id))].map((rule_id) => ({ rule_id })) };
    if (text.startsWith('INSERT')) {
      const [id, version, taxKind, kind, uf, city, match, ratePpm, base, mva, cst, csosn, cstIbsCbs, from, to, status, act, url, article, published, captured, sha, , validated, scenarios, notes] = values as never[];
      const nova: Linha = { id, version, taxKind, scope: `${kind}|${uf}|${city}`, match, from, to, aberta: true, row: { rule_id: id, version, tax_kind: taxKind, scope_kind: kind, scope_uf: uf, scope_city_ibge: city,
        company_id: null, establishment_id: null, match: JSON.parse(match), rate_ppm: ratePpm, base_reduction_ppm: base, mva_ppm: mva, cst, csosn, cst_ibs_cbs: cstIbsCbs, valid_from: from, valid_to: to,
        recorded_at: '2026-12-10T12:00:00.000000Z', superseded_at: null, source_status: status, source_act: act, source_url: url, source_article: article, source_published_on: published, source_captured_on: captured,
        source_document_sha256: sha, validated_by: validated, scenarios, notes } };
      // As mesmas recusas do banco: a versão seguinte só entra com a anterior fechada nesta transação (`f4_tax_rule_guard`)…
      const anterior = banco.filter((linha) => linha.id === id).at(-1);
      if (anterior ? anterior.version !== nova.version - 1 || anterior.fechadaEm !== transacao : nova.version !== 1) throw new Error(`cadeia de versões: ${nova.id}`);
      // … e duas regras iguais não valem no mesmo dia (`fiscal_tax_rules_no_overlap`).
      const choque = banco.find((linha) => linha.aberta && linha.taxKind === nova.taxKind && linha.scope === nova.scope && linha.match === nova.match
        && (linha.to === null || nova.from < linha.to) && (nova.to === null || linha.from < nova.to));
      if (choque) throw new Error(`sobreposição: ${choque.id} e ${nova.id}`);
      banco.push(nova);
    }
    return { rows: [] };
  } };
  return { client, abertas: () => banco.filter((linha) => linha.aberta) };
}
const arquivo = (entries: Catalogo): NationalTaxRulesFile => ({ format: 'dz23-regras-fiscais/1', sha256: 'SINTETICO',
  rules: entries.map(({ id, documentFile, ...rest }) => ({ id, documentFile: documentFile ?? null, content: normalizeRuleContent(rest, { catalog: true }) })) });

describe('a data é a do catálogo', () => {
  it('o programa lê o início da cobrança do arquivo de regras', () => {
    expect(REFORM_CHARGE_SINCE).toBe('2027-03-01');
    expect(reformChargeStart(catalogStartingOn('2027-05-01') as never)).toBe('2027-05-01');
    expect(() => reformChargeStart([])).toThrow(/início da cobrança/u);
  });

  it.each(['2027-02-01', '2027-05-01', '2027-07-15'])('cobrança em %s: trocar as vigências basta para preço, parcela, título e nota', async (inicio) => {
    const catalogo = catalogStartingOn(inicio);
    const vespera = new Date(Date.parse(inicio) - 86_400_000).toISOString().slice(0, 10);
    await modo('sem');
    expect([await vende(vespera, catalogo), await vende(inicio, catalogo)]).toEqual([100_000, 108_610]);
    const [antes, depois] = [await nota(vespera, PRESUMIDO, catalogo), await nota(inicio, PRESUMIDO, catalogo)];
    expect([antes.cobra, antes.cbs!.informative, antes.pis?.ratePpm]).toEqual([100_000, true, 6_500]);
    expect([depois.cobra, depois.cbs!.informative, depois.pis]).toEqual([108_610, false, undefined]);
  });

  it('a carga grava a troca de vigência em qualquer ordem do arquivo, sem regra sobreposta', async () => {
    const { client } = bancoDeRegras();
    await applyNationalTaxRules(client, arquivo(catalogStartingOn('2027-02-01')), 'teste');
    for (const entries of [catalogEntries(), catalogStartingOn('2027-05-01').reverse(), catalogStartingOn('2027-02-01'), catalogEntries().reverse()]) {
      const resumo = await applyNationalTaxRules(client, arquivo(entries), 'teste');
      expect(resumo.inserted).toEqual([]);
      expect(resumo.corrected.length).toBeGreaterThan(40);
    }
    expect((await applyNationalTaxRules(client, arquivo(catalogEntries()), 'teste')).corrected).toEqual([]);
  });

  it('a carga vai, volta para o arquivo anterior e vai de novo, sem fechar regra à mão', async () => {
    const { client, abertas } = bancoDeRegras();
    const carrega = (entries: Catalogo) => applyNationalTaxRules(client, arquivo(entries), 'teste');
    /** O que o motor responde com o que ficou aberto no banco. */
    const resposta = async (dia: string) => {
      const regras = abertas().map(({ row }) => ({ id: row.rule_id, taxKind: row.tax_kind, scope: row.scope_kind === 'uf' ? { kind: 'uf', uf: row.scope_uf } : row.scope_kind === 'municipio' ? { kind: 'municipio', ibge: row.scope_city_ibge } : { kind: 'nacional' },
        match: row.match, ratePpm: row.rate_ppm, baseReductionPpm: row.base_reduction_ppm, mvaPpm: row.mva_ppm, cst: row.cst, csosn: row.csosn, cstIbsCbs: row.cst_ibs_cbs, validFrom: row.valid_from, validTo: row.valid_to,
        source: { act: row.source_act, url: row.source_url ?? '', article: row.source_article, publishedOn: row.source_published_on, capturedOn: row.source_captured_on, documentSha256: row.source_document_sha256 ?? '', status: row.source_status, validatedBy: row.validated_by },
        scenarios: row.scenarios, notes: row.notes }));
      const { cobra, cbs, ibs, pis } = await nota(dia, PRESUMIDO, regras as never);
      return [cobra, cbs?.ratePpm, cbs?.informative, ibs?.ratePpm, pis?.ratePpm];
    };
    const ANTES = catalogStartingOn('2027-01-01');
    const novas = catalogEntries().map((rule) => rule.id).filter((id) => !ANTES.some((rule) => rule.id === id)).sort();
    expect(novas.length).toBeGreaterThan(0);

    expect(await carrega(ANTES)).toMatchObject({ corrected: [], retired: [], orphans: [] });
    const comoEra = await resposta('2027-01-15');
    for (let vez = 0; vez < 2; vez += 1) {
      expect((await carrega(catalogEntries())).retired).toEqual([]);
      expect(await resposta('2027-01-15')).toEqual([100_000, 104_000, true, 500, 6_500]);
      const volta = await carrega(ANTES);
      expect([[...volta.retired].sort(), [...volta.orphans].sort()]).toEqual([novas, novas]);
      expect(await resposta('2027-01-15')).toEqual(comoEra);
      expect(await carrega(ANTES), 'de novo não grava nada').toMatchObject({ inserted: [], corrected: [], retired: [] });
    }
  });

  it('regra fora do arquivo que não disputa com nenhuma continua valendo', async () => {
    const { client, abertas } = bancoDeRegras();
    await applyNationalTaxRules(client, arquivo(catalogEntries()), 'teste');
    const [fora, ...resto] = catalogEntries();
    const antes = abertas().find((linha) => linha.id === fora!.id);
    expect(await applyNationalTaxRules(client, arquivo(resto), 'teste')).toMatchObject({ corrected: [], retired: [], orphans: [fora!.id] });
    expect(abertas().find((linha) => linha.id === fora!.id)).toBe(antes);
  });
});
