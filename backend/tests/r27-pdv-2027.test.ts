import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryPosFinanceStore, PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { createSalePricePort, inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { createPosOriginReader } from '../api/src/fiscal/origins/pos-origin.reader.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { catalogRepositoryPosCatalog } from '../api/src/pos/pos-catalog.port.js';
import { PosSalesBridge, createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { posMirrorSaleId } from '../api/src/pos/pos-mirror-id.js';
import { SaleV2Service, legacyPosSaleOf } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, inMemoryShiftBackend } from '../api/src/pos/shifts/index.js';
import { businessDateOf } from '../shared/src/business-date.js';
import { catalogRepository, catalogStartingOn, officialCodeLookup, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { companyId, fakeSaleV2Backend, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';
import { TRAVA_FECHADA } from './helpers/r27-trava.js';

import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { PosSale } from '../api/src/pos/pos.types.js';
import type { PosSaleV2Input, SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { SalePricePort } from '../api/src/sales/sale-price.port.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27-B6 (C4): o caixa em 2027. O preço da prateleira já traz a CBS e o IBS: o cliente paga o mesmo de sempre, e o tributo sai de dentro, na
 * nota, na composição e nos títulos. Cenário V27 do plano da R27. Dados SINTETICOS.
 */
const SCOPE = { tenantId, companyId };
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }) };

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let setup: InMemoryFinanceSetupRepository;
let ledger: InMemoryFinanceLedgerRepository;
let agora: Date;
let falhas: number;
let demora: number;
let caneca: string;
let vaso: string;
let chaveDoTitulo: string;
let feitaEm: string | null;

async function caixa(options: { gates?: ReleaseGates; catalogo?: ReturnType<typeof catalogStartingOn> } = {}) {
  const clock = { now: () => agora };
  const rules = catalogRepository(options.catalogo);
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows,
    posSales: { get: () => 'concluida' } as never });
  const real = createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates: options.gates ?? ABERTA });
  const price: SalePricePort<unknown> = {
    record: (...args) => real.record(...args),
    price: async (...args) => {
      if (demora > 0) await new Promise((done) => { setTimeout(done, demora); });
      if (falhas > 0) { falhas -= 1; throw new Error('leitura caiu SINTETICO'); }
      return real.price(...args);
    },
  };
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now: () => agora, audit: async () => undefined }));
  const finance = new PosFinanceLedgerService<unknown>({ ledger: service, repository: ledger, setup, store: new InMemoryPosFinanceStore(), provision: (_tx, scope) => setup.provisionDefaults(scope), now: () => agora });
  const bridge = new PosSalesBridge<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: new RecordingReceivablesPort(SCOPE) as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never,
    salespeople: { list: async () => [] }, consumers: { ensure: async () => undefined }, catalog: catalogRepositoryPosCatalog(h.catalog), price, finance, now: () => agora, taxesTimeoutMs: 200, soldDay: async () => feitaEm && businessDateOf(new Date(feitaEm)),
  });
  const audit = async () => undefined;
  const fake = fakeSaleV2Backend();
  const backend = { ...fake.backend,
    repository: { ...fake.backend.repository, catalog: async () => new Map([[caneca, { id: caneca, type: 'produto' as const, name: 'Caneca SINTETICO', priceCents: 8_995 }], [vaso, { id: vaso, type: 'produto' as const, name: 'Vaso SINTETICO', priceCents: 19_990 }]]) },
    effects: { ...fake.backend.effects,
      recordFinance: (tx: unknown, input: { scope: typeof SCOPE; effectKey: string }) => {
        chaveDoTitulo = input.effectKey;
        return finance.recordSale({ ...input, tenantId, companyId, db: tx, clientId: undefined } as never);
      } } };
  const vendas = new SaleV2Service<unknown>(backend as never, { now: () => agora, taxes: (ctx, sale) => bridge.taxesOf({ scope: { ...SCOPE, businessUnitIds: [] }, sale, actorId: ctx.actorId, audit }) });
  const vender = async (extra: Partial<PosSaleV2Input> = {}): Promise<PosSale> => {
    const venda = await vendas.finalize(ctx(), { deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId, shiftId, discountCents: 0,
      items: [{ productId: caneca, qtyMilli: 1_000, unitPriceCents: 8_995, discountCents: 0 }, { productId: vaso, qtyMilli: 1_000, unitPriceCents: 19_990, discountCents: 0 }],
      payments: [{ method: 'dinheiro', amountCents: 15_000 }, { method: 'pix', amountCents: 15_000 }], changeCents: 1_015, ...extra });
    return { ...legacyPosSaleOf(venda), createdAt: agora.toISOString() };
  };
  const espelhar = (sale: PosSale) => bridge.recordSale({ scope: { ...SCOPE, businessUnitIds: [] }, sale, actorId: 'caixa-1', audit });
  return { vender, espelhar, bridge, finance, sources, price: real };
}

const ctx = (): SaleV2ActorContext => ({ scope: { tenantId, companyId, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: null });

/** Quanto ficou em cada categoria, por competência e por caixa. */
async function razao(): Promise<Record<string, Record<string, number>>> {
  const nomes = new Map((await setup.listCategories(null, SCOPE)).map((category) => [category.id, category.systemKey ?? category.name]));
  const total: Record<string, Record<string, number>> = { competencia: {}, caixa: {} };
  for (const row of await ledger.listEntries(null, SCOPE, {})) {
    const nome = nomes.get(row.categoryId ?? '') ?? '?';
    total[row.basis]![nome] = (total[row.basis]![nome] ?? 0) + row.amountCents;
  }
  return total;
}
const DE_2027 = { vendas_produtos: 26_687, cbs_ibs_cobrados: 2_298 };

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  agora = new Date('2027-03-04T15:00:00.000Z');
  setup = new InMemoryFinanceSetupRepository({ now: () => new Date('2026-01-02T15:00:00.000Z') });
  ledger = new InMemoryFinanceLedgerRepository({ setup, now: () => agora });
  await setup.provisionDefaults(SCOPE);
  falhas = 0; demora = 0; feitaEm = null;
  const produto = async (name: string, sku: string, salePriceCents: number) => (await h.catalog.transaction((tx) => h.catalog.create(tx, SCOPE, {
    type: 'produto', format: 'simples', name, sku, unit: 'UN', salePriceCents, fiscal: { ncm: '69120000', origin: 0 } }, 'dono'))).id;
  caneca = await produto('Caneca SINTETICO', 'CAN', 8_995);
  vaso = await produto('Vaso SINTETICO', 'VAS', 19_990);
  // A empresa vende com o imposto por fora nos orçamentos; no caixa isso não vale.
  await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode: 'sem' }, 'dono'));
});

describe('V27: o cliente paga o preço da prateleira e o tributo sai de dentro', () => {
  it('total, troco e pagamentos de sempre; a composição e os títulos separam 22,98 de CBS e IBS', async () => {
    const pdv = await caixa();
    const venda = await pdv.vender();
    expect(venda).toMatchObject({ total: 289.85, payments: [{ method: 'dinheiro', amount: 150 }, { method: 'pix', amount: 150 }] });
    expect(await razao()).toEqual({ competencia: DE_2027, caixa: DE_2027 });
    expect(await pdv.espelhar(venda)).toMatchObject({ created: true });
    const espelho = (await h.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, venda.id)))!;
    expect(espelho.totals).toMatchObject({ totalCents: 28_985 });
    expect(espelho).not.toHaveProperty('priceTaxMode');
    expect(composicoes.rows.get(`pdv:${venda.id}`)).toMatchObject({ mode: 'inclui', payableCents: 28_985, netCents: 26_687, cbsCents: 2_276, ibsCents: 22,
      lines: [{ itemId: espelho.items[0]!.id, netCents: 8_283, cbsCents: 706, ibsCents: 6 }, { itemId: espelho.items[1]!.id, netCents: 18_404, cbsCents: 1_570, ibsCents: 16 }] });
    // Nada muda no razão quando a composição confirma o que já foi separado.
    expect(await razao()).toEqual({ competencia: DE_2027, caixa: DE_2027 });
  });

  it('a nota do caixa lê a composição gravada', async () => {
    const pdv = await caixa();
    const venda = await pdv.vender();
    await pdv.espelhar(venda);
    const origem = await createPosOriginReader(pdv.sources).read(null as never, SCOPE as never, { kind: 'pdv', id: venda.id } as never, { actorId: 'dono-1' });
    expect(origem.payload).toMatchObject({ origin: { totalCents: 28_985, price: { mode: 'inclui', recorded: { payableCents: 28_985, netCents: 26_687 } } } });
  });

  it('cancelamento depois da separação: cada categoria volta a zero', async () => {
    const pdv = await caixa();
    const venda = await pdv.vender();
    const titulos = (await ledger.listTitles(null, SCOPE, { origin: 'pdv' }, { costCenterIds: 'all', bankAccountIds: 'all' })).items;
    expect(titulos.map((row) => row.amountCents).sort()).toEqual([13_985, 15_000]);
    await pdv.finance.reverseSale({ db: null, ...SCOPE, saleId: venda.id, effectKey: 'estorno-SINTETICO', originalEffectKey: chaveDoTitulo, payments: [], total: 0, actorId: 'caixa-1', reason: 'desistência SINTETICO' });
    expect(await razao()).toEqual({ competencia: { vendas_produtos: 0, cbs_ibs_cobrados: 0 }, caixa: { vendas_produtos: 0, cbs_ibs_cobrados: 0 } });  });

  it('com a trava da emissão fechada a venda entra do mesmo jeito: o caixa não para', async () => {
    const pdv = await caixa({ gates: TRAVA_FECHADA });
    const venda = await pdv.vender();
    expect(await pdv.espelhar(venda)).toMatchObject({ created: true });
    expect(composicoes.rows.get(`pdv:${venda.id}`)).toMatchObject({ payableCents: 28_985 });
  });
});

it('programa publicado antes da carga das regras: a venda do balcão já aconteceu, entra pelo que o cliente pagou e não guarda imposto', async () => {
  agora = new Date('2027-01-15T15:00:00.000Z');
  const pdv = await caixa({ catalogo: catalogStartingOn('2027-01-01') });
  const venda = await pdv.vender();
  expect(venda.total).toBe(289.85);
  expect(await pdv.espelhar(venda)).toMatchObject({ created: true });
  const espelho = (await h.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, venda.id)))!;
  expect(espelho.totals.totalCents).toBe(28_985);
  // A empresa vende com o imposto por fora: nem assim o caixa é recusado.
  expect(await pdv.price.price(SCOPE as never, espelho, 'sem')).toMatchObject({ taxesOnTopCents: 0, block: { reasons: expect.arrayContaining([expect.objectContaining({ code: 'FISCAL_RULES_OUTDATED' })]) } });
  expect(composicoes.rows.size).toBe(0);
  expect((await razao()).competencia).not.toHaveProperty('cbs_ibs_cobrados');
});

describe('a data da venda decide', () => {
  it('venda sem internet de 31/12/2026 que chega em 02/03/2027 não separa nada', async () => {
    const pdv = await caixa();
    const venda = await pdv.vender();
    expect(await pdv.bridge.taxesOf({ scope: { ...SCOPE, businessUnitIds: [] }, sale: { ...venda, createdAt: '2026-12-31T22:30:00.000Z' }, actorId: 'caixa-1', audit: async () => undefined })).toBeNull();
    composicoes.rows.clear();
    // Gravada, ela tem o dia em que chegou (livros) e a hora em que foi feita (imposto).
    feitaEm = '2026-12-31T22:30:00.000Z';
    expect(await pdv.espelhar({ ...venda, businessDate: '2027-03-02' })).toMatchObject({ created: true });
    expect(composicoes.rows.size).toBe(0);
    expect(await h.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, venda.id))).toMatchObject({ issueDate: '2027-03-02' });
    const origem = await createPosOriginReader(pdv.sources).read(null as never, SCOPE as never, { kind: 'pdv', id: venda.id } as never, { actorId: 'dono-1' });
    expect(origem.factDate).toBe('2026-12-31');
  });

  it.each([
    ['programa adiantado: 00h00m01 de 01/03 no programa, 23h59m59 de 28/02 no banco', '2027-03-01T03:00:01.000Z', '2027-03-01T02:59:59.000Z', '2027-02-28', { vendas_produtos: 28_985 }],
    ['programa atrasado: 23h59m59 de 28/02 no programa, 00h00m01 de 01/03 no banco', '2027-03-01T02:59:59.000Z', '2027-03-01T03:00:01.000Z', '2027-03-01', DE_2027],
  ])('venda com internet na virada, %s: título, espelho e nota seguem a hora do banco', async (_caso, programa, banco, dia, contas) => {
    agora = new Date(programa);
    feitaEm = banco;
    const pdv = await caixa();
    const venda = await pdv.vender();
    expect(await razao()).toEqual({ competencia: contas, caixa: contas });
    await pdv.espelhar(venda);
    expect(await razao()).toEqual({ competencia: contas, caixa: contas });
    expect(composicoes.rows.size).toBe(dia === '2027-03-01' ? 1 : 0);
    const origem = await createPosOriginReader(pdv.sources).read(null as never, SCOPE as never, { kind: 'pdv', id: venda.id } as never, { actorId: 'dono-1' });
    expect(origem.factDate).toBe(dia);
  });

  it('no sistema montado, o dia da venda ainda não gravada vem do relógio do banco, diga o programa o que disser', async () => {
    const pergunta = async (programa: string, banco: string) => {
      vi.useFakeTimers({ now: new Date(programa), toFake: ['Date'] });
      try {
        const tx = { execute: async () => ({ rows: [{ time_zone: 'America/Sao_Paulo', opened_at: new Date('2027-02-28T12:00:00.000Z'), closed_at: null, server_now: new Date(banco) }] }) };
        const bridge = createPostgresPosSalesBridge({ withTenantScope: async (_scope: unknown, work: (tx: unknown) => unknown) => work(tx) } as never);
        const { soldDay } = (bridge as unknown as { options: { soldDay(scope: unknown, sale: unknown): Promise<string | null> } }).options;
        return await soldDay({ ...SCOPE, businessUnitIds: [] }, { id: randomUUID(), registerId: shiftId, createdAt: new Date().toISOString() });
      } finally { vi.useRealTimers(); }
    };
    expect(await pergunta('2027-03-01T03:00:01.000Z', '2027-03-01T02:59:59.000Z')).toBe('2027-02-28');
    expect(await pergunta('2027-03-01T02:59:59.000Z', '2027-03-01T03:00:01.000Z')).toBe('2027-03-01');
  });

  it('em 2026 nada é separado e tudo fica em vendas', async () => {
    agora = new Date('2026-12-31T15:00:00.000Z');
    const pdv = await caixa();
    const venda = await pdv.vender();
    await pdv.espelhar(venda);
    expect(composicoes.rows.size).toBe(0);
    expect(await razao()).toEqual({ competencia: { vendas_produtos: 28_985 }, caixa: { vendas_produtos: 28_985 } });
  });
});

describe('conta que falha não atrasa o caixa', () => {
  it.each([['caiu', () => { falhas = 1; }], ['demorou demais', () => { demora = 600; }]] as const)('a leitura %s na hora da venda: a venda conclui; a sincronização grava a composição e acerta o título já pago', async (_caso, atrapalhar) => {
    const pdv = await caixa();
    atrapalhar();
    const venda = await pdv.vender();
    expect(venda.total).toBe(289.85);
    expect(await razao()).toEqual({ competencia: { vendas_produtos: 28_985 }, caixa: { vendas_produtos: 28_985 } });
    demora = 0;
    await pdv.espelhar(venda);
    expect(composicoes.rows.get(`pdv:${venda.id}`)).toMatchObject({ netCents: 26_687 });
    expect(await razao()).toEqual({ competencia: DE_2027, caixa: DE_2027 });
    const titulos = (await ledger.listTitles(null, SCOPE, { origin: 'pdv' }, { costCenterIds: 'all', bankAccountIds: 'all' })).items;
    for (const titulo of titulos) {
      expect(titulo.status).toBe('paga');
      const { allocations } = (await ledger.findDocument(null, SCOPE, titulo.documentId))!;
      expect(allocations.reduce((sum, row) => sum + row.amountCents, 0)).toBe(titulo.amountCents);
      expect(allocations).toHaveLength(2);
    }
    // De novo: nada em dobro.
    await pdv.espelhar(venda);
    expect(await razao()).toEqual({ competencia: DE_2027, caixa: DE_2027 });
  });

  it('venda cancelada depois do acerto: as linhas do acerto também voltam a zero; cancelada antes dele: o título não é tocado', async () => {
    const pdv = await caixa();
    const cancelar = (venda: PosSale) => pdv.finance.reverseSale({ db: null, ...SCOPE, saleId: venda.id, effectKey: `estorno-${venda.id}`, originalEffectKey: chaveDoTitulo, payments: [], total: 0,
      actorId: 'caixa-1', reason: 'desistência SINTETICO' });
    falhas = 1;
    const venda = await pdv.vender();
    await pdv.espelhar(venda);
    await cancelar(venda);
    const zerado = { vendas_produtos: 0, cbs_ibs_cobrados: 0 };
    expect(await razao()).toEqual({ competencia: zerado, caixa: zerado });
    falhas = 1;
    const outra = await pdv.vender();
    await cancelar(outra);
    await pdv.espelhar(outra);
    expect(await razao()).toEqual({ competencia: zerado, caixa: zerado });
  });

  it('a leitura cai na sincronização: nada pela metade, e a próxima tentativa conclui', async () => {
    const pdv = await caixa();
    const venda = await pdv.vender();
    falhas = 1;
    await expect(pdv.espelhar(venda)).rejects.toThrow('leitura caiu SINTETICO');
    expect(await h.salesRepository.get(SCOPE, posMirrorSaleId(SCOPE, venda.id))).toBeNull();
    expect(composicoes.rows.size).toBe(0);
    expect(await pdv.espelhar(venda)).toMatchObject({ created: true });
    expect(composicoes.rows.size).toBe(1);
  });
});

describe('abrir o turno com a nota travada', () => {
  const abrir = (service: ShiftService<unknown>, terminal: string, extra: object = {}, chave = `chave-${randomUUID()}`) => service.open({ scope: { ...SCOPE, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' } as never,
    { terminalId: terminal, initialAmountCents: 10_000, operator: 'Caixa SINTETICO', ...extra }, chave);

  it('avisa com o motivo, abre com a ciência e guarda a ciência no turno; com a nota liberada nada muda', async () => {
    const travado = await caixa({ gates: TRAVA_FECHADA });
    const backend = inMemoryShiftBackend();
    const terminal = backend.memory.seedTerminal(SCOPE as never, {});
    const service = new ShiftService<unknown>(backend, { fiscalReadiness: (scope) => travado.price.readiness(scope, 'nfce') });
    const recusa = await abrir(service, terminal.id).then(() => null, (error: { code: string; statusCode: number; details: { readinessHash: string; reasons: unknown[] } }) => error);
    expect(recusa).toMatchObject({ code: 'POS_SHIFT_FISCAL_NOT_READY', statusCode: 409, details: { reasons: [{ code: 'FISCAL_RELEASE_BLOCKED', model: 'nfce' }] } });
    const chave = `chave-${randomUUID()}`;
    const ciente = { acknowledgeFiscalBlock: { readinessHash: recusa!.details.readinessHash } };
    const aberto = await abrir(service, terminal.id, ciente, chave);
    expect(aberto).toMatchObject({ replayed: false, shift: { status: 'aberto' } });
    expect(await abrir(service, terminal.id, ciente, chave)).toMatchObject({ replayed: true });

    const livre = await caixa();
    const outro = inMemoryShiftBackend();
    const liberado = new ShiftService<unknown>(outro, { fiscalReadiness: (scope) => livre.price.readiness(scope, 'nfce') });
    expect(await abrir(liberado, outro.memory.seedTerminal(SCOPE as never, {}).id)).toMatchObject({ replayed: false });
  });

  it('em 2026, sem cadastro fiscal ou com a leitura fora do ar, o turno abre sem aviso', async () => {
    const pdv = await caixa({ gates: TRAVA_FECHADA });
    agora = new Date('2026-12-31T15:00:00.000Z');
    expect(await pdv.price.readiness(SCOPE, 'nfce')).toBeNull();
    const backend = inMemoryShiftBackend();
    const service = new ShiftService<unknown>(backend, { fiscalReadiness: async () => { throw new Error('leitura caiu SINTETICO'); } });
    expect(await abrir(service, backend.memory.seedTerminal(SCOPE as never, {}).id)).toMatchObject({ replayed: false });
  });
});
