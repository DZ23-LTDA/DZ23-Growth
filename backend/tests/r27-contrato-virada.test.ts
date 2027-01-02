import { beforeEach, describe, expect, it } from 'vitest';

import { createContractOriginReader, createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob, salesServiceBillingPort } from '../api/src/recurring-contracts/billing.job.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { InMemoryHandCharges, answerHandCharge } from '../api/src/recurring-contracts/hand-charge.js';
import { chooseWaitedDueDate, isOurDelay } from '../api/src/recurring-contracts/waiting-charge.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { ContractsContext } from '../api/src/recurring-contracts/contracts.service.js';
import type { ContractInput, RecurringContract } from '../api/src/recurring-contracts/index.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27-B6 (C3): a cobrança do contrato na virada de 2027. A competência é a data do fato; o cliente paga na cobrança o mesmo valor da
 * nota do ciclo. Cenários V10, V11 e V23 do plano da R27. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-b6c', companyId: 'company-SINTETICO-b6c' };
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }) };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };
const DONO = 'user-dono';
const lease: BillingLease = { run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }) };
const em = (dia: string) => new Date(`${dia}T15:00:00.000Z`);

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let titulos: RecordingReceivablesPort;
let avisos: InMemoryContractNotices;
let trilha: AuditEvent[];
/** O que a pessoa cobrou à mão: a busca de verdade é provada no Postgres (`r27-contrato-os`). */
let aMao: InMemoryHandCharges;
let numero = 0;

function fontes() {
  return inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
}

function vendas(hoje: string, gates: ReleaseGates = ABERTA) {
  const clock = { now: () => em(hoje) };
  const rules = catalogRepository();
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
  ], SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-12-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  return new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: titulos as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje,
    price: createSalePricePort<unknown>({ sources: fontes(), drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates }),
  });
}

/** Como no banco: a transação que falha desfaz também os meses parados e as respostas. */
const contratos = (): ReturnType<typeof inMemoryContractsStore> => {
  const store = inMemoryContractsStore(h.contracts);
  return { ...store, transaction: (scope, work) => store.transaction(scope, async (tx) => {
    const antes = structuredClone([aMao.months, aMao.answers] as const);
    try {
      return await work(tx);
    } catch (error) {
      aMao.months.splice(0, Infinity, ...antes[0]);
      aMao.answers.splice(0, Infinity, ...antes[1]);
      throw error;
    }
  }) };
};

/** Uma execução da rotina de cobrança no dia informado. */
async function rotina(hoje: string, gates?: ReleaseGates) {
  const audit = async (event: AuditEvent) => { trilha.push(event); };
  const job = new RecurringBillingJob<unknown>({
    store: contratos() as never, locks: inMemoryAdjustmentLocks as never, sales: salesServiceBillingPort(vendas(hoje, gates) as never, audit) as never, notices: avisos,
    handCharges: aMao, runs: new InMemoryBillingRuns(),
    parties: new InMemoryBillingParties(), indexRates: () => ({ accumulated12m: async () => ({ missing: ['2027-11'] }) }), companies: { list: async () => [SCOPE] }, lease, audit,
  });
  return (await job.run({ now: em(hoje) })).companies[0]!;
}

async function contrato(extra: Partial<ContractInput> = {}): Promise<RecurringContract> {
  numero += 1;
  return h.contracts.transaction((tx) => h.contracts.create(tx, SCOPE, {
    number: numero, partyId: h.cliente.id, status: 'ativo', ownerId: DONO,
    items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: null, nextBillingDate: '2027-03-10', activatedAt: '2027-02-01T12:00:00.000Z', ...extra,
  }, DONO));
}

/** O que foi cobrado em cada competência, conferido nas quatro pontas: cobrança, venda, parcela e título. */
async function cobrado(contractId: string): Promise<Array<[string, number]>> {
  const rows = [...await h.contracts.listBillings(SCOPE, contractId)].sort((a, b) => a.competence.localeCompare(b.competence));
  return Promise.all(rows.map(async (row) => {
    const sale = (await h.salesRepository.get(SCOPE, row.salesDocumentId!))!;
    expect(sale.totals.totalCents).toBe(row.amountCents);
    expect(sale.installments.map((item) => [item.dueDate, item.amountCents])).toEqual([[row.dueDate, row.amountCents]]);
    expect((await titulos.statusForSale(SCOPE, sale.id)).map((item) => item.amountCents)).toEqual([row.amountCents]);
    return [row.competence, row.amountCents] as [string, number];
  }));
}
async function composicao(contractId: string, competence: string) {
  const row = (await h.contracts.listBillings(SCOPE, contractId)).find((item) => item.competence === competence)!;
  return { id: `${contractId}:${row.id}`, split: composicoes.rows.get(`contrato_ciclo:${contractId}:${row.id}`) };
}

const contexto = (): ContractsContext => ({ scope: SCOPE, actorId: DONO, audit: async (event) => { trilha.push(event); }, authorize: () => undefined });
const cadastro = (hoje: string, gates?: ReleaseGates) => new ContractsService<unknown>({
  store: contratos() as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getSalesperson: async () => null } as never },
  indexProjection: { latestAccumulated12m: async () => null }, today: () => hoje, now: () => em(hoje), charges: salesServiceChargePort(vendas(hoje, gates), h.salesRepository),
});
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }) => error);

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  titulos = new RecordingReceivablesPort(SCOPE);
  avisos = new InMemoryContractNotices();
  trilha = [];
  aMao = new InMemoryHandCharges();
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
});

describe('a cobrança do contrato é o valor da nota do ciclo', () => {
  it('V10 e V23: preço com imposto dentro cobra 1.500,00 dos dois lados da virada; só 2027 tem a conta gravada', async () => {
    const { id } = await contrato({ nextBillingDate: '2027-02-10' });
    await rotina('2027-02-10');
    expect(composicoes.recorded).toBe(0);
    await rotina('2027-03-10');
    expect(await cobrado(id)).toEqual([['2027-02', 150_000], ['2027-03', 150_000]]);
    const marco = await composicao(id, '2027-03');
    expect(marco.split).toMatchObject({ mode: 'inclui', netCents: 136_394, cbsCents: 13_476, ibsCents: 130, payableCents: 150_000 });
    expect((await composicao(id, '2027-02')).split).toBeUndefined();
    const nota = await createContractOriginReader(fontes(), { enrichers: [] }).read(null as never, SCOPE, { kind: 'contrato_ciclo', id: marco.id }, h.actor());
    expect(nota.payload.origin).toMatchObject({ totalCents: 150_000, price: { recorded: { payableCents: 150_000 } } });
    expect(avisos.notices).toEqual([]);
  });

  it('V11: preço sem imposto soma CBS e IBS na cobrança, na venda, na parcela e no título', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    await rotina('2027-03-10');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
    expect((await composicao(id, '2027-03')).split).toMatchObject({ mode: 'sem', netCents: 150_000, payableCents: 164_962 });
    expect(trilha.find((event) => event.action === 'contract.billing.generate')?.after).toMatchObject({ amountCents: 164_962, agreedCents: 150_000, taxesOnTopCents: 14_962 });
  });

  it.each([['inclui', 159_750], ['sem', 175_685]] as const)('reajuste de 6,5%% sobre o combinado, preço "%s"', async (priceTaxMode, total) => {
    const { id } = await contrato({ ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}), adjustment: { mode: 'percentual_fixo', percentBp: 650, month: 3 },
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-03-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 }, billingsGenerated: 12 });
    await rotina('2027-02-23');
    const aviso = avisos.notices.find((item) => item.kind === 'reajuste_proposto')!;
    expect(aviso.message).toMatch(/de R\$\s1\.500,00 para R\$\s1\.597,50/u);
    expect(aviso.message.includes('mais CBS e IBS')).toBe(priceTaxMode === 'sem');
    await rotina('2027-03-10');
    expect(await cobrado(id)).toEqual([['2027-03', total]]);
    expect((await h.contracts.get(SCOPE, id))!.items[0]!.unitPriceCents).toBe(159_750);
  });

  it('a data do fato é a competência, não o dia em que a rotina rodou', async () => {
    const adiantado = await contrato({ priceTaxMode: 'sem', billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 20, installmentsPerBilling: 1 } });
    await rotina('2027-02-28');
    expect(await cobrado(adiantado.id)).toEqual([['2027-03', 164_962]]);
    const atrasado = await contrato({ priceTaxMode: 'sem', nextBillingDate: '2027-02-10' });
    await rotina('2027-03-05');
    expect(await cobrado(atrasado.id)).toEqual([['2027-02', 150_000]]);
  });

  it('vale o modo do contrato, não o da empresa', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, DONO));
    const { id } = await contrato();
    await rotina('2027-03-10');
    expect(await cobrado(id)).toEqual([['2027-03', 150_000]]);
  });
});

describe('nota travada ou imposto que não dá para calcular', () => {
  it('imposto dentro: cobra, avisa o responsável uma vez e registra que a nota não sai; rodar de novo não duplica', async () => {
    const { id } = await contrato();
    await rotina('2027-03-10', productionReleaseGates);
    await rotina('2027-03-10', productionReleaseGates);
    expect(await cobrado(id)).toEqual([['2027-03', 150_000]]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'nota_travada', contractId: id, competence: '2027-03', ownerId: DONO })]);
    expect(avisos.notices[0]!.message).toMatch(/foi gerada.*R\$\s1\.500,00.*não vai sair pelo DZ23.*O que fazer/su);
    expect(trilha.filter((event) => event.action === 'sales.fiscal_block.acknowledge')).toEqual([expect.objectContaining({ actorId: 'system:contratos', actorKind: 'system' })]);
  });

  it('imposto por fora com a nota travada: não cobra, avisa uma vez, e cobra quando a nota liberar', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    expect(await rotina('2027-03-10', productionReleaseGates)).toMatchObject({ generated: 0, failures: 1, errors: [expect.objectContaining({ code: 'SALES_FISCAL_NOT_READY' })] });
    await rotina('2027-03-10', productionReleaseGates);
    expect(await cobrado(id)).toEqual([]);
    expect(composicoes.recorded).toBe(0);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'SALES_FISCAL_NOT_READY', message: expect.stringMatching(/não foi gerada porque.*O que fazer/su) })]);
    await rotina('2027-03-12');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
  });

  it.each(['inclui', 'sem'] as const)('antes do início da cobrança, preço "%s": a nota travada não segura janeiro nem fevereiro, e o valor é o combinado', async (priceTaxMode) => {
    const { id } = await contrato({ ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}), nextBillingDate: '2027-01-10',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 } });
    await rotina('2027-01-10', productionReleaseGates);
    await rotina('2027-02-10', productionReleaseGates);
    expect(await cobrado(id)).toEqual([['2027-01', 150_000], ['2027-02', 150_000]]);
    expect(composicoes.recorded).toBe(0);
    expect(avisos.notices.map((aviso) => aviso.kind)).toEqual(['nota_travada', 'nota_travada']);
  });

  it.each(['inclui', 'sem'] as const)('P9: cliente órgão público, preço "%s": antes do início da CBS cobra e avisa da nota; depois não cobra, avisa uma vez e cobra com o cadastro corrigido', async (priceTaxMode) => {
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'estado' }, DONO);
    const { id } = await contrato({ ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}), nextBillingDate: '2027-02-10' });
    await rotina('2027-02-10');
    expect(await cobrado(id)).toEqual([['2027-02', 150_000]]);
    expect(await rotina('2027-03-10')).toMatchObject({ generated: 0, errors: [expect.objectContaining({ code: 'PUBLIC_BUYER_UNSUPPORTED' })] });
    await rotina('2027-03-10');
    expect(await cobrado(id)).toEqual([['2027-02', 150_000]]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'nota_travada', competence: '2027-02' }), expect.objectContaining({ kind: 'cobranca_falhou', code: 'PUBLIC_BUYER_UNSUPPORTED', message: expect.stringMatching(/porque o cliente do contrato é órgão público.*O que fazer/su) })]);
    // Quem abre o contrato também lê o motivo.
    expect((await cadastro('2027-03-10').detail(SCOPE, (await h.contracts.get(SCOPE, id))!)).nextCharge).toMatchObject({ totalCents: null, fiscalBlock: { reasons: [{ code: 'PUBLIC_BUYER_UNSUPPORTED', message: expect.stringContaining('órgão público') }] } });
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-03-12');
    expect((await cobrado(id)).at(-1)).toEqual(['2027-03', priceTaxMode === 'sem' ? 164_962 : 150_000]);
  });
  it('cliente que ninguém identificou: março e abril ficam à vista, um aviso por mês; respondido, saem os dois, cada um na sua competência e uma vez só', async () => {
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: null }, DONO);
    const { id } = await contrato();
    for (const dia of ['2027-03-10', '2027-03-10', '2027-03-20', '2027-04-10']) {
      expect(await rotina(dia)).toMatchObject({ generated: 0, errors: [expect.objectContaining({ contractId: id, competence: '2027-03', code: 'PUBLIC_BUYER_UNCONFIRMED' })] });
    }
    expect(await cobrado(id)).toEqual([]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'PUBLIC_BUYER_UNCONFIRMED', competence: '2027-03', message: expect.stringMatching(/não diz se ele é particular ou órgão público.*tipo de comprador/su) })]);
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    expect(await rotina('2027-04-11')).toMatchObject({ generated: 2, errors: [] });
    expect(await rotina('2027-04-11')).toMatchObject({ generated: 0, errors: [] });
    expect(await cobrado(id)).toEqual([['2027-03', 150_000], ['2027-04', 150_000]]);
    for (const mes of ['2027-03', '2027-04']) expect((await composicao(id, mes)).split).toMatchObject({ mode: 'inclui', payableCents: 150_000 });
    expect(avisos.notices.map((item) => item.kind)).toEqual(['cobranca_falhou']);
  });

  it('imposto por fora sem regra para calcular: não cobra e diz o que falta', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    h.context.state.operations.delete(NFSE_RULE);
    expect(await rotina('2027-03-10')).toMatchObject({ generated: 0, errors: [expect.objectContaining({ code: 'SALES_TAX_UNKNOWN' })] });
    expect(await cobrado(id)).toEqual([]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'SALES_TAX_UNKNOWN' })]);
  });
});

describe('R-R27-B6-06: a cobrança que esperou a resposta não nasce vencida', () => {
  const vencimentos = async (id: string) => [...await h.contracts.listBillings(SCOPE, id)].map((row) => [row.competence, row.dueDate]).sort();
  const responder = (buyerType: 'particular' | null) => h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType }, DONO);
  const comPrazo = (generateDaysBefore: number) => contrato({ billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore, installmentsPerBilling: 1 } });

  it.each([
    ['1 dia depois, sem antecedência', 0, '2027-03-11', [['2027-03', '2027-03-11']]],
    ['1 dia depois, com 5 dias de prazo', 5, '2027-03-11', [['2027-03', '2027-03-16']]],
    ['antes do vencimento, mas com menos prazo que o do contrato', 5, '2027-03-08', [['2027-03', '2027-03-13']]],
    ['no dia certo de cobrar', 5, '2027-03-05', [['2027-03', '2027-03-10']]],
    ['40 dias depois: março e abril esperaram', 5, '2027-04-19', [['2027-03', '2027-04-24'], ['2027-04', '2027-04-24']]],
  ])('resposta %s', async (_caso, prazo, dia, esperado) => {
    await responder(null);
    const { id } = await comPrazo(prazo);
    expect((await rotina(prazo === 0 ? '2027-03-10' : '2027-03-05')).errors).toEqual([expect.objectContaining({ code: 'PUBLIC_BUYER_UNCONFIRMED' })]);
    await responder('particular');
    expect(await rotina(dia)).toMatchObject({ errors: [] });
    // `cobrado` confere a parcela da venda com o vencimento da cobrança.
    await cobrado(id);
    expect(await vencimentos(id)).toEqual(esperado);
    // O contrato continua no calendário dele.
    expect((await h.contracts.get(SCOPE, id))!.nextBillingDate).toBe(esperado.length === 1 ? '2027-04-10' : '2027-05-10');
  });

  it('a tarefa diz o vencimento antes da resposta, e a data acompanha os dias; cobrança atrasada por outro motivo não muda de vencimento', async () => {
    await responder(null);
    await comPrazo(5);
    await rotina('2027-03-05');
    expect(avisos.notices[0]!.message).toContain('Respondendo hoje (05/03/2027), a cobrança sairá com vencimento em 10/03/2027');
    await rotina('2027-03-20');
    expect(avisos.notices).toHaveLength(1);
    expect(avisos.notices[0]!.message).toMatch(/Respondendo hoje \(20\/03\/2027\), a cobrança sairá com vencimento em 25\/03\/2027.*10\/03\/2027.*sem multa nem juros/su);
    await responder('particular');
    const outro = await contrato();
    await rotina('2027-03-20');
    expect(await vencimentos(outro.id)).toEqual([['2027-03', '2027-03-10']]);
    expect(avisos.notices[0]!.message).toContain('saiu em 20/03/2027, com vencimento em 25/03/2027');
  });
});

describe('a cobrança que esperou o próprio DZ23', () => {
  const comPrazo = (extra: Partial<ContractInput> = {}) => contrato({ priceTaxMode: 'sem', billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 }, ...extra });
  const vencimentos = async (id: string) => [...await h.contracts.listBillings(SCOPE, id)].map((row) => [row.competence, row.dueDate]).sort();

  it('só conta quando nenhum motivo é da empresa', () => {
    const trava = { code: 'FISCAL_RELEASE_BLOCKED' };
    expect([isOurDelay('FISCAL_RULES_OUTDATED', []), isOurDelay('SALES_FISCAL_NOT_READY', [trava, trava])]).toEqual([true, true]);
    expect([isOurDelay('SALES_FISCAL_NOT_READY', []), isOurDelay('SALES_FISCAL_NOT_READY', [trava, { code: 'FISCAL_IPI_FRAMEWORK_MISSING' }]), isOurDelay('CREDIT_LIMIT_EXCEEDED', [trava])]).toEqual([false, false, false]);
  });

  it.each([
    ['depois do vencimento', '2027-03-20', [['2027-03', '2027-03-25']]],
    ['com menos prazo que o do contrato', '2027-03-08', [['2027-03', '2027-03-13']]],
    ['um mês depois: março e abril esperaram', '2027-04-19', [['2027-03', '2027-04-24'], ['2027-04', '2027-04-24']]],
  ])('sai %s com vencimento novo e a competência original; a tarefa fecha com a ligação para a venda', async (_caso, dia, esperado) => {
    const { id } = await comPrazo();
    await rotina('2027-03-05', productionReleaseGates);
    expect(avisos.notices[0]!.message).toContain('Saindo hoje (05/03/2027), vence em 10/03/2027, sem multa nem juros');
    await rotina('2027-03-07', productionReleaseGates);
    expect(avisos.notices).toHaveLength(1);
    expect(avisos.notices[0]!.message).toContain('Saindo hoje (07/03/2027), vence em 12/03/2027');
    expect(avisos.notices[0]!.status).toBeUndefined();
    expect(await rotina(dia)).toMatchObject({ errors: [] });
    await cobrado(id);
    expect(await vencimentos(id)).toEqual(esperado);
    const marco = (await h.contracts.listBillings(SCOPE, id)).find((row) => row.competence === '2027-03')!;
    expect(avisos.notices[0]).toMatchObject({ status: 'completed', releasedOn: dia, charge: { kind: 'venda', id: marco.salesDocumentId }, message: expect.stringContaining('Resolvido: a cobrança saiu em') });
    expect(avisos.notices[0]!.message).not.toContain('Você não precisa cobrar por fora');
  });

  it('atraso por falta de cadastro: o vencimento é o original, e a tarefa fecha do mesmo jeito', async () => {
    const { id } = await comPrazo();
    const regra = h.context.state.operations.get(NFSE_RULE)!;
    h.context.state.operations.delete(NFSE_RULE);
    await rotina('2027-03-05');
    h.context.state.operations.set(NFSE_RULE, regra);
    await rotina('2027-03-20');
    expect(await vencimentos(id)).toEqual([['2027-03', '2027-03-10']]);
    expect(avisos.notices).toEqual([expect.objectContaining({ code: 'SALES_TAX_UNKNOWN', status: 'completed', message: expect.stringMatching(/não foi gerada porque.*Resolvido: a cobrança saiu em 20\/03\/2027/su) })]);
  });

  it('dois motivos no mesmo mês: as duas tarefas fecham', async () => {
    const { id } = await comPrazo();
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: null }, DONO);
    await rotina('2027-03-05', productionReleaseGates);
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-03-06', productionReleaseGates);
    await rotina('2027-03-20');
    expect(await vencimentos(id)).toEqual([['2027-03', '2027-03-25']]);
    expect(avisos.notices.map(({ code, status }) => [code, status])).toEqual([['PUBLIC_BUYER_UNCONFIRMED', 'completed'], ['SALES_FISCAL_NOT_READY', 'completed']]);
  });

  const feita = (extra: Partial<InMemoryHandCharges['made'][number]> = {}) => { aMao.made.push({ kind: 'venda', id: 'venda-SINTETICO', number: 77, amountCents: 150_000, date: '2027-03-08', ...extra }); };
  const responder = (hoje: string, id: string, thisMonth: boolean, charge = aMao.made[0]!, competence = '2027-03') =>
    answerHandCharge<unknown>({ store: contratos() as never, locks: inMemoryAdjustmentLocks as never, notices: avisos, handCharges: aMao, now: () => em(hoje) }, contexto(), id, { competence, charge: { kind: charge.kind, id: charge.id }, thisMonth });
  const perguntado = async (extra: Parameters<typeof comPrazo>[0] = {}, cobranca: Parameters<typeof feita>[0] = {}) => {
    const { id } = await comPrazo(extra);
    await rotina('2027-03-05', productionReleaseGates);
    feita(cobranca);
    expect(await rotina('2027-03-20')).toMatchObject({ generated: 0, failures: 0, errors: [{ contractId: id, competence: '2027-03', code: 'HAND_CHARGE_UNANSWERED' }] });
    return id;
  };
  /** O mesmo mês parado, com o imposto dentro do preço: a falta de regra da nota não segura, então quem para é o comprador sem identificação. */
  const duvidaInclui = async () => {
    const { id } = await comPrazo({ priceTaxMode: 'inclui' });
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: null }, DONO);
    await rotina('2027-03-05');
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    feita();
    expect(await rotina('2027-03-20')).toMatchObject({ generated: 0, errors: [{ contractId: id, competence: '2027-03', code: 'HAND_CHARGE_UNANSWERED' }] });
    return id;
  };
  const tarefa = () => avisos.notices.find((item) => item.kind === 'cobranca_falhou')!;

  it.each([['o combinado', 150_000], ['o total com imposto', 164_962]] as const)('cobrança à mão de %s: o mês não fecha sozinho, e a tarefa pergunta mostrando a venda', async (_caso, amountCents) => {
    const id = await perguntado({}, { amountCents });
    expect(await cobrado(id)).toEqual([]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-04-10', billingsGenerated: 1, status: 'ativo' });
    expect(tarefa()).toMatchObject({ status: 'open', question: { kind: 'venda', id: 'venda-SINTETICO', number: 77, amountCents, date: '2027-03-08' },
      message: expect.stringMatching(/É a cobrança deste mês\?.*venda nº 77 de R\$.*de 08\/03\/2027.*não cobra março\/2027 enquanto você não responder/su) });
    expect(tarefa().message).not.toContain('Você não precisa cobrar por fora');
    // Sem resposta, continua em aberto, e a pergunta aparece uma vez só.
    await rotina('2027-03-28');
    expect(await cobrado(id)).toEqual([]);
    expect(tarefa().message.match(/É a cobrança deste mês/gu)).toHaveLength(1);
  });

  it('"é a cobrança deste mês": o contrato segue para abril, a tarefa fecha com a ligação e a resposta fica na trilha com quem respondeu', async () => {
    const id = await perguntado();
    expect(await responder('2027-03-20', id, true)).toEqual({ contractId: id, competence: '2027-03', thisMonth: true, nextBillingDate: '2027-04-10' });
    expect(tarefa()).toMatchObject({ status: 'completed', charge: { kind: 'venda', id: 'venda-SINTETICO' }, message: expect.stringMatching(/a venda nº 77, feita à mão, vale como a cobrança de março/u) });
    expect(tarefa()).not.toHaveProperty('question');
    expect(trilha.filter((event) => event.action === 'contract.billing.by_hand')).toEqual([expect.objectContaining({ recordId: id, after: expect.objectContaining({ competence: '2027-03', charge: { kind: 'venda', id: 'venda-SINTETICO' }, nextBillingDate: '2027-04-10' }) })]);
    await rotina('2027-04-05');
    expect(await cobrado(id)).toEqual([['2027-04', 164_962]]);
    expect(await erro(responder('2027-04-05', id, true))).toMatchObject({ code: 'CONTRACT_CHARGE_NOT_WAITING', statusCode: 409 });
  });

  it('"é outra coisa": o contrato cobra março na rotina seguinte, sem perguntar de novo por ela', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, false);
    expect(tarefa()).toMatchObject({ status: 'open', message: expect.stringMatching(/Respondido em 20\/03\/2027: a venda nº 77, feita à mão, é outra coisa/u) });
    expect(trilha.at(-1)).toMatchObject({ action: 'contract.billing.hand_charge_refused', recordId: id, after: { competence: '2027-03', charge: { kind: 'venda', id: 'venda-SINTETICO' } } });
    await rotina('2027-03-21');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
    expect(tarefa()).toMatchObject({ status: 'completed', message: expect.stringMatching(/Resolvido: a cobrança saiu em 21\/03\/2027/u) });
  });

  const doMes = (competence: string) => avisos.notices.filter((item) => item.kind === 'cobranca_falhou' && item.competence === competence);

  it('sem resposta por três meses: abril, maio e junho são cobrados uma vez cada; março espera com um aviso por mês, e uma resposta fecha todos', async () => {
    const id = await perguntado();
    for (const dia of ['2027-03-28', '2027-04-05', '2027-04-06', '2027-05-05', '2027-05-05', '2027-06-07']) expect(await rotina(dia)).toMatchObject({ failures: 0, errors: [{ contractId: id, competence: '2027-03', code: 'HAND_CHARGE_UNANSWERED' }] });
    expect(await cobrado(id)).toEqual([['2027-04', 164_962], ['2027-05', 164_962], ['2027-06', 164_962]]);
    expect(await vencimentos(id)).toEqual([['2027-04', '2027-04-10'], ['2027-05', '2027-05-10'], ['2027-06', '2027-06-10']]);
    expect(doMes('2027-03').map(({ code, ownerId, status, question }) => [code, ownerId, status, question?.id])).toEqual(['SALES_FISCAL_NOT_READY', 'HAND_CHARGE_UNANSWERED:2027-04', 'HAND_CHARGE_UNANSWERED:2027-05', 'HAND_CHARGE_UNANSWERED:2027-06'].map((code) => [code, DONO, 'open', 'venda-SINTETICO']));
    expect(doMes('2027-03')[1]!.message).toMatch(/Em 05\/04\/2027, a cobrança de março\/2027 do contrato nº \d+ continua parada.*É a cobrança deste mês\?/su);
    expect(await responder('2027-06-08', id, true)).toMatchObject({ nextBillingDate: '2027-07-10' });
    expect(doMes('2027-03').map(({ status, charge }) => [status, charge?.id])).toEqual(Array.from({ length: 4 }, () => ['completed', 'venda-SINTETICO']));
    expect(await rotina('2027-06-09')).toMatchObject({ generated: 0, errors: [] });
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-07-10', billingsGenerated: 4 });
    expect(trilha.filter((event) => event.action === 'contract.billing.hold')).toEqual([expect.objectContaining({ recordId: id, actorId: 'system:contratos', after: expect.objectContaining({ competence: '2027-03', nextBillingDate: '2027-04-10' }) })]);
  });

  it('"é outra coisa" dois meses depois: março sai pelo preço de março, com vencimento novo, e abril e maio não saem de novo', async () => {
    const id = await perguntado();
    await rotina('2027-04-05');
    // Um reajuste entra depois do mês em dúvida.
    await h.contracts.transaction(async (tx) => {
      await h.contracts.insertAdjustmentOnce(tx, SCOPE, { contractId: id, competence: '2027-05', mode: 'percentual_fixo', beforeCents: 150_000, afterCents: 300_000, accumulatedPercent: '100', status: 'aplicado', notifiedAt: '2027-04-15T12:00:00.000Z' }, DONO);
      await h.contracts.update(tx, SCOPE, id, { items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 300_000 }] }, DONO);
    });
    await rotina('2027-05-05');
    await responder('2027-05-06', id, false);
    expect(await rotina('2027-05-07')).toMatchObject({ generated: 1, errors: [] });
    expect(await rotina('2027-05-07')).toMatchObject({ generated: 0, errors: [] });
    expect(await cobrado(id)).toEqual([['2027-03', 164_962], ['2027-04', 164_962], ['2027-05', 329_924]]);
    expect((await vencimentos(id))[0]).toEqual(['2027-03', '2027-05-12']);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-06-10', billingsGenerated: 3 });
    expect(doMes('2027-03').map(({ status }) => status)).toEqual(['completed', 'completed', 'completed']);
  });

  /** A edição de verdade, pelo cadastro, com a confirmação do total que a tela pede. */
  const editar = async (dia: string, id: string, mudanca: { unitPriceCents?: number; priceTaxMode?: 'inclui' | 'sem'; discount?: { type: 'percentual'; value: number } }) => {
    const { unitPriceCents, ...resto } = mudanca;
    const { version } = (await h.contracts.get(SCOPE, id))!;
    const pedido = { ...resto, version, ...(unitPriceCents === undefined ? {} : { items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents }] }) };
    const recusa = await erro(cadastro(dia).update(contexto(), id, pedido));
    await cadastro(dia).update(contexto(), id, { ...pedido, expectedTotalCents: recusa.details!['totalCents'] as number });
  };

  it.each([
    ['o valor', { unitPriceCents: 300_000 }, 329_924],
    ['o modo do preço', { priceTaxMode: 'inclui' as const }, 150_000],
    ['o desconto', { discount: { type: 'percentual' as const, value: 1_000 } }, 148_466],
    ['o valor e o modo', { unitPriceCents: 300_000, priceTaxMode: 'inclui' as const }, 299_999],
  ])('mudar %s pelo cadastro depois da dúvida vale de maio em diante: março sai pelo que estava guardado', async (_caso, mudanca, maio) => {
    const id = await perguntado();
    await rotina('2027-04-05');
    await editar('2027-04-20', id, mudanca);
    await responder('2027-04-21', id, false);
    await rotina('2027-04-22');
    await rotina('2027-05-05');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962], ['2027-04', 164_962], ['2027-05', maio]]);
    expect((await composicao(id, '2027-03')).split).toMatchObject({ mode: 'sem', netCents: 150_000, payableCents: 164_962 });
  });

  it('o contrário também: parado com imposto no preço, março continua em 1.500,00 depois que o contrato passa a somar o imposto', async () => {
    const id = await duvidaInclui();
    await editar('2027-03-25', id, { priceTaxMode: 'sem' });
    await responder('2027-03-26', id, false);
    await rotina('2027-03-27');
    await rotina('2027-04-05');
    expect(await cobrado(id)).toEqual([['2027-03', 150_000], ['2027-04', 164_962]]);
  });

  it('respondido "é a cobrança", mudado o preço e cancelada a venda: março reabre pelo valor guardado e o contrato não volta de data', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, true);
    await rotina('2027-04-05');
    await editar('2027-04-20', id, { unitPriceCents: 300_000, priceTaxMode: 'inclui' });
    aMao.made[0]!.cancelled = true;
    await rotina('2027-04-21');
    await rotina('2027-04-22');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962], ['2027-04', 164_962]]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
  });

  it('a dúvida na última cobrança: o contrato encerra, a resposta ainda vale e a última sai', async () => {
    const id = await perguntado({ billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'n_vezes', count: 1 }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 } });
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ status: 'encerrado', endedOn: '2027-03-10' });
    await responder('2027-03-20', id, false);
    const encerramentos = () => trilha.filter((event) => event.action === 'contract.end').length;
    const antes = encerramentos();
    // O encerramento é contado quando o contrato anda, não de novo quando o mês parado sai.
    expect(await rotina('2027-03-21')).toMatchObject({ generated: 1, ended: 0 });
    expect(encerramentos()).toBe(antes);
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ status: 'encerrado', billingsGenerated: 1 });
  });

  it('a venda em dúvida é cancelada antes da resposta: o mês sai sozinho', async () => {
    const id = await perguntado();
    aMao.made[0]!.cancelled = true;
    await rotina('2027-04-06');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962], ['2027-04', 164_962]]);
    expect(tarefa()).toMatchObject({ status: 'completed' });
    expect(await erro(responder('2027-04-06', id, false))).toMatchObject({ code: 'CONTRACT_CHARGE_NOT_WAITING' });
  });

  it('contrato suspenso: o mês em dúvida não é cobrado enquanto ele não volta; encerrado antes do vencimento do mês, a tarefa diz que não cobra', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, false);
    await cadastro('2027-03-21').suspend(contexto(), id);
    await rotina('2027-03-22');
    expect(await cobrado(id)).toEqual([]);
    await cadastro('2027-03-23').end(contexto(), id, { date: '2027-03-01' });
    await rotina('2027-03-24');
    await rotina('2027-03-25');
    expect(await cobrado(id)).toEqual([]);
    expect(doMes('2027-03').map(({ status }) => status)).toEqual(['open']);
    expect(trilha.filter((event) => event.action === 'contract.billing.hold_dropped')).toEqual([expect.objectContaining({ recordId: id, actorId: 'system:contratos', after: { competence: '2027-03' } })]);
    expect(tarefa()).toMatchObject({ status: 'open', message: expect.stringMatching(/encerrado antes de 10\/03\/2027 e não cobra março\/2027\. Se esse mês deve ser cobrado, faça uma venda/u) });
  });

  it('um mês reabre com outro em dúvida: a mesma venda pergunta pelos dois, cada mês espera uma vez, e a resposta de um libera o outro', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, true);
    await rotina('2027-04-05', productionReleaseGates);
    feita({ id: 'venda-abril', number: 78 });
    await rotina('2027-04-06');
    aMao.made[0]!.cancelled = true;
    expect(await rotina('2027-04-07')).toMatchObject({ errors: ['2027-03', '2027-04'].map((competence) => ({ contractId: id, competence, code: 'HAND_CHARGE_UNANSWERED' })) });
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
    await responder('2027-04-07', id, true, aMao.made[1]!, '2027-04');
    expect(await rotina('2027-04-08')).toMatchObject({ generated: 1, errors: [] });
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
  });

  it('a espera do DZ23 segurou dois meses e um ficou em dúvida: o outro sai sem nascer vencido', async () => {
    const { id } = await comPrazo();
    await rotina('2027-03-05', productionReleaseGates);
    feita();
    await rotina('2027-04-19');
    expect(await vencimentos(id)).toEqual([['2027-04', '2027-04-24']]);
  });

  it('a mesma venda vale por um contrato só: o outro cobra o mês dele', async () => {
    const [um, dois] = [await comPrazo(), await comPrazo()];
    await rotina('2027-03-05', productionReleaseGates);
    feita();
    await rotina('2027-03-20');
    await responder('2027-03-20', um.id, true);
    expect(await erro(responder('2027-03-20', dois.id, true))).toMatchObject({ code: 'CONTRACT_HAND_CHARGE_UNAVAILABLE', statusCode: 409 });
    await rotina('2027-03-21');
    expect([await cobrado(um.id), await cobrado(dois.id)]).toEqual([[], [['2027-03', 164_962]]]);
  });

  it('venda ligada e depois cancelada: o mês reabre, é cobrado sem nascer vencido, e abril não é cobrado de novo', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, true);
    await rotina('2027-04-05');
    aMao.made[0]!.cancelled = true;
    await rotina('2027-04-06', productionReleaseGates);
    expect(tarefa()).toMatchObject({ status: 'open', message: expect.stringMatching(/Em 06\/04\/2027, a venda nº 77, feita à mão, foi cancelada, e março\/2027 voltou a ficar em aberto/u) });
    expect(tarefa()).not.toHaveProperty('charge');
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
    expect(trilha.filter((event) => event.action === 'contract.billing.hand_charge_cancelled')).toEqual([expect.objectContaining({ recordId: id, actorId: 'system:contratos', before: { nextBillingDate: '2027-05-10' }, after: expect.objectContaining({ competence: '2027-03', nextBillingDate: '2027-05-10' }) })]);
    await rotina('2027-04-07');
    await rotina('2027-04-08');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962], ['2027-04', 164_962]]);
    expect(await vencimentos(id)).toEqual([['2027-03', '2027-04-12'], ['2027-04', '2027-04-10']]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
  });

  it('com março e abril cobrados à mão, cancelar a de março cobra só março', async () => {
    const id = await perguntado();
    await responder('2027-03-20', id, true);
    await rotina('2027-04-05', productionReleaseGates);
    feita({ id: 'venda-abril', number: 78 });
    await rotina('2027-04-06');
    await responder('2027-04-06', id, true, aMao.made[1]!, '2027-04');
    aMao.made[0]!.cancelled = true;
    await rotina('2027-04-07');
    expect(await cobrado(id)).toEqual([['2027-03', 164_962]]);
    expect(await h.contracts.get(SCOPE, id)).toMatchObject({ nextBillingDate: '2027-05-10', billingsGenerated: 2 });
  });

  it('contrato encerrado quando a venda é cancelada: a tarefa reabre e diz que ele não cobra sozinho', async () => {
    const id = await perguntado({ billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'n_vezes', count: 1 }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 } });
    expect(await responder('2027-03-20', id, true)).toMatchObject({ nextBillingDate: null });
    aMao.made[0]!.cancelled = true;
    await rotina('2027-03-21');
    expect(await cobrado(id)).toEqual([]);
    expect(tarefa()).toMatchObject({ status: 'open', message: expect.stringContaining('O contrato não está ativo e não cobra sozinho') });
  });

  it('a venda que traz o próprio contrato fecha o mês sem pergunta', async () => {
    const { id } = await comPrazo();
    await rotina('2027-03-05', productionReleaseGates);
    feita({ contractId: id });
    expect(await rotina('2027-03-20')).toMatchObject({ generated: 0, errors: [] });
    expect(tarefa()).toMatchObject({ status: 'completed', charge: { kind: 'venda', id: 'venda-SINTETICO' } });
    expect(trilha.filter((event) => event.action === 'contract.billing.by_hand')).toEqual([expect.objectContaining({ actorId: 'system:contratos' })]);
  });

  it('cobrado à mão no mês do reajuste: o reajuste fica para a próxima cobrança', async () => {
    const id = await perguntado({ adjustment: { mode: 'percentual_fixo', percentBp: 650, month: 3 }, billingsGenerated: 12,
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-03-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 } }, { kind: 'titulo', id: 'titulo-SINTETICO', number: undefined as never });
    await responder('2027-03-20', id, true);
    expect(tarefa()).toMatchObject({ charge: { kind: 'titulo', id: 'titulo-SINTETICO' }, message: expect.stringContaining('a conta a receber lançada à mão vale como a cobrança') });
    expect((await h.contracts.listAdjustments(SCOPE, id)).map((row) => [row.competence, row.status])).toEqual([['2027-03', 'adiado']]);
    expect((await h.contracts.get(SCOPE, id))!.items[0]!.unitPriceCents).toBe(150_000);
  });
});

describe('R-R27-B6-06: a pessoa escolhe o vencimento antes de responder', () => {
  const parado = async () => {
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: null }, DONO);
    const novo = await contrato({ billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 5, installmentsPerBilling: 1 } });
    await rotina('2027-03-20');
    return novo;
  };
  const escolher = (hoje: string, id: string, dueDate: string, competence = '2027-03', context = contexto()) =>
    chooseWaitedDueDate<unknown>({ store: contratos() as never, notices: avisos, now: () => em(hoje) }, context, id, { competence, dueDate });
  const vencimentos = async (id: string) => [...await h.contracts.listBillings(SCOPE, id)].map((row) => [row.competence, row.dueDate]).sort();

  it('a data escolhida vale para as que esperaram, fica na tarefa e na trilha; se ela também passar, volta o prazo do contrato', async () => {
    const { id } = await parado();
    expect(await escolher('2027-03-20', id, '2027-05-15')).toEqual({ contractId: id, competence: '2027-03', dueDate: '2027-05-15' });
    expect(trilha.at(-1)).toMatchObject({ action: 'contract.billing.due_date', recordId: id, before: { dueDate: '2027-03-10' }, after: { competence: '2027-03', dueDate: '2027-05-15' } });
    await rotina('2027-04-10');
    expect(avisos.notices[0]!.message).toContain('vencimento em 15/05/2027, a data escolhida');
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-04-11');
    await cobrado(id);
    expect(await vencimentos(id)).toEqual([['2027-03', '2027-05-15'], ['2027-04', '2027-05-15']]);
    // Encerrar em fevereiro não esbarra no vencimento de março: o mês cobrado é o que conta.
    expect((await cadastro('2027-04-12').end(contexto(), id, { date: '2027-04-12' })).status).toBe('encerrado');

    const outro = await parado();
    await escolher('2027-03-20', outro.id, '2027-03-22');
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-03-30');
    expect(await vencimentos(outro.id)).toEqual([['2027-03', '2027-04-04']]);
  });

  it('recusa data passada ou longe demais, competência que não espera, contrato de outra pessoa e cobrança que já saiu', async () => {
    const { id } = await parado();
    for (const data of ['2027-03-19', '2028-03-21']) expect(await erro(escolher('2027-03-20', id, data))).toMatchObject({ code: 'CONTRACT_DUE_DATE_INVALID', statusCode: 422 });
    expect(await erro(escolher('2027-03-20', id, '2027-04-20', '2027-04'))).toMatchObject({ code: 'CONTRACT_CHARGE_NOT_WAITING', statusCode: 409 });
    expect(await erro(escolher('2027-03-20', '00000000-0000-4000-8000-00000000ffff', '2027-04-20'))).toMatchObject({ code: 'CONTRACT_NOT_FOUND', statusCode: 404 });
    expect(await erro(escolher('2027-03-20', id, '2027-04-20', '2027-03', { ...contexto(), authorize: () => { throw Object.assign(new Error('x'), { code: 'CONTRACT_NOT_FOUND' }); } }))).toMatchObject({ code: 'CONTRACT_NOT_FOUND' });
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-03-21');
    expect(await erro(escolher('2027-03-21', id, '2027-04-20'))).toMatchObject({ code: 'CONTRACT_CHARGE_NOT_WAITING' });
    expect(await vencimentos(id)).toEqual([['2027-03', '2027-03-26']]);
  });

  it('o que a pessoa escreveu na tarefa fica quando a data muda', async () => {
    await parado();
    avisos.notices[0]!.message += ' Anotação SINTETICO.';
    await rotina('2027-03-25');
    expect(avisos.notices[0]!.message).toMatch(/vencimento em 30\/03\/2027.*Anotação SINTETICO\.$/su);
  });
});

describe('mudar o contrato para "mais impostos"', () => {
  it('pede para conferir o valor novo, vale da próxima cobrança e volta do mesmo jeito', async () => {
    const service = cadastro('2027-02-15');
    const antes = await contrato({ nextBillingDate: '2027-03-10', billingsGenerated: 1 });
    const pedido = { version: antes.version, priceTaxMode: 'sem' as const };
    const recusa = await erro(service.update(contexto(), antes.id, pedido));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', statusCode: 409, details: { competence: '2027-03', agreedCents: 150_000, taxesOnTopCents: 14_962, totalCents: 164_962 } });
    expect(recusa.message).toMatch(/R\$\s1\.500,00.*R\$\s149,62.*R\$\s1\.649,62/u);
    expect((await h.contracts.get(SCOPE, antes.id))!.version).toBe(antes.version);
    expect(await erro(service.update(contexto(), antes.id, { ...pedido, expectedTotalCents: 150_000 }))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED' });

    const depois = await service.update(contexto(), antes.id, { ...pedido, expectedTotalCents: 164_962 });
    expect(depois.priceTaxMode).toBe('sem');
    expect(trilha.at(-1)).toMatchObject({ action: 'contract.update', after: { priceTaxMode: 'sem', effectiveFromCompetence: '2027-03' } });
    // A prévia das próximas cobranças também diz o que soma por fora, sem mudar o preço combinado de cada uma.
    expect(await service.previewWithCharge(SCOPE, depois, 2)).toMatchObject({ items: [{ competence: '2027-03', amountCents: 150_000 }, { competence: '2027-04', amountCents: 150_000 }],
      nextCharge: { competence: '2027-03', taxesOnTopCents: 14_962, totalCents: 164_962 } });
    expect((await service.detail(SCOPE, depois)).nextCharge).toEqual({ competence: '2027-03', agreedCents: 150_000, taxesOnTopCents: 14_962, totalCents: 164_962, fiscalBlock: null });

    const volta = await service.update(contexto(), antes.id, { version: depois.version, priceTaxMode: 'inclui', expectedTotalCents: 150_000 });
    expect(volta).not.toHaveProperty('priceTaxMode');
    expect(await service.detail(SCOPE, volta)).not.toHaveProperty('nextCharge');
    expect(await service.previewWithCharge(SCOPE, volta, 2)).not.toHaveProperty('nextCharge');
  });

  it('exige a versão lida e recusa quando não dá para calcular o imposto', async () => {
    const atual = await contrato();
    expect(await erro(cadastro('2027-02-15').update(contexto(), atual.id, { priceTaxMode: 'sem', expectedTotalCents: 164_962 }))).toMatchObject({ code: 'CONTRACT_VERSION_REQUIRED' });
    h.context.state.operations.delete(NFSE_RULE);
    expect(await erro(cadastro('2027-02-15').update(contexto(), atual.id, { version: atual.version, priceTaxMode: 'sem' }))).toMatchObject({ code: 'SALES_TAX_UNKNOWN', statusCode: 422 });
  });

  it('o rascunho nasce com o modo da empresa e só ativa com o total conferido', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, DONO));
    const service = cadastro('2027-02-15');
    const rascunho = await service.create(contexto(), { idempotencyKey: 'chave-contrato-1', partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-20' } });
    expect(rascunho.priceTaxMode).toBe('sem');
    expect(await erro(service.activate(contexto(), rascunho.id))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { competence: '2027-03', totalCents: 164_962 } });
    expect((await service.activate(contexto(), rascunho.id, { expectedTotalCents: 164_962 })).status).toBe('ativo');
    const comum = await service.create(contexto(), { idempotencyKey: 'chave-contrato-2', partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }], priceTaxMode: 'inclui',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-20' } });
    expect(comum).not.toHaveProperty('priceTaxMode');
    expect((await service.activate(contexto(), comum.id)).status).toBe('ativo');
  });

  it('contrato que começa antes do início da cobrança: ativar mostra a primeira mensalidade com CBS e IBS, não a próxima', async () => {
    const service = cadastro('2027-01-15');
    const rascunho = await service.create(contexto(), { idempotencyKey: 'chave-contrato-janeiro', partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }], priceTaxMode: 'sem',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-20' } });
    expect(await erro(service.activate(contexto(), rascunho.id))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { competence: '2027-03', agreedCents: 150_000, totalCents: 164_962 } });
    const ativo = await service.activate(contexto(), rascunho.id, { expectedTotalCents: 164_962 });
    expect(ativo.nextBillingDate).toBe('2027-02-10');
  });

  it.each([['municipio', 'PUBLIC_BUYER_UNSUPPORTED'], [null, 'PUBLIC_BUYER_UNCONFIRMED']] as const)('contrato com imposto dentro para comprador "%s": não ativa, diz por quê, e o rascunho continua rascunho', async (buyerType, code) => {
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType }, DONO);
    const service = cadastro('2027-02-15');
    const criar = (chave: string, end: ContractInput['billing']['end']) => service.create(contexto(), { idempotencyKey: chave, partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-02-15', end } });
    const novo = await criar('chave-publico-1', { mode: 'sem_fim' });
    const recusa = await erro(service.activate(contexto(), novo.id));
    expect(recusa).toMatchObject({ code, statusCode: 422 });
    expect(recusa.message).toMatch(/cadastro do cliente/u);
    expect((await h.contracts.get(SCOPE, novo.id))!.status).toBe('rascunho');
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    expect((await service.activate(contexto(), novo.id)).status).toBe('ativo');
  });

  it('R-R27-B6-04: mensalidade de R$ 32,00 com imposto dentro e sem conta exata: ativar avisa R$ 31,99, e a rotina cobra isso', async () => {
    const service = cadastro('2027-02-15');
    const mensal = (unitPriceCents: number) => service.create(contexto(), { idempotencyKey: `chave-contrato-${unitPriceCents}`, partyId: h.cliente.id,
      items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-03-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    const novo = await mensal(3_200);
    const recusa = await erro(service.activate(contexto(), novo.id));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', statusCode: 409, details: { competence: '2027-03', agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 } });
    expect(recusa.message).toMatch(/R\$\s32,00.*R\$\s31,99/u);
    expect(recusa.message).not.toMatch(/por fora/u);
    expect((await service.activate(contexto(), novo.id, { expectedTotalCents: 3_199 })).status).toBe('ativo');
    await rotina('2027-03-10');
    expect(await cobrado(novo.id)).toEqual([['2027-03', 3_199]]);
    // Preço com conta exata ativa sem pergunta; o ativo que passa a R$ 32,00 pergunta.
    const exato = await mensal(3_199);
    const ativo = await service.activate(contexto(), exato.id);
    const troca = { version: ativo.version, items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 3_200 }] };
    expect(await erro(service.update(contexto(), exato.id, troca))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { totalCents: 3_199 } });
    expect((await service.update(contexto(), exato.id, { ...troca, expectedTotalCents: 3_199 })).status).toBe('ativo');
  });

  it('com a nota travada, avisa que a cobrança ficaria parada', async () => {
    const atual = await contrato();
    const recusa = await erro(cadastro('2027-02-15', productionReleaseGates).update(contexto(), atual.id, { version: atual.version, priceTaxMode: 'sem' }));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { fiscalBlock: { reasons: [expect.objectContaining({ code: 'FISCAL_RELEASE_BLOCKED' })] } } });
    expect(recusa.message).toMatch(/não é gerada enquanto a nota não puder sair/u);
  });
});

describe('mudar a escolha da empresa não mexe no que já existe (REQ-R27-036)', () => {
  it.each([['inclui', 'sem', 150_000], ['sem', 'inclui', 164_962]] as const)('de "%s" para "%s": venda, orçamento e contrato relidos iguais; só o novo segue a escolha nova', async (de, para, total) => {
    const cadastroHoje = cadastro('2027-03-04');
    const escolher = (priceTaxMode: 'inclui' | 'sem') => h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode }, DONO));
    const comando = (kind: 'venda' | 'orcamento', chave: string, expectedTotalCents: number) => ({ kind, idempotencyKey: chave, expectedTotalCents, partyId: h.cliente.id, issueDate: '2027-03-04', items: [{ itemId: h.suporte.id, quantity: '1', unitPriceCents: 150_000 }] });
    const novoContrato = (chave: string) => cadastroHoje.create(contexto(), { idempotencyKey: chave, partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1', unitPriceCents: 150_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-03-10' } });
    const vendasHoje = vendas('2027-03-04');
    const modo = (valor: 'inclui' | 'sem') => (valor === 'sem' ? 'sem' : undefined);

    await escolher(de);
    const venda = await vendasHoje.create(h.salesContext(), comando('venda', 'venda-antes', total));
    const orcamento = await vendasHoje.create(h.salesContext(), comando('orcamento', 'orcamento-antes', total));
    const rascunho = await novoContrato('contrato-antes');
    const ativo = await cadastroHoje.activate(contexto(), rascunho.id, { expectedTotalCents: total });
    expect([venda.totals.totalCents, orcamento.totals.totalCents, venda.priceTaxMode, ativo.priceTaxMode]).toEqual([total, total, modo(de), modo(de)]);
    const ler = async () => structuredClone({ venda: await h.salesRepository.get(SCOPE, venda.id), orcamento: await h.salesRepository.get(SCOPE, orcamento.id), contrato: await h.contracts.get(SCOPE, ativo.id),
      titulos: await titulos.statusForSale(SCOPE, venda.id), composicoes: [...composicoes.rows.values()], proxima: (await cadastroHoje.detail(SCOPE, ativo)).nextCharge });
    const antes = await ler();

    await escolher(para);
    expect(await ler()).toEqual(antes);
    // O que já existia segue até o fim com o preço dele: o orçamento fecha e o contrato cobra pelo mesmo valor.
    expect((await vendasHoje.convert(h.salesContext(), orcamento.id, { to: 'venda', idempotencyKey: 'fecha' })).totals.totalCents).toBe(total);
    await rotina('2027-03-10');
    expect(await cobrado(ativo.id)).toEqual([['2027-03', total]]);
    // O novo segue a escolha nova.
    const nova = await vendasHoje.create(h.salesContext(), comando('venda', 'venda-depois', para === 'sem' ? 164_962 : 150_000));
    expect([nova.priceTaxMode, nova.totals.totalCents, (await novoContrato('contrato-depois')).priceTaxMode]).toEqual([modo(para), para === 'sem' ? 164_962 : 150_000, modo(para)]);
  });
});
