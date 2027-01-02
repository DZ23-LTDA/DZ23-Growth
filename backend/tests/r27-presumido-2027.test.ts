import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { posMirrorMarker } from '../api/src/commissions/pos-commission.bridge.js';
import { dispatchFiscalOriginReaders } from '../api/src/fiscal/dce/index.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import { OriginFiscalService, createSalePricePort, inMemoryFiscalOriginSources, liveSaleEmitter, salesFiscalOriginReaders, withOriginDrafts } from '../api/src/fiscal/origins/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { posConsumerPartyId } from '../api/src/pos/pos-consumer.js';
import { POS_SYSTEM_ACTOR } from '../api/src/pos/pos-sales.bridge.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { startOpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { MATRIZ, catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { SINTETICO_CONNECTION_REF, calculations, fakeQuota } from './helpers/fiscal-issuance-fakes.js';
import { configFiscal } from './helpers/open-notas-contrato.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFCE_RULE, NFE_RULE, NFSE_RULE, matrizSintetica, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { ScenarioRule } from './helpers/fiscal-cenarios.js';

/*
 * Lucro Presumido em 2027: a venda de 1.000,00 vai da tela de Vendas (ou do caixa) até o emissor simulado, que confere o contrato, com o arquivo
 * de liberação entregue. PIS 0,65 % e Cofins 3 % até 28/02/2027, sobre o preço sem o ICMS destacado; de 01/03 em diante, CBS 10,4 % e IBS 0,1 %
 * no lugar dos dois, com o cliente pagando os mesmos 1.000,00. Uma só passada por produto e por dia. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-presumido', companyId: 'company-SINTETICO-presumido' };
const CNPJ = '12345678000195';
const API_KEY = 'onb-SINTETICO-presumido';
const REFORM = { cstIbsCbs: '000', cclasstrib: '000001' };
type Operation = NonNullable<Parameters<typeof operationFor>[0]>;
type Model = 'nfe' | 'nfce' | 'nfse_nacional';
type Charged = Record<string, number>;
type Product = { name: string; operation: Operation; until: Charged; since: Charged; consumerOnly?: true };

const ICMS_REFORM = { icms: 16_573, cbs: 7_852, ibs_uf: 38, ibs_mun: 38 };
const FULL_REFORM = { cbs: 9_412, ibs_uf: 45, ibs_mun: 45 };
const PRODUCTS: Product[] = [
  // Base de PIS e Cofins: 1.000,00 − 180,00 = 820,00. Em março: 1.000,00 ÷ 1,0861 = 920,72; ICMS 165,73; base 754,99.
  { name: 'comum (ICMS 00, PIS 01)', operation: { pisCofins: { cst: '01' } }, until: { icms: 18_000, pis: 533, cofins: 2_460 }, since: ICMS_REFORM },
  // Sem ICMS destacado: PIS e Cofins sobre 1.000,00; em março, 1.000,00 ÷ 1,105 = 904,98.
  { name: 'ICMS-ST pago antes (60, 01)', operation: { cfopInternal: '5405', icms: { cst: '60' }, pisCofins: { cst: '01' } }, until: { pis: 650, cofins: 3_000 }, since: FULL_REFORM, consumerOnly: true },
  { name: 'concentrado com ICMS-ST (60, 04)', operation: { cfopInternal: '5405', icms: { cst: '60' }, pisCofins: { cst: '04' } }, until: {}, since: FULL_REFORM, consumerOnly: true },
  { name: 'concentrado (00, 04)', operation: { pisCofins: { cst: '04' } }, until: { icms: 18_000 }, since: ICMS_REFORM },
  { name: 'alíquota zero (00, 06)', operation: { pisCofins: { cst: '06' } }, until: { icms: 18_000 }, since: ICMS_REFORM },
  { name: 'isento de ICMS (40, 01)', operation: { icms: { cst: '40' }, pisCofins: { cst: '01' } }, until: { pis: 650, cofins: 3_000 }, since: FULL_REFORM },
  // Base do ICMS reduzida em 33,33 %: 666,70 × 18 % = 120,01. Em março, 1.000,00 ÷ 1,0924 = 915,42; ICMS sobre 610,31.
  { name: 'base do ICMS reduzida (20, 01)', operation: { icms: { cst: '20', baseReductionPpm: 333_300 }, pisCofins: { cst: '01' } }, until: { icms: 12_001, pis: 572, cofins: 2_640 }, since: { icms: 10_986, cbs: 8_378, ibs_uf: 40, ibs_mun: 40 } },
];
// ISS por dentro: em março, 1.000,00 ÷ 1,09975 = 909,30; ISS 45,46; base 863,84.
const SERVICE: Product = { name: 'serviço (ISS 5 %)', operation: {}, until: { iss: 5_000, pis: 650, cofins: 3_000 }, since: { iss: 4_546, cbs: 8_984, ibs_uf: 43, ibs_mun: 43 } };
const DAYS = [['2027-01-10', 'until'], ['2027-02-28', 'until'], ['2027-03-01', 'since']] as const;

let simulator: Awaited<ReturnType<typeof startOpenNotasSimulator>>;
beforeAll(async () => {
  simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ, configFiscal: configFiscal('3550308', false), pedidosEmAberto: ['pis_cofins_opcional'] }] as never });
});
afterAll(async () => { await simulator.close(); });

let sequence = 0;
const key = () => `chave-presumido-SINTETICO-${String(++sequence).padStart(6, '0')}`;

async function issueSale(model: Model, day: string, operation: Operation, consumer: boolean) {
  const clock = { now: () => new Date(`${day}T15:00:00.000Z`) };
  const h = await salesFiscalHarness(SCOPE, { now: clock.now });
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  h.context.state.operations.set(NFE_RULE, operationFor({ id: NFE_RULE, ibsCbs: REFORM, ...operation }));
  h.context.state.operations.set(NFCE_RULE, operationFor({ id: NFCE_RULE, documentType: 'nfce', ibsCbs: REFORM, ...operation }));
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, documentType: 'nfse_nacional', cfopInternal: null, cfopInterstate: null, cfopExport: null, icms: { cst: null }, pisCofins: { cst: '01' },
    iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORM }));
  const rules = catalogRepository();
  // Desde 01/03, a empresa de fora do Paraná responde se a CBS e o IBS entram na base do ICMS: aqui, não entram.
  recordScenarioRules(rules, [{ id: 'empresa.icms.interna.sp.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', sintetico: true, taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICA' }] as ScenarioRule[], SCOPE);
  const compositions = new InMemoryPriceCompositions();
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, posSales: h.posSales, posCards: h.posCards, posMoments: h.posMoments, compositions: compositions.rows });
  const client = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const providerFor = async (scope: typeof SCOPE, { establishmentId }: { establishmentId: string }) => ({ client, providerId: client.id, environment: 'simulacao',
    context: { ...scope, establishmentId, emitterCnpj: CNPJ, environment: 'simulacao', credential: { apiKey: API_KEY, baseUrl: simulator.url, connectionRef: SINTETICO_CONNECTION_REF } } });
  const providers = { forIssue: providerFor, forDocument: providerFor } as never;
  const price = createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions, read: (_scope, work) => work(null), clock, gates: productionReleaseGates, emitter: liveSaleEmitter(() => providers) } as never);
  const sales = new SalesService<unknown>({ store: h.store, lookups: { parties: h.parties, catalog: h.catalog,
    pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } },
  receivables: new RecordingReceivablesPort(SCOPE), commissions: new RecordingCommissionsPort(), inventory: new RecordingInventoryPort(), today: () => day, price } as never);
  const origins = dispatchFiscalOriginReaders(salesFiscalOriginReaders(sources));
  const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts), calculations: calculations(), providers, quota: fakeQuota(), clock, saleMarks: h.saleMarks } as never);
  const service = new OriginFiscalService({ backend: h.fiscal, origins, drafts: h.drafts, preview, issuance, links: h.links, clock, saleMarks: h.saleMarks } as never);

  const sell = async () => {
    if (model === 'nfce') {
      const id = `0c5a0000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
      h.posSales.set(id, 'concluida');
      h.posMoments.set(id, { recordedAt: clock.now(), soldOfflineAt: null, shiftOpenedAt: null, shiftClosedAt: null, timeZone: 'America/Sao_Paulo' });
      const prepared = await sales.prepareConfirmedSale(h.salesContext(POS_SYSTEM_ACTOR), { idempotencyKey: `pdv-venda:${id}`, origin: 'pdv', internalNotes: posMirrorMarker(id), partyId: posConsumerPartyId(SCOPE), issueDate: day,
        overrideCreditLimit: true, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] });
      await h.store.transaction(SCOPE, (tx) => sales.confirmPreparedSaleInTransaction(tx, h.salesContext(POS_SYSTEM_ACTOR), prepared));
      return { kind: 'pdv' as const, id };
    }
    const item = model === 'nfe' ? h.mesa : await h.catalog.transaction((tx) => h.catalog.create(tx, SCOPE, { type: 'servico', format: 'simples', name: 'Suporte nacional SINTETICO', sku: 'SU2', unit: 'H', salePriceCents: 100_000,
      fiscal: { serviceCodeLc116: '01.07', cTribNac: '010701', nbs: '115022000' } } as never, 'user-dono'));
    const buyer = consumer ? await h.parties.create(undefined, SCOPE, { kind: 'pf', roles: ['customer'], name: 'Consumidor SINTETICO', document: { kind: 'cpf', value: '52998224725' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }] } as never, 'user-dono') : h.cliente;
    const sale = await sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: key(), partyId: buyer.id, issueDate: day, items: [{ itemId: item.id, quantity: '1', unitPriceCents: 100_000 }] });
    return { kind: 'venda' as const, id: sale.id };
  };
  const origin = await sell();
  const seen = await service.preview(h.actor(), origin, { type: model });
  const { document } = await service.issue(h.actor(), origin, { type: model, previewHash: seen.previewHash, idempotencyKey: key() });
  const charged = Object.fromEntries(seen.preview.items[0]!.taxes.filter((line) => !line.informative && line.amountCents > 0).map((line) => [line.taxKind, line.amountCents]));
  return { status: document.status, charged, paid: document.totals.payableCents ?? document.totals.documentCents };
}

describe('Lucro Presumido em 2027, da venda até o emissor', () => {
  const cases = [
    ...PRODUCTS.flatMap((product) => [{ model: 'nfe' as const, product }, { model: 'nfce' as const, product }]),
    { model: 'nfse_nacional' as const, product: SERVICE },
  ].flatMap((one) => DAYS.map(([day, rule]) => ({ ...one, day, rule, title: `${one.model}, ${one.product.name}, ${day}` })));

  it.each(cases.map((one) => [one.title, one] as const))('%s', async (_title, { model, product, day, rule }) => {
    // O ICMS-ST pago antes vai em NF-e só ao consumidor: a contribuinte, o leiaute pede a base retida na compra, que o DZ23 ainda não guarda.
    expect(await issueSale(model, day, product.operation, product.consumerOnly === true)).toEqual({ status: 'autorizada', charged: product[rule], paid: 100_000 });
  });
});
