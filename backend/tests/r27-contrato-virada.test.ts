import { beforeEach, describe, expect, it } from 'vitest';

import { createContractOriginReader, createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { InMemoryContractNotices, inMemoryAdjustmentLocks } from '../api/src/recurring-contracts/adjustment.service.js';
import { InMemoryBillingParties, InMemoryBillingRuns, RecurringBillingJob, salesServiceBillingPort } from '../api/src/recurring-contracts/billing.job.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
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
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-01-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  return new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: titulos as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje,
    price: createSalePricePort<unknown>({ sources: fontes(), drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates }),
  });
}

const contratos = () => inMemoryContractsStore(h.contracts);

/** Uma execução da rotina de cobrança no dia informado. */
async function rotina(hoje: string, gates?: ReleaseGates) {
  const audit = async (event: AuditEvent) => { trilha.push(event); };
  const job = new RecurringBillingJob<unknown>({
    store: contratos() as never, locks: inMemoryAdjustmentLocks as never, sales: salesServiceBillingPort(vendas(hoje, gates) as never, audit) as never, notices: avisos, runs: new InMemoryBillingRuns(),
    parties: new InMemoryBillingParties(), indexRates: () => ({ accumulated12m: async () => ({ missing: ['2027-11'] }) }), companies: { list: async () => [SCOPE] }, lease, audit,
  });
  return (await job.run({ now: em(hoje) })).companies[0]!;
}

async function contrato(extra: Partial<ContractInput> = {}): Promise<RecurringContract> {
  numero += 1;
  return h.contracts.transaction((tx) => h.contracts.create(tx, SCOPE, {
    number: numero, partyId: h.cliente.id, status: 'ativo', ownerId: DONO,
    items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 150_000 }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 },
    adjustment: null, nextBillingDate: '2027-01-10', activatedAt: '2026-12-01T12:00:00.000Z', ...extra,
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
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
});

describe('a cobrança do contrato é o valor da nota do ciclo', () => {
  it('V10 e V23: preço com imposto dentro cobra 1.500,00 dos dois lados da virada; só 2027 tem a conta gravada', async () => {
    const { id } = await contrato({ nextBillingDate: '2026-12-10' });
    await rotina('2026-12-10');
    expect(composicoes.recorded).toBe(0);
    await rotina('2027-01-10');
    expect(await cobrado(id)).toEqual([['2026-12', 150_000], ['2027-01', 150_000]]);
    const janeiro = await composicao(id, '2027-01');
    expect(janeiro.split).toMatchObject({ mode: 'inclui', netCents: 136_394, cbsCents: 13_476, ibsCents: 130, payableCents: 150_000 });
    expect((await composicao(id, '2026-12')).split).toBeUndefined();
    const nota = await createContractOriginReader(fontes(), { enrichers: [] }).read(null as never, SCOPE, { kind: 'contrato_ciclo', id: janeiro.id }, h.actor());
    expect(nota.payload.origin).toMatchObject({ totalCents: 150_000, price: { recorded: { payableCents: 150_000 } } });
    expect(avisos.notices).toEqual([]);
  });

  it('V11: preço sem imposto soma CBS e IBS na cobrança, na venda, na parcela e no título', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    await rotina('2027-01-10');
    expect(await cobrado(id)).toEqual([['2027-01', 164_962]]);
    expect((await composicao(id, '2027-01')).split).toMatchObject({ mode: 'sem', netCents: 150_000, payableCents: 164_962 });
    expect(trilha.find((event) => event.action === 'contract.billing.generate')?.after).toMatchObject({ amountCents: 164_962, agreedCents: 150_000, taxesOnTopCents: 14_962 });
  });

  it.each([['inclui', 159_750], ['sem', 175_685]] as const)('reajuste de 6,5%% sobre o combinado, preço "%s"', async (priceTaxMode, total) => {
    const { id } = await contrato({ ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}), adjustment: { mode: 'percentual_fixo', percentBp: 650, month: 1 },
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 }, billingsGenerated: 12 });
    await rotina('2026-12-26');
    const aviso = avisos.notices.find((item) => item.kind === 'reajuste_proposto')!;
    expect(aviso.message).toMatch(/de R\$\s1\.500,00 para R\$\s1\.597,50/u);
    expect(aviso.message.includes('mais CBS e IBS')).toBe(priceTaxMode === 'sem');
    await rotina('2027-01-10');
    expect(await cobrado(id)).toEqual([['2027-01', total]]);
    expect((await h.contracts.get(SCOPE, id))!.items[0]!.unitPriceCents).toBe(159_750);
  });

  it('a data do fato é a competência, não o dia em que a rotina rodou', async () => {
    const adiantado = await contrato({ priceTaxMode: 'sem', billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 20, installmentsPerBilling: 1 } });
    await rotina('2026-12-28');
    expect(await cobrado(adiantado.id)).toEqual([['2027-01', 164_962]]);
    const atrasado = await contrato({ priceTaxMode: 'sem', nextBillingDate: '2026-12-10' });
    await rotina('2027-01-05');
    expect(await cobrado(atrasado.id)).toEqual([['2026-12', 150_000]]);
  });

  it('vale o modo do contrato, não o da empresa', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, DONO));
    const { id } = await contrato();
    await rotina('2027-01-10');
    expect(await cobrado(id)).toEqual([['2027-01', 150_000]]);
  });
});

describe('nota travada ou imposto que não dá para calcular', () => {
  it('imposto dentro: cobra, avisa o responsável uma vez e registra que a nota não sai; rodar de novo não duplica', async () => {
    const { id } = await contrato();
    await rotina('2027-01-10', productionReleaseGates);
    await rotina('2027-01-10', productionReleaseGates);
    expect(await cobrado(id)).toEqual([['2027-01', 150_000]]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'nota_travada', contractId: id, competence: '2027-01', ownerId: DONO })]);
    expect(avisos.notices[0]!.message).toMatch(/foi gerada.*R\$\s1\.500,00.*não vai sair pelo DZ23.*O que fazer/su);
    expect(trilha.filter((event) => event.action === 'sales.fiscal_block.acknowledge')).toEqual([expect.objectContaining({ actorId: 'system:contratos', actorKind: 'system' })]);
  });

  it('imposto por fora com a nota travada: não cobra, avisa uma vez, e cobra quando a nota liberar', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    expect(await rotina('2027-01-10', productionReleaseGates)).toMatchObject({ generated: 0, failures: 1, errors: [expect.objectContaining({ code: 'SALES_FISCAL_NOT_READY' })] });
    await rotina('2027-01-10', productionReleaseGates);
    expect(await cobrado(id)).toEqual([]);
    expect(composicoes.recorded).toBe(0);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'SALES_FISCAL_NOT_READY', message: expect.stringMatching(/não foi gerada porque.*O que fazer/su) })]);
    await rotina('2027-01-12');
    expect(await cobrado(id)).toEqual([['2027-01', 164_962]]);
  });

  it.each(['inclui', 'sem'] as const)('P9: cliente órgão público, preço "%s": 2026 cobra; 2027 não cobra, avisa uma vez e cobra depois da correção do cadastro', async (priceTaxMode) => {
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'estado' }, DONO);
    const { id } = await contrato({ ...(priceTaxMode === 'sem' ? { priceTaxMode } : {}), nextBillingDate: '2026-12-10' });
    await rotina('2026-12-10');
    expect(await cobrado(id)).toEqual([['2026-12', 150_000]]);
    expect(await rotina('2027-01-10')).toMatchObject({ generated: 0, errors: [expect.objectContaining({ code: 'PUBLIC_BUYER_UNSUPPORTED' })] });
    await rotina('2027-01-10');
    expect(await cobrado(id)).toEqual([['2026-12', 150_000]]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'PUBLIC_BUYER_UNSUPPORTED', message: expect.stringMatching(/porque o cliente do contrato é órgão público.*O que fazer/su) })]);
    // Quem abre o contrato também lê o motivo.
    expect((await cadastro('2027-01-10').detail(SCOPE, (await h.contracts.get(SCOPE, id))!)).nextCharge).toMatchObject({ totalCents: null, fiscalBlock: { reasons: [{ code: 'PUBLIC_BUYER_UNSUPPORTED', message: expect.stringContaining('órgão público') }] } });
    await h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType: 'particular' }, DONO);
    await rotina('2027-01-12');
    expect((await cobrado(id)).at(-1)).toEqual(['2027-01', priceTaxMode === 'sem' ? 164_962 : 150_000]);
  });
  it('imposto por fora sem regra para calcular: não cobra e diz o que falta', async () => {
    const { id } = await contrato({ priceTaxMode: 'sem' });
    h.context.state.operations.delete(NFSE_RULE);
    expect(await rotina('2027-01-10')).toMatchObject({ generated: 0, errors: [expect.objectContaining({ code: 'SALES_TAX_UNKNOWN' })] });
    expect(await cobrado(id)).toEqual([]);
    expect(avisos.notices).toEqual([expect.objectContaining({ kind: 'cobranca_falhou', code: 'SALES_TAX_UNKNOWN' })]);
  });
});

describe('mudar o contrato para "mais impostos"', () => {
  it('pede para conferir o valor novo, vale da próxima cobrança e volta do mesmo jeito', async () => {
    const service = cadastro('2026-12-15');
    const antes = await contrato({ nextBillingDate: '2027-01-10', billingsGenerated: 1 });
    const pedido = { version: antes.version, priceTaxMode: 'sem' as const };
    const recusa = await erro(service.update(contexto(), antes.id, pedido));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', statusCode: 409, details: { competence: '2027-01', agreedCents: 150_000, taxesOnTopCents: 14_962, totalCents: 164_962 } });
    expect(recusa.message).toMatch(/R\$\s1\.500,00.*R\$\s149,62.*R\$\s1\.649,62/u);
    expect((await h.contracts.get(SCOPE, antes.id))!.version).toBe(antes.version);
    expect(await erro(service.update(contexto(), antes.id, { ...pedido, expectedTotalCents: 150_000 }))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED' });

    const depois = await service.update(contexto(), antes.id, { ...pedido, expectedTotalCents: 164_962 });
    expect(depois.priceTaxMode).toBe('sem');
    expect(trilha.at(-1)).toMatchObject({ action: 'contract.update', after: { priceTaxMode: 'sem', effectiveFromCompetence: '2027-01' } });
    expect((await service.detail(SCOPE, depois)).nextCharge).toEqual({ competence: '2027-01', agreedCents: 150_000, taxesOnTopCents: 14_962, totalCents: 164_962, fiscalBlock: null });

    const volta = await service.update(contexto(), antes.id, { version: depois.version, priceTaxMode: 'inclui', expectedTotalCents: 150_000 });
    expect(volta).not.toHaveProperty('priceTaxMode');
    expect(await service.detail(SCOPE, volta)).not.toHaveProperty('nextCharge');
  });

  it('exige a versão lida e recusa quando não dá para calcular o imposto', async () => {
    const atual = await contrato();
    expect(await erro(cadastro('2026-12-15').update(contexto(), atual.id, { priceTaxMode: 'sem', expectedTotalCents: 164_962 }))).toMatchObject({ code: 'CONTRACT_VERSION_REQUIRED' });
    h.context.state.operations.delete(NFSE_RULE);
    expect(await erro(cadastro('2026-12-15').update(contexto(), atual.id, { version: atual.version, priceTaxMode: 'sem' }))).toMatchObject({ code: 'SALES_TAX_UNKNOWN', statusCode: 422 });
  });

  it('o rascunho nasce com o modo da empresa e só ativa com o total conferido', async () => {
    await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, DONO));
    const service = cadastro('2026-12-15');
    const rascunho = await service.create(contexto(), { idempotencyKey: 'chave-contrato-1', partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-20' } });
    expect(rascunho.priceTaxMode).toBe('sem');
    expect(await erro(service.activate(contexto(), rascunho.id))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { competence: '2027-01', totalCents: 164_962 } });
    expect((await service.activate(contexto(), rascunho.id, { expectedTotalCents: 164_962 })).status).toBe('ativo');
    const comum = await service.create(contexto(), { idempotencyKey: 'chave-contrato-2', partyId: h.cliente.id, items: [{ itemId: h.suporte.id, quantity: '1' }], priceTaxMode: 'inclui',
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2026-12-20' } });
    expect(comum).not.toHaveProperty('priceTaxMode');
    expect((await service.activate(contexto(), comum.id)).status).toBe('ativo');
  });

  it('R-R27-B6-04: mensalidade de R$ 32,00 com imposto dentro e sem conta exata: ativar avisa R$ 31,99, e a rotina cobra isso', async () => {
    const service = cadastro('2026-12-15');
    const mensal = (unitPriceCents: number) => service.create(contexto(), { idempotencyKey: `chave-contrato-${unitPriceCents}`, partyId: h.cliente.id,
      items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0 } });
    const novo = await mensal(3_200);
    const recusa = await erro(service.activate(contexto(), novo.id));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', statusCode: 409, details: { competence: '2027-01', agreedCents: 3_200, taxesOnTopCents: -1, totalCents: 3_199 } });
    expect(recusa.message).toMatch(/R\$\s32,00.*R\$\s31,99/u);
    expect(recusa.message).not.toMatch(/por fora/u);
    expect((await service.activate(contexto(), novo.id, { expectedTotalCents: 3_199 })).status).toBe('ativo');
    await rotina('2027-01-10');
    expect(await cobrado(novo.id)).toEqual([['2027-01', 3_199]]);
    // Preço com conta exata ativa sem pergunta; o ativo que passa a R$ 32,00 pergunta.
    const exato = await mensal(3_199);
    const ativo = await service.activate(contexto(), exato.id);
    const troca = { version: ativo.version, items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 3_200 }] };
    expect(await erro(service.update(contexto(), exato.id, troca))).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { totalCents: 3_199 } });
    expect((await service.update(contexto(), exato.id, { ...troca, expectedTotalCents: 3_199 })).status).toBe('ativo');
  });

  it('com a nota travada, avisa que a cobrança ficaria parada', async () => {
    const atual = await contrato();
    const recusa = await erro(cadastro('2026-12-15', productionReleaseGates).update(contexto(), atual.id, { version: atual.version, priceTaxMode: 'sem' }));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', details: { fiscalBlock: { reasons: [expect.objectContaining({ code: 'FISCAL_RELEASE_BLOCKED' })] } } });
    expect(recusa.message).toMatch(/não é gerada enquanto a nota não puder sair/u);
  });
});
