import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { returnFinanceEffects } from '../api/src/fiscal/events/returns/index.js';
import { buildOriginDraft, originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { noReturnRequests } from './helpers/fiscal-return-harness.js';
import { fiscalFinanceFixture } from './helpers/fiscal-finance-fixture.js';
import { JANUARY, januaryHarness } from './helpers/fiscal-january-harness.js';

import type { FiscalDocumentRow } from '../api/src/fiscal/issuance/index.js';
import type { FiscalPreview } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { PriceTaxMode, SaleTaxSplit } from '../shared/src/price-tax.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * R27-B6 (P7): devolução de venda com o preço composto. A nota de devolução leva os valores da nota original, sem conta nova; o cliente
 * recebe de volta o que pagou, em centavos, e o financeiro desfaz a receita e o imposto cada um no seu lugar. A trava é aberta só neste
 * teste, por um arquivo de liberação em memória. Provedor falso: "autorizada" aqui não é SEFAZ. Dados SINTETICOS.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original() as { default: Record<string, unknown> }).default;
  return { default: { ...file, liberacoes: ['inclui', 'sem'].map((modoPreco) => ({ contribuinte: 'lucro_presumido', modelo: 'nfe', modoPreco, finalidades: ['normal', 'devolucao'],
    emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-22' })) } };
});

const SCOPE = { tenantId: 'tenant-SINTETICO-r27p7', companyId: 'company-SINTETICO-r27p7' };
const recorded = new Map<string, { mode: PriceTaxMode; recorded?: SaleTaxSplit }>();
let h: JanuaryHarness;

/** A composição que a venda gravaria, tirada da prévia da própria nota. */
function splitOf(preview: FiscalPreview): SaleTaxSplit {
  const { composition } = preview;
  const lines = composition!.lines.map((line, lineIndex) => ({ itemId: preview.input.items[lineIndex]!.itemId, lineIndex, netCents: line.net.totalCents, cbsCents: line.taxes.cbsCents,
    ibsCents: line.taxes.ibsUfCents + line.taxes.ibsMunCents, payableCents: line.payableCents }));
  return { compositionId: 'composicao-SINTETICO', compositionHash: 'a'.repeat(64), mode: composition!.mode, payableCents: composition!.payableCents, netCents: composition!.netCents,
    cbsCents: composition!.cbsCents, ibsCents: composition!.ibsCents, lines };
}

async function vender(mode: PriceTaxMode) {
  const sale = await h.sales.create(h.salesContext(), { kind: 'venda', idempotencyKey: h.key(), partyId: h.cliente.id, issueDate: '2027-03-15', discount: { type: 'valor', value: 1_000 }, freightCents: 1_500,
    items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_337 }, { itemId: h.mesa.id, quantity: '1', unitPriceCents: 5_000 }] });
  const origin = { kind: 'venda' as const, id: sale.id };
  const snapshot = await h.origins.read(null, SCOPE, origin, { actorId: h.actor().actorId });
  const draft = await buildOriginDraft(h.drafts, SCOPE, snapshot, 'nfe', MATRIZ);
  const split = splitOf(await h.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate: snapshot.factDate, draft, price: { mode } }));
  recorded.set(sale.id, { mode, recorded: split });
  const seen = await h.service.preview(h.actor(), origin, { type: 'nfe' });
  const { document } = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: seen.previewHash, idempotencyKey: h.key() });
  return { sale, split, document, items: split.lines.map((line) => line.itemId) };
}
const notaDe = async (id: string): Promise<FiscalDocumentRow> => (await h.returnsBackend.transaction(SCOPE, (tx) => h.fiscal.repository.findById(tx, SCOPE, id)))!;
const pago = (row: FiscalDocumentRow) => row.totals.payableCents ?? row.totals.documentCents;
const tributos = (row: FiscalDocumentRow) => pago(row) - row.totals.documentCents;

beforeEach(async () => {
  recorded.clear();
  h = await januaryHarness(SCOPE, { rules: [{ id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
    etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' }] });
  h.at(JANUARY);
  const read = h.origins.read.bind(h.origins);
  h.origins.read = async (...args) => {
    const snapshot = await read(...args);
    const price = recorded.get(snapshot.id);
    return price ? { ...snapshot, payload: { ...snapshot.payload, origin: { ...originPayloadOf(snapshot), price } } } as typeof snapshot : snapshot;
  };
});

describe('devolução de venda com o preço composto', () => {
  it.each(['inclui', 'sem'] as const)('preço "%s": a devolução total vale o que o cliente pagou, com os mesmos tributos', async (mode) => {
    const venda = await vender(mode);
    const original = await notaDe(venda.document.id);
    expect(pago(original)).toBe(venda.split.payableCents);
    const [a, b] = venda.items as [string, string];
    const volta = await h.giveBack(venda.document.id, [{ itemId: a, quantity: '3' }, { itemId: b, quantity: '1' }]);
    const nota = await notaDe(volta.document.id);
    expect(pago(nota)).toBe(venda.split.payableCents);
    expect(tributos(nota)).toBe(venda.split.cbsCents + venda.split.ibsCents);
    const [enviada, devolvida] = [h.provider.issued.at(-2)!, h.provider.issued.at(-1)!].map((call) => call.document as { itens: Array<Record<string, unknown>>; cabecalho: unknown });
    const partes = (row: Record<string, unknown>) => ({ quantidade: row.quantidade, valorBrutoCents: row.valorBrutoCents, descontoCents: row.descontoCents, rateio: row.rateio, valorUnitarioCents: row.valorUnitarioCents, valorUnitarioDec: row.valorUnitarioDec });
    expect(devolvida!.itens.map(partes)).toEqual(enviada!.itens.map(partes));
    expect(devolvida!.cabecalho).toEqual(enviada!.cabecalho);
  });

  it.each(['inclui', 'sem'] as const)('preço "%s": as parciais somam a original em centavos, em qualquer ordem', async (mode) => {
    const venda = await vender(mode);
    const [a, b] = venda.items as [string, string];
    const notas: FiscalDocumentRow[] = [];
    for (const lines of [[{ itemId: a, quantity: '1' }], [{ itemId: b, quantity: '1' }, { itemId: a, quantity: '0.5' }], [{ itemId: a, quantity: '1.5' }]]) {
      notas.push(await notaDe((await h.giveBack(venda.document.id, lines)).document.id));
    }
    expect(notas.reduce((sum, row) => sum + pago(row), 0)).toBe(venda.split.payableCents);
    expect(notas.reduce((sum, row) => sum + tributos(row), 0)).toBe(venda.split.cbsCents + venda.split.ibsCents);
  });

  it('composição que não é a da nota autorizada: recusa, sem devolver valor que não foi faturado', async () => {
    const venda = await vender('inclui');
    recorded.set(venda.sale.id, { mode: 'inclui', recorded: { ...venda.split, lines: venda.split.lines.map((line) => ({ ...line, payableCents: line.payableCents + 1 })) } });
    await expect(h.returns.preview(h.actor(), h.refOf(venda.document.id), { lines: [{ itemId: venda.items[0]!, quantity: '1' }] })).rejects.toMatchObject({ code: 'FISCAL_RETURN_ORIGINAL_CHANGED' });
  });

  it('o aviso ao financeiro leva o que o cliente pagou e quanto disso é imposto', async () => {
    const avisos: unknown[] = [];
    const effects = returnFinanceEffects({ recordReturn: async (_tx, _scope, input) => { avisos.push(input); return { outcome: 'abatimento', replayed: false }; } }, noReturnRequests);
    const nota = { id: 'devolucao-1', origin: { kind: 'devolucao', id: 'pedido-1' }, referencedDocumentId: 'original-1', environment: 'simulacao', factDate: '2027-03-15',
      totals: { documentCents: 100_000, withheldCents: 0, expectedNetCents: 108_610, payableCents: 108_610 } };
    await effects.onReturnAuthorized(undefined, SCOPE, nota as never, { cbsIbsCents: 8_610, otherOnTopCents: 0 });
    expect(avisos).toEqual([{ fiscalDocumentId: 'devolucao-1', originalDocumentId: 'original-1', amountCents: 108_610, factDate: '2027-03-15', taxes: { cbsIbsCents: 8_610, otherOnTopCents: 0 } }]);
  });
});

describe('o financeiro desfaz a receita e o imposto cada um no seu lugar', () => {
  async function titulo(input: { separado: boolean; parcelas: number[]; pagas?: number }) {
    const fx = fiscalFinanceFixture();
    const scope = await fx.freshScope();
    const categoria = async (key: 'cbs_ibs_cobrados' | 'ipi_st_cobrados') => (await fx.setup.ensureSystemCategory(undefined, scope, key)).id;
    const vendas = (await fx.setup.categoryBySystemKey(undefined, scope, 'vendas_produtos')).id;
    const total = input.parcelas.reduce((sum, value) => sum + value, 0);
    const venda = await fx.ledger.createDocument(undefined, { actorId: 'sistema:venda-SINTETICO', access: 'system', via: 'venda' }, scope, {
      direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2026-12-20', origin: 'venda', originRef: randomUUID(), ownerId: 'pessoa-SINTETICO',
      allocations: input.separado ? [{ categoryId: vendas, amountCents: total - 8_610 }, { categoryId: await categoria('cbs_ibs_cobrados'), amountCents: 8_610 }] : [{ categoryId: vendas, amountCents: total }],
      installments: input.parcelas.map((amountCents, index) => ({ dueDate: `2027-0${index + 3}-10`, amountCents })), idempotencyKey: `venda-SINTETICO-${randomUUID()}` });
    for (const row of venda.installments.slice(0, input.pagas ?? 0)) await fx.settle(scope, row.id, { principalCents: row.amountCents });
    const original = randomUUID();
    fx.linkTitles(scope, original, [venda.document.id]);
    const nomes = async () => new Map((await fx.setup.listCategories(undefined, scope)).map((row) => [row.id, row.systemKey ?? row.name]));
    /** Competência por categoria: receber soma, pagar diminui. */
    const razao = async () => {
      const [names, totals] = [await nomes(), {} as Record<string, number>];
      for (const row of await fx.ledgerRepository.listEntries(undefined, scope, {})) if (row.basis === 'competencia') totals[names.get(row.categoryId ?? '')!] = (totals[names.get(row.categoryId ?? '')!] ?? 0) + row.amountCents;
      return totals;
    };
    const devolver = (amountCents: number, taxes?: { cbsIbsCents: number; otherOnTopCents: number }) =>
      fx.returns.recordReturn(undefined, scope, { fiscalDocumentId: randomUUID(), originalDocumentId: original, amountCents, factDate: '2026-12-20', ...(taxes ? { taxes } : {}) });
    return { razao, devolver };
  }

  it('título aberto em três parcelas: a devolução total zera a receita e zera o imposto', async () => {
    const t = await titulo({ separado: true, parcelas: [36_204, 36_203, 36_203] });
    expect(await t.devolver(108_610, { cbsIbsCents: 8_610, otherOnTopCents: 0 })).toMatchObject({ outcome: 'abatimento' });
    expect(await t.razao()).toEqual({ vendas_produtos: 100_000, cbs_ibs_cobrados: 0, devolucoes_notas: -100_000 });
  });

  it('título com parte paga: abatimento e crédito somam o imposto da nota, sem centavo perdido', async () => {
    const t = await titulo({ separado: true, parcelas: [36_204, 36_203, 36_203], pagas: 2 });
    expect(await t.devolver(108_610, { cbsIbsCents: 8_610, otherOnTopCents: 0 })).toMatchObject({ outcome: 'misto' });
    const { cbs_ibs_cobrados: cobrado, cbs_ibs_recolhidos: devolvido, ...resto } = await t.razao();
    expect(resto).toEqual({ vendas_produtos: 100_000, devolucoes_notas: -100_000 });
    expect(cobrado! + devolvido!).toBe(0);
  });

  it('título de antes, sem a separação: tudo na devolução, como sempre', async () => {
    const t = await titulo({ separado: false, parcelas: [108_610] });
    await t.devolver(108_610, { cbsIbsCents: 8_610, otherOnTopCents: 0 });
    expect(await t.razao()).toEqual({ vendas_produtos: 108_610, devolucoes_notas: -108_610 });
  });
});
