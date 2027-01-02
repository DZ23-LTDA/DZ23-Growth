import { describe, expect, it, vi } from 'vitest';

import { returnFinanceEffects } from '../api/src/fiscal/events/returns/index.js';
import { FinanceReturnCancellationService } from '../api/src/finance/returns/return-cancellation.service.js';
import { buildOriginDraft, originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { formatUnits, quantityUnits } from '../api/src/fiscal/events/returns/return-rules.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { noReturnRequests } from './helpers/fiscal-return-harness.js';
import { fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';
import { DECEMBER, JANUARY, SIMPLES, januaryHarness } from './helpers/fiscal-january-harness.js';

import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { SalesDocumentCommand } from '../api/src/sales/sales.service.js';
import type { PriceTaxMode, SaleTaxSplit } from '../shared/src/price-tax.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * R27 (REV-B6, achado 3): devolver a venda em partes dá exatamente o que o cliente pagou, em centavos. Sorteio com semente fixa: item com
 * fração, desconto no item e na venda, frete e despesas, em 2 a 5 partes, com uma parte cancelada e refeita no meio de algumas. Prévia,
 * emissão, devolução, cancelamento e baixa no título REAIS; provedor falso, tudo em memória. A trava é aberta só neste teste, por um
 * arquivo de liberação em memória. Dados SINTETICOS.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original() as { default: Record<string, unknown> }).default;
  const line = (contribuinte: string, modoPreco: string | null) => ({ contribuinte, modelo: 'nfe', modoPreco, finalidades: ['normal', 'devolucao'], emissores: ['open_notas_br'],
    evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-22' });
  return { default: { ...file, liberacoes: [line('lucro_presumido', 'inclui'), { ...line('lucro_presumido', 'sem'), condicoesAceitas: ['ipi_ou_st_por_fora'] }, line('simples_guia_unica', null)] } };
});

const SCOPE = { tenantId: 'tenant-SINTETICO-r27a3', companyId: 'company-SINTETICO-r27a3' };

/** Sorteio repetível (mulberry32): a mesma semente dá as mesmas vendas. */
function drawer(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
  return { chance: (probability: number) => next() < probability, between: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)) };
}
type Drawer = ReturnType<typeof drawer>;

type Sale = Pick<SalesDocumentCommand, 'items'> & Partial<SalesDocumentCommand>;

function drawSale(draw: Drawer, productId: string): Sale {
  const items = Array.from({ length: draw.between(1, 3) }, () => {
    const fraction = draw.chance(0.5);
    const quantity = formatUnits(fraction ? draw.between(5_000, 90_000) : draw.between(2, 12) * 10_000);
    const unitPriceCents = draw.between(100, 60_000);
    const gross = Math.floor((quantityUnits(quantity)! * unitPriceCents) / 10_000);
    return { itemId: productId, quantity, unitPriceCents, ...(draw.chance(0.3) ? { discountCents: draw.between(1, Math.max(1, Math.floor(gross * 0.4))) } : {}) };
  });
  return {
    items,
    ...(draw.chance(0.4) ? { discount: { type: 'percentual', value: draw.between(1, 2_500) } } : {}),
    ...(draw.chance(0.5) ? { freightCents: draw.between(1, 9_999) } : {}),
    ...(draw.chance(0.2) ? { otherCostsCents: draw.between(1, 999) } : {}),
  } as Sale;
}

type Part = Array<{ itemId: string; quantity: string }>;

/** Reparte tudo o que foi vendido em 2 a 5 devoluções. Um item pode voltar inteiro numa só. */
function drawParts(draw: Drawer, sold: Array<{ itemId: string; quantity: string }>): Part[] {
  const count = draw.between(2, 5);
  const parts: Part[] = Array.from({ length: count }, () => []);
  for (const line of sold) {
    let left = quantityUnits(line.quantity)!;
    const whole = left % 10_000 === 0 && left >= count * 10_000;
    const step = whole ? 10_000 : 1;
    const least = whole ? 10_000 : 500;
    for (let index = 0; index < count && left > 0; index += 1) {
      const wanted = index === count - 1 ? left : draw.chance(0.15) ? 0 : draw.between(1, Math.max(1, Math.floor((left * 0.7) / step))) * step;
      // Parte pequena demais não tem valor em centavos: fica com a próxima.
      const units = wanted < least || left - wanted < least ? (index === count - 1 || left - wanted < least ? left : 0) : wanted;
      if (units === 0) continue;
      parts[index]!.push({ itemId: line.itemId, quantity: formatUnits(units) });
      left -= units;
    }
  }
  return parts.filter((part) => part.length > 0);
}

const paidOf = (row: FiscalDocumentRow) => row.totals.payableCents ?? row.totals.documentCents;

interface Scenario {
  label: string;
  at: string;
  issueDate: string;
  mode: PriceTaxMode | null;
  options: Parameters<typeof januaryHarness>[1];
  seed: number;
}
const RULES = [{ id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms' as const, match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
  etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' }];
const SIMPLES_OPTIONS = { profile: SIMPLES, sale: { icms: { csosn: '102', cst: null } }, back: { icms: { csosn: '102', cst: null } } } as unknown as NonNullable<Scenario['options']>;
const ST: ScenarioRule[] = [{ id: 'empresa.icms-st.sp.SINTETICO', sintetico: true, taxKind: 'icms_st', match: { ufDestination: 'SP' }, mvaPpm: 400_000, ratePpm: 180_000 }];
const ST_RULES = { sale: { cfopInternal: '5403', icms: { cst: '10' } }, back: { cfopInternal: '1411', icms: { cst: '10' } } };
const ST_OPTIONS = { rules: ST, ...ST_RULES } as unknown as NonNullable<Scenario['options']>;
const IPI_OPTIONS = { sale: { ipi: { cst: '50', useTipi: true } }, back: { ipi: { cst: '50', useTipi: true } } } as unknown as NonNullable<Scenario['options']>;
const BOTH_OPTIONS = { rules: ST, sale: { ...ST_RULES.sale, ipi: { cst: '50', useTipi: true } }, back: { ...ST_RULES.back, ipi: { cst: '50', useTipi: true } } } as unknown as NonNullable<Scenario['options']>;
const SCENARIOS: Scenario[] = [
  { label: '2026, regime normal', at: DECEMBER, issueDate: '2026-12-20', mode: null, options: {}, seed: 11 },
  { label: '2026, Simples', at: DECEMBER, issueDate: '2026-12-20', mode: null, options: SIMPLES_OPTIONS, seed: 22 },
  { label: '2026, regime normal, com IPI', at: DECEMBER, issueDate: '2026-12-20', mode: null, options: IPI_OPTIONS, seed: 66 },
  { label: '2026, regime normal, com ICMS-ST', at: DECEMBER, issueDate: '2026-12-20', mode: null, options: ST_OPTIONS, seed: 88 },
  { label: '2026, regime normal, com IPI e ICMS-ST', at: DECEMBER, issueDate: '2026-12-20', mode: null, options: BOTH_OPTIONS, seed: 99 },
  { label: '2027, regime normal, imposto por fora', at: JANUARY, issueDate: '2027-03-15', mode: 'sem', options: { rules: RULES }, seed: 33 },
  { label: '2027, regime normal, preço que já inclui', at: JANUARY, issueDate: '2027-03-15', mode: 'inclui', options: { rules: RULES }, seed: 44 },
  { label: '2027, regime normal, imposto por fora e IPI', at: JANUARY, issueDate: '2027-03-15', mode: 'sem', options: { rules: RULES, ...IPI_OPTIONS }, seed: 77 },
  { label: '2027, Simples', at: JANUARY, issueDate: '2027-03-15', mode: null, options: SIMPLES_OPTIONS, seed: 55 },
];
/** Vendas por cenário. A rodada grande é à parte: `DZ23_SORTEIO_VENDAS=1000`. */
const SALES_PER_SCENARIO = Number(process.env.DZ23_SORTEIO_VENDAS ?? 40);
const SALES_PER_HARNESS = 20;

async function openHarness(scenario: Scenario, finance: ReturnType<typeof fiscalFinanceFixture>, books: { scope: FinanceScope | null }) {
  const live = returnFinanceEffects(finance.returns, noReturnRequests);
  const h = await januaryHarness(SCOPE, { ...scenario.options, returnEffects: { onReturnAuthorized: (tx, _scope, ...rest) => live.onReturnAuthorized(tx, books.scope!, ...rest) } });
  h.at(scenario.at);
  const recorded = new Map<string, { mode: PriceTaxMode; recorded: SaleTaxSplit }>();
  const read = h.origins.read.bind(h.origins);
  h.origins.read = async (...args) => {
    const snapshot = await read(...args);
    const price = recorded.get(snapshot.id);
    return price ? { ...snapshot, payload: { ...snapshot.payload, origin: { ...originPayloadOf(snapshot), price } } } as typeof snapshot : snapshot;
  };
  const rowOf = async (id: string) => (await h.returnsBackend.transaction(SCOPE, (tx) => h.fiscal.repository.findById(tx, SCOPE, id)))!;
  /** Vende e emite a NF-e, com a composição do preço gravada como a venda gravaria. */
  const sell = async (command: Sale) => {
    const sale = await h.sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: h.key(), partyId: h.cliente.id, issueDate: scenario.issueDate, ...command });
    const origin = { kind: 'venda' as const, id: sale.id };
    if (scenario.mode) {
      const { mode } = scenario;
      const snapshot = await h.origins.read(null, SCOPE, origin, { actorId: h.actor().actorId });
      const draft = await buildOriginDraft(h.drafts, SCOPE, snapshot, 'nfe', MATRIZ);
      const { composition, input } = await h.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate: snapshot.factDate, draft, price: { mode } });
      recorded.set(sale.id, { mode, recorded: { compositionId: 'composicao-SINTETICO', compositionHash: 'a'.repeat(64), mode, payableCents: composition!.payableCents, netCents: composition!.netCents,
        cbsCents: composition!.cbsCents, ibsCents: composition!.ibsCents, lines: composition!.lines.map((line, lineIndex) => ({ itemId: input.items[lineIndex]!.itemId, lineIndex,
          netCents: line.net.totalCents, cbsCents: line.taxes.cbsCents, ibsCents: line.taxes.ibsUfCents + line.taxes.ibsMunCents, payableCents: line.payableCents })) } });
    }
    const seen = await h.service.preview(h.actor(), origin, { type: 'nfe' });
    const { document } = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: h.key() });
    const ids = Object.keys(await h.taxesOf(document.id));
    return { document: await rowOf(document.id), sold: ids.map((itemId, index) => ({ itemId, quantity: command.items[index]!.quantity })) };
  };
  return { h, sell, rowOf };
}

/** Soma por tributo e por parte da nota: tudo o que a original levou tem de voltar. */
async function breakdown(h: JanuaryHarness, rows: FiscalDocumentRow[]) {
  const sums = { ipi: 0, st: 0, produtos: 0, frete: 0, outras: 0, descontoDoCabecalho: 0, documento: 0, cbs: 0, ibs: 0 };
  for (const row of rows) {
    const calculation = await h.returnsBackend.transaction(SCOPE, (tx) => h.calculationSink.get(tx, SCOPE, row.calculationId));
    for (const item of calculation!.result.items) {
      const allocated = item.allocated as { freightCents: number; otherCents: number; discountCents: number };
      sums.produtos += item.grossCents as number;
      sums.frete += allocated.freightCents;
      sums.outras += allocated.otherCents;
      sums.descontoDoCabecalho += allocated.discountCents;
      for (const tax of item.taxes) {
        if (tax.taxKind === 'ipi') sums.ipi += tax.amountCents;
        if (tax.taxKind === 'icms_st') sums.st += tax.amountCents;
        if (tax.taxKind === 'cbs') sums.cbs += tax.amountCents;
        if (tax.taxKind === 'ibs_uf' || tax.taxKind === 'ibs_mun') sums.ibs += tax.amountCents;
      }
    }
    sums.documento += row.totals.documentCents;
  }
  return sums;
}

describe('sorteio: as partes devolvidas somam o que o cliente pagou', () => {
  it.each(SCENARIOS.map((scenario) => [scenario.label, scenario] as const))('%s', async (_label, scenario) => {
    const draw = drawer(scenario.seed);
    const finance = fiscalFinanceFixture();
    const undo = new FinanceReturnCancellationService({ ledger: finance.ledger, repository: finance.ledgerRepository, setup: finance.setup,
      titles: { titlesOf: async (_tx, scope, id) => linked.get(`${scope.companyId}:${id}`) ?? [] } });
    const linked = new Map<string, string[]>();
    const books: { scope: FinanceScope | null } = { scope: null };
    const wrong: unknown[] = [];
    let env = await openHarness(scenario, finance, books);
    let [cancelled, partsTotal] = [0, 0];
    for (let index = 0; index < SALES_PER_SCENARIO; index += 1) {
      if (index > 0 && index % SALES_PER_HARNESS === 0) env = await openHarness(scenario, finance, books);
      const { h, sell, rowOf } = env;
      const command = drawSale(draw, h.mesa.id);
      const { document, sold } = await sell(command);
      const paid = paidOf(document);
      // O título da venda, em até 3 parcelas: abater as partes zera o que o cliente deve, sem sobrar crédito.
      const scope = await finance.freshScope();
      books.scope = scope;
      const slices = Math.min(3, paid);
      const title = await finance.saleTitle(scope, { installments: Array.from({ length: slices }, (_, slice) => Math.floor(paid / slices) + (slice < paid % slices ? 1 : 0)) });
      finance.linkTitles(scope, document.id, [title.document.id]);
      const parts = drawParts(draw, sold);
      partsTotal += parts.length;
      const rows: FiscalDocumentRow[] = [];
      const redo = parts.length > 2 && draw.chance(0.25) ? draw.between(0, parts.length - 2) : -1;
      for (const [order, part] of parts.entries()) {
        const back = await h.giveBack(document.id, part);
        if (order !== redo) rows.push(await rowOf(back.document.id));
        else {
          // Foi engano: a nota do meio é cancelada e as mesmas quantidades voltam só no fim.
          const following = await h.giveBack(document.id, parts[order + 1]!);
          rows.push(await rowOf(following.document.id));
          await h.cancel(back.document.id);
          linked.set(`${scope.companyId}:${back.document.id}`, [title.document.id]);
          await undo.undoReturn(undefined, scope, { fiscalDocumentId: back.document.id, originalDocumentId: document.id, happenedOn: scenario.issueDate, cancelledBy: null });
          parts[order + 1] = part;
          cancelled += 1;
        }
      }
      const returned = rows.map(paidOf);
      const [before, after] = [await breakdown(h, [document]), await breakdown(h, rows)];
      let open = 0;
      for (const row of title.installments) {
        const now = await finance.installment(scope, row.id);
        open += now.amountCents - now.paidCents;
      }
      const credits = (await Promise.all(rows.map((row) => finance.ledgerRepository.findDocumentsByOrigin(undefined, scope, ['nota_fiscal'], row.id)))).flat();
      const sum = returned.reduce((total, value) => total + value, 0);
      // Até 2026 a CBS e o IBS são só informativos, e a devolução refaz a conta sem PIS e COFINS (R-27-30): não entram na comparação.
      if (scenario.at === DECEMBER) for (const side of [before, after]) Object.assign(side, { cbs: 0, ibs: 0 });
      if (sum !== paid || open !== 0 || credits.length > 0 || JSON.stringify(before) !== JSON.stringify(after)) {
        wrong.push({ venda: index, pago: paid, devolvido: sum, partes: returned, aberto: open, creditos: credits.length, original: before, devolucoes: after, refeita: redo, command });
      }
    }
    expect(cancelled).toBeGreaterThan(0);
    expect(partsTotal).toBeGreaterThan(SALES_PER_SCENARIO * 2);
    expect(wrong.slice(0, 5), `${wrong.length} de ${SALES_PER_SCENARIO} vendas com diferença`).toEqual([]);
  }, Math.max(120_000, SALES_PER_SCENARIO * 3_000));
});
