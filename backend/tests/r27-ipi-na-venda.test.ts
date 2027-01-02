import { beforeEach, describe, expect, it } from 'vitest';

import { compositionOriginOf, createSalePricePort } from '../api/src/fiscal/origins/sale-price.js';
import { inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { originIdentificationParts } from '../api/src/fiscal/origins/origin-identification.js';
import { payloadFromSale } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27: a venda com IPI leva para a nota o código de enquadramento (MOC 7.0, Anexo I, O06) e o pagamento do valor cobrado. Sem o código a NF-e não
 * sai: em 2027 quem confirma fica sabendo antes de cobrar. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-ipi', companyId: 'company-SINTETICO-ipi' };
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }), check: () => ({ open: true }) };

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;

const fontes = () => inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
function vendas(hoje: string) {
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
  const rules = catalogRepository();
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], SCOPE);
  return new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: new RecordingReceivablesPort(SCOPE) as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje,
    price: createSalePricePort<unknown>({ sources: fontes(), drafts: h.drafts, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates: ABERTA,
      preview: new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-01-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock }) }),
  });
}
const regra = (ipi: { cst: string; useTipi: boolean; cEnq?: string }) => h.context.state.operations.set(NFE_RULE, operationFor({ ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' }, ipi }));
const corpo = (hoje: string) => ({ kind: 'venda' as const, idempotencyKey: `ipi-${hoje}`, partyId: h.cliente.id, issueDate: hoje, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] });
type Recusa = Error & { code?: string; details?: { readinessHash?: string; totalCents?: number; reasons?: Array<{ code: string; message: string; nextStep: string }> } };
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Recusa) => error);

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
});

describe('venda com IPI', () => {
  it.each([[{ cst: '50', useTipi: true }], [{ cst: '53', useTipi: true }]])('2027, regra %j sem o código de enquadramento: avisa antes de cobrar e diz onde completar', async (ipi) => {
    regra(ipi);
    const service = vendas('2027-01-04');
    const primeira = await erro(service.create(h.salesContext(), corpo('2027-01-04')));
    const recusa = primeira.code === 'SALES_TOTAL_CHANGED' ? await erro(service.create(h.salesContext(), { ...corpo('2027-01-04'), expectedTotalCents: primeira.details!.totalCents! })) : primeira;
    expect(recusa).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', details: { reasons: [{ code: 'FISCAL_IPI_FRAMEWORK_MISSING', model: 'nfe' }] } });
    expect(recusa.details!.reasons![0]!.message).toMatch(/enquadramento do IPI/u);
    expect(recusa.details!.reasons![0]!.nextStep).toMatch(/contador/u);
    expect((await h.salesRepository.list(SCOPE, { kind: 'venda' })).total).toBe(0);
  });

  it.each([['2026-12-28', 'sem conta da Reforma'], ['2027-01-04', 'depois da virada']])('%s (%s), com o código: a nota leva a forma de pagamento e o valor é o total cobrado, com o IPI', async (hoje) => {
    regra({ cst: '50', useTipi: true, cEnq: '999' });
    const service = vendas(hoje);
    const aviso = await erro(service.create(h.salesContext(), corpo(hoje)));
    expect(aviso.code).toBe('SALES_TOTAL_CHANGED');
    const venda = await service.create(h.salesContext(), { ...corpo(hoje), expectedTotalCents: aviso.details!.totalCents! });
    expect(venda.totals.totalCents).toBeGreaterThan(100_000);
    const priceOrigin = compositionOriginOf(venda);
    const payload = await payloadFromSale(fontes(), null, SCOPE, venda, { factDate: hoje, label: 'Venda SINTETICO', priceOrigin });
    const { pagamentos } = originIdentificationParts('venda', payload, 'produto');
    expect(pagamentos.length).toBeGreaterThan(0);
    expect(pagamentos.every((entry) => entry.forma)).toBe(true);
    expect(pagamentos.reduce((sum, entry) => sum + entry.valorCents, 0)).toBe(venda.totals.totalCents);
    expect(composicoes.rows.get(`venda:${venda.id}`)!.payableCents).toBe(venda.totals.totalCents);
  });
});
