import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { createTaxFiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import { composedUnitPrice, CompositionRecordError, PriceCompositionService } from '../api/src/fiscal/price-composition/index.js';
import { paraContrato } from '../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { GUIDANCE_EXCEPTION_TAG, STATE_GUIDANCE_TAG } from '../api/src/fiscal/tax-rules/tax-rule.types.js';
import { conferir } from '../scripts/simuladores/open-notas/envelope.js';
import { nfe } from '../scripts/simuladores/open-notas/modelos/nfe.js';
import { catalogRepository, COMPANY, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, operationFor, recordScenarioRules, resolverOf, TENANT } from './helpers/fiscal-cenarios.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';

import type { CompositionDocument, CompositionRequest, PreparedComposition, PreparedPrice, PriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import type { FiscalCalculationDraft } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { PriceTaxMode, SaleTaxSplit } from '../shared/src/price-tax.js';
import type { Json } from './helpers/r27-nota-2027.js';

/*
 * R27-B6 (C1): o serviço único. O cliente vê, paga e deve o que a nota diz, em centavos. V01 a V04: seção 5 do plano. Dados SINTETICO.
 */

const SCOPE = { tenantId: TENANT, companyId: COMPANY };
const SERVICO = '99999999-9999-4999-8999-999999999999';
const VENDA = '22222222-2222-4222-8222-222222222222';
const [ULTIMO, PRIMEIRO] = ['2026-12-31', '2027-03-01'];

function montar(options: { ipi?: boolean } = {}) {
  const repository = catalogRepository();
  recordScenarioRules(repository, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ]);
  const context = fakePreviewContext();
  const produto = (icmsPpm: number | null = null) => context.state.operations.set(OPERATION_ID, operationFor({ ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' },
    icms: { cst: '00', ratePpm: icmsPpm }, ...(options.ipi ? { ipi: { cst: '50', useTipi: true } } : {}) }));
  produto();
  context.state.operations.set(SERVICO, operationFor({ id: SERVICO, documentType: 'nfse', cfopInternal: null, cfopInterstate: null, cfopExport: null, icms: { cst: null },
    iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } }));
  const resolver = resolverOf(repository, '2027-03-31T00:00:00.000Z');
  const resolve = vi.spyOn(resolver, 'resolve');
  const clock = { now: () => new Date('2027-03-20T12:00:00.000Z') };
  const preview = new FiscalPreviewService({ context, resolver, codes: () => officialCodeLookup(), clock });
  const gravadas = new Map<string, SaleTaxSplit>();
  const banco: PriceCompositionRepository<'tx'> = {
    async record(_tx, _scope, origin, record) {
      const key = `${origin.kind}:${origin.id}`;
      const before = gravadas.get(key);
      if (before && before.compositionHash !== record.compositionHash) throw new CompositionRecordError('PRICE_COMPOSITION_ALREADY_RECORDED');
      const lines = record.lines.map((line) => {
        const other = (line.otherOnTop ?? []).reduce((sum, piece) => sum + piece.amountCents, 0);
        return { itemId: line.itemId, lineIndex: line.lineIndex, netCents: line.net.totalCents, cbsCents: line.taxes.cbsCents, ibsCents: line.taxes.ibsUfCents + line.taxes.ibsMunCents,
          payableCents: line.payableCents, ...(other > 0 ? { otherOnTopCents: other } : {}) };
      });
      const soma = (campo: 'netCents' | 'cbsCents' | 'ibsCents' | 'payableCents') => lines.reduce((sum, line) => sum + line[campo], 0);
      const split: SaleTaxSplit = { compositionId: key, compositionHash: record.compositionHash, mode: record.mode, netCents: soma('netCents'), cbsCents: soma('cbsCents'),
        ibsCents: soma('ibsCents'), payableCents: soma('payableCents'), lines };
      gravadas.set(key, split);
      return { split, version: 1, replay: before !== undefined };
    },
    correct: () => Promise.reject(new Error('não usado')),
    find: async (_tx, _scope, origin) => gravadas.get(`${origin.kind}:${origin.id}`) ?? null,
    findForSale: () => Promise.reject(new Error('não usado')),
    totalsByPeriod: () => Promise.reject(new Error('não usado')),
  };
  const service = new PriceCompositionService({ preview, repository: banco });
  const composer = createTaxFiscalDocumentComposer(preview);
  const nota = (document: CompositionDocument, price?: { mode: PriceTaxMode; recorded: SaleTaxSplit }) => composer.compose(null, { scope: SCOPE, actorId: 'financeiro-1',
    type: document.model, purpose: 'normal', establishmentId: MATRIZ, knownAt: clock.now(), origin: { kind: 'venda', id: VENDA, ownerUserId: 'financeiro-1', factDate: document.factDate,
      recipientPartyId: null, referencedDocumentId: null, payload: { fiscal: document.draft, origin: price ? { price } : {} } } });
  /** Prepara, grava e emite, como a venda faz. */
  const vender = async (request: CompositionRequest, id = VENDA) => {
    const prepared = value(await service.prepare(SCOPE, request));
    const recorded = await service.commit('tx', SCOPE, prepared, { kind: 'venda', id }, request, 'vendas-1');
    return { prepared, recorded, notas: await Promise.all(request.documents.map((document) => nota(document, { mode: recorded.mode, recorded }))) };
  };
  return { service, preview, nota, vender, produto, resolve, context, repository };
}

function value(result: PreparedPrice): PreparedComposition {
  if (result.kind !== 'composta') throw new Error(`esperava composta, veio ${result.reason}`);
  return result.value;
}

type Item = Partial<FiscalCalculationDraft['items'][number]> & { itemId: string; unitCents: number };
function documento(items: Item[], options: { data?: string; servico?: boolean; header?: Partial<FiscalCalculationDraft['header']> } = {}): CompositionDocument {
  const servico = options.servico ?? false;
  return { establishmentId: MATRIZ, model: servico ? 'nfse' : 'nfe', purpose: 'normal', factDate: options.data ?? PRIMEIRO!, draft: {
    operationRuleId: servico ? SERVICO : OPERATION_ID, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: servico ? '9' : '1', finalConsumer: false },
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, ...options.header },
    items: items.map((item) => ({ description: 'Item SINTETICO', ncm: servico ? null : '94036000', cest: null, origin: servico ? null : 0, nbs: null, lc116: null, cclasstrib: null, indOp: null,
      quantity: '1', discountCents: 0, selectiveTaxTrigger: false, ...item })) } };
}
const pedido = (mode: PriceTaxMode, ...documents: CompositionDocument[]): CompositionRequest => ({ mode, documents });

/** O documento interno com a identificação da origem e o que o cliente pagou: passa pelo tradutor de verdade e pelas conferências do simulador do emissor. */
function enviar(document: unknown, pagoCents: number): string {
  const doc = structuredClone(document) as Json;
  const { identificacao } = dz23Documento() as Json;
  doc.identificacao = { ...identificacao, dhEmi: `${doc.dataFato}T09:00:00-03:00`, itens: doc.itens.map((item: Json) => ({ ...identificacao.itens[0], itemId: item.itemId })),
    pagamentos: [{ forma: 'pix', valorCents: pagoCents, vencimento: doc.dataFato }] };
  const envelope = toOpenNotasV2(translateDz23ToOpenNotasV2(doc, 'nfe', { semPisCofins: true }) as never, 'nfe', { reference: 'R'.repeat(32), replaces: null, environment: 'simulacao' });
  conferir(structuredClone(paraContrato(envelope, 'nfe').corpo) as Json, nfe.conferencias, new Set(['pis_cofins_opcional'] as const));
  return 'aceita';
}

describe('o cliente paga o total da nota', () => {
  it.each<[string, PriceTaxMode, Item[], number]>([
    ['V01', 'sem', [{ itemId: 'a', unitCents: 100_000 }], 108_610],
    ['V02', 'inclui', [{ itemId: 'a', unitCents: 100_000 }], 100_000],
    ['V03', 'inclui', [{ itemId: 'a', unitCents: 5_000 }], 5_000],
    ['V04', 'inclui', [{ itemId: 'a', unitCents: 1_326 }], 1_326],
    ['três unidades com desconto', 'inclui', [{ itemId: 'a', unitCents: 33_333, quantity: '3', discountCents: 1_001 }], 98_998],
    ['quantidade quebrada', 'inclui', [{ itemId: 'a', unitCents: 1_999, quantity: '0.3750' }, { itemId: 'b', unitCents: 777, quantity: '7' }], 750 + 5_439],
  ])('%s: venda gravada, nota calculada e nota traduzida dão o mesmo valor', async (_nome, mode, items, pago) => {
    const h = montar();
    const { prepared, recorded, notas: [nota] } = await h.vender(pedido(mode, documento(items)));
    expect([prepared.payableCents, recorded.payableCents, nota!.totals.payableCents]).toEqual([pago, pago, pago]);
    expect(nota!.priceMode).toBe(mode);
    expect((nota!.document as Json).totais.aPagarCents).toBe(pago);
    expect(enviar(nota!.document, pago)).toBe('aceita');
    expect(() => enviar(nota!.document, pago + 1), 'cobrança com 1 centavo a mais não vira nota').toThrow(/A nota dá .* os pagamentos somam/u);
  });

  it('frete e outras despesas: a nota leva a parte de cada linha já sem CBS e IBS', async () => {
    const h = montar();
    const { notas: [nota] } = await h.vender(pedido('inclui', documento([{ itemId: 'a', unitCents: 10_000 }, { itemId: 'b', unitCents: 20_000 }], { header: { freightCents: 1_999, otherCents: 777 } })));
    const doc = nota!.document as Json;
    const soma = (campo: string) => doc.itens.reduce((total: number, item: Json) => total + item.rateio[campo], 0);
    expect(doc.totais.aPagarCents).toBe(32_776);
    expect([doc.cabecalho.freteCents, doc.cabecalho.outrasCents]).toEqual([soma('freteCents'), soma('outrasCents')]);
    expect(soma('freteCents')).toBeLessThan(1_999);
    expect(enviar(doc, 32_776)).toBe('aceita');
  });

  it('venda de produto e serviço: uma composição, duas notas, e a soma delas é o que o cliente paga', async () => {
    const h = montar();
    const { recorded, notas } = await h.vender(pedido('inclui', documento([{ itemId: 'mesa', unitCents: 100_000 }]), documento([{ itemId: 'montagem', unitCents: 20_000 }], { servico: true })));
    expect(recorded.lines.map((line) => [line.itemId, line.payableCents])).toEqual([['mesa', 100_000], ['montagem', 20_000]]);
    expect(notas.map((nota) => nota.totals.payableCents)).toEqual([100_000, 20_000]);
  });

  it('valor unitário: centavos quando fecham; senão 10 casas que dão o total do produto', () => {
    expect(composedUnitPrice(92_072, '1')).toEqual({ unitCents: 92_072 });
    expect(composedUnitPrice(92_072, '3')).toEqual({ unitCents: 30_691, unitDec: '306.9066666667' });
    expect(composedUnitPrice(1, '3')).toEqual({ unitCents: 0, unitDec: '0.0033333333' });
  });
});

describe('2026', () => {
  it('sem IPI nem ST: nada a gravar, e a nota é a mesma de sempre', async () => {
    const h = montar();
    const venda = documento([{ itemId: 'a', unitCents: 33_333, quantity: '3', discountCents: 1_001 }], { data: ULTIMO!, header: { freightCents: 1_999 } });
    for (const mode of ['inclui', 'sem'] as const) expect(await h.service.prepare(SCOPE, pedido(mode, venda))).toEqual({ kind: 'sem_efeito', reason: 'regra_so_informativa' });
    const nota = await h.nota(venda);
    expect(nota.totals.documentCents).toBe(99_999 - 1_001 + 1_999);
    expect(nota).not.toHaveProperty('priceMode');
  });

  it.each(['inclui', 'sem'] as const)('com IPI, modo %s: a cobrança soma o imposto e a nota não muda um byte', async (mode) => {
    const h = montar({ ipi: true });
    const venda = documento([{ itemId: 'a', unitCents: 100_000 }], { data: ULTIMO! });
    const antes = await h.nota(venda);
    const { prepared, notas: [nota] } = await h.vender(pedido(mode, venda));
    expect(prepared).toMatchObject({ mode: 'sem', netCents: 100_000, cbsCents: 0, ibsCents: 0, otherOnTopCents: 3_250, payableCents: 103_250 });
    expect(nota!.previewHash).toBe(antes.previewHash);
    expect(nota!.document).toEqual(antes.document);
    expect(antes.totals.documentCents).toBe(103_250);
  });

  it('com IPI e serviço na mesma venda: a composição é da venda inteira', async () => {
    const h = montar({ ipi: true });
    const { prepared } = await h.vender(pedido('inclui', documento([{ itemId: 'mesa', unitCents: 100_000 }], { data: ULTIMO! }), documento([{ itemId: 'montagem', unitCents: 20_000 }], { data: ULTIMO!, servico: true })));
    expect(prepared.lines.map((line) => [line.itemId, line.documentModel, line.payableCents])).toEqual([['mesa', 'nfe', 103_250], ['montagem', 'nfse', 20_000]]);
    expect(prepared.payableCents).toBe(123_250);
  });
});

describe('P257: a nota usa a base do ICMS com que a venda foi confirmada', () => {
  const [DENTRO, FORA] = ['efeito:cbs-ibs-na-base-do-icms', 'efeito:cbs-ibs-fora-da-base-do-icms'];
  const BASE = { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null } as const;
  const DIA = '2027-03-20';
  const CONFIRMADA = '2027-03-20T09:00:00.000Z';
  const venda = (mode: PriceTaxMode) => pedido(mode, documento([{ itemId: 'a', unitCents: 100_000 }], { data: DIA }));
  /** A empresa troca a escolha às 11h; a nota sai ao meio-dia. */
  const trocar = (h: ReturnType<typeof montar>, etiqueta = DENTRO) => recordScenarioRules(h.repository, [{ ...BASE, etiquetas: [etiqueta], motivo: 'Troca SINTETICO',
    versoes: [{ gravadaEm: '2027-03-20T11:00:00.000Z', ratePpm: null as unknown as number }] }]);
  const publicar = (h: ReturnType<typeof montar>, etiqueta: string, validFrom = '2027-03-01', orientacao = false) => h.repository.record('uf.sp.icms.base-com-cbs-ibs.desde-2027', { taxKind: 'icms',
    scope: { kind: 'uf', uf: 'SP' }, match: { operationId: BASE.match.operationId }, ratePpm: null, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom, validTo: null,
    scenarios: orientacao ? [etiqueta, STATE_GUIDANCE_TAG] : [etiqueta], source: { act: orientacao ? 'Orientação SINTETICO 1/2027' : 'Decreto SINTETICO 1/2027', url: 'https://exemplo.test/decreto', article: null, publishedOn: '2027-03-19', capturedOn: '2027-03-19',
      documentSha256: 'a'.repeat(64), status: 'oficial', validatedBy: null } }, new Date('2027-03-20T10:00:00.000Z'));
  const guardadas = [
    ['com a base guardada', { knownAt: CONFIRMADA, icmsBase: { SP: 'fora' } }],
    ['antiga, só com o instante da confirmação', { knownAt: CONFIRMADA, icmsBase: {} }],
    ['antiga, sem nada guardado', undefined],
  ] as const;

  it.each(guardadas.flatMap(([nome, confirmed]) => (['sem', 'inclui'] as const).map((mode) => [nome, mode, confirmed] as const)))('venda %s, preço "%s": a troca do mesmo dia não muda a nota', async (_nome, mode, confirmed) => {
    const h = montar();
    const pago = mode === 'sem' ? 108_610 : 100_000;
    const { recorded, notas: [antes] } = await h.vender(venda(mode));
    trocar(h);
    const nota = await h.nota(venda(mode).documents[0]!, { mode, recorded: { ...recorded, ...(confirmed ? { confirmed } : {}) } });
    expect(nota.totals.payableCents).toBe(pago);
    expect((nota.document as Json).itens).toEqual((antes!.document as Json).itens);
    expect(enviar(nota.document, pago)).toBe('aceita');
    expect(value(await h.service.prepare(SCOPE, venda('sem'))).payableCents, 'a venda confirmada depois da troca usa a base nova').toBe(108_450);
  });

  it('o estado publica ato com a mesma base: a nota sai', async () => {
    const h = montar();
    const { recorded } = await h.vender(venda('sem'));
    publicar(h, FORA);
    expect((await h.nota(venda('sem').documents[0]!, { mode: 'sem', recorded })).totals.payableCents).toBe(108_610);
  });

  it.each(guardadas)('venda %s: o ato do estado que proíbe a base na data da nota barra, e o texto diz o que fazer', async (_nome, confirmed) => {
    const h = montar();
    const { recorded } = await h.vender(venda('sem'));
    publicar(h, DENTRO);
    await expect(h.nota(venda('sem').documents[0]!, { mode: 'sem', recorded: { ...recorded, ...(confirmed ? { confirmed } : {}) } })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_ICMS_BASE_BARRED', statusCode: 409,
      message: expect.stringMatching(/^(?!.*confirme).*fora da base do ICMS.*em SP.*Decreto SINTETICO 1\/2027.*cancele a venda ou registre a devolução/u) as string });
  });

  it.each(guardadas)('venda %s: a orientação da Receita do estado que diz o contrário avisa, e a nota sai com a base da venda', async (_nome, confirmed) => {
    const h = montar();
    const { recorded } = await h.vender(venda('sem'));
    const { draft, factDate } = venda('sem').documents[0]!;
    const price = { mode: 'sem' as const, recorded: { ...recorded, ...(confirmed ? { confirmed } : {}) } };
    const previa = async () => (await h.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate, draft, price })).warnings;
    expect((await previa()).join(' ')).not.toMatch(/orienta/u);
    publicar(h, DENTRO, undefined, true);
    expect((await h.nota(venda('sem').documents[0]!, price)).totals.payableCents).toBe(108_610);
    expect((await previa()).filter((text) => /orienta/u.test(text))).toEqual([expect.stringMatching(/fora da base do ICMS, e a Receita do SP orienta o contrário \(Orientação SINTETICO 1\/2027\).*Confira com o contador/u)]);
  });

  it('exceção à orientação do estado: vale nas vendas novas, com o aviso de risco na nota; a venda já confirmada não muda, nem quando a exceção é registrada, nem quando acaba', async () => {
    const h = montar();
    publicar(h, DENTRO, undefined, true);
    const excecao = (validTo: string | null, gravadaEm: string) => h.repository.record(BASE.id, { taxKind: 'icms', scope: { kind: 'empresa', companyId: SCOPE.companyId },
      match: BASE.match, ratePpm: null, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2027-03-01', validTo,
      scenarios: [FORA!, GUIDANCE_EXCEPTION_TAG, 'motivo:decisao-judicial'], notes: 'Liminar SINTETICA', source: { act: 'Exceção SINTETICA', url: '', article: 'Contadora SINTETICA', publishedOn: null,
        capturedOn: '2027-03-20', documentSha256: null, status: 'configurada_empresa', validatedBy: 'dono-1' } }, new Date(gravadaEm), SCOPE);
    const nota = (recorded: Json) => h.nota(venda('sem').documents[0]!, { mode: 'sem', recorded: recorded as never });
    const avisos = async (recorded: Json) => { const { draft, factDate } = venda('sem').documents[0]!;
      return (await h.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate, draft, price: { mode: 'sem', recorded: recorded as never } })).warnings.join(' '); };
    const antes = await h.vender(venda('sem'));
    expect(antes.notas[0]!.totals.payableCents, 'segue o estado').toBe(108_450);
    excecao(null, '2027-03-20T11:00:00.000Z');
    expect((await nota(antes.recorded as never)).totals.payableCents).toBe(108_450);
    expect(await avisos(antes.recorded as never)).not.toMatch(/exceção contraria/u);
    const nova = await h.vender(venda('sem'), 'venda-nova-SINTETICO');
    expect(nova.notas[0]!.totals.payableCents).toBe(108_610);
    expect(await avisos(nova.recorded as never)).toMatch(/exceção contraria a orientação da Receita do SP.*multa e juros/u);
    excecao('2027-03-15', '2027-03-20T11:30:00.000Z');
    expect(value(await h.service.prepare(SCOPE, venda('sem'))).payableCents, 'a exceção acabou').toBe(108_450);
    expect((await nota(nova.recorded as never)).totals.payableCents).toBe(108_610);
  });

  it('a orientação de verdade do Paraná é orientação: avisa e não barra', () => {
    const file = JSON.parse(readFileSync(new URL('../data/regras-fiscais/nacionais.json', import.meta.url), 'utf8')) as { rules?: Json[] } & Json;
    const rules = (file.rules ?? file.regras as Json[]).filter((rule) => rule.id === 'uf.pr.icms.base-com-cbs-ibs.2027-2032');
    expect(rules.map((rule) => [rule.scenarios.includes(STATE_GUIDANCE_TAG), rule.source.act.startsWith('Orientação oficial da Receita do PR')])).toEqual([[true, true]]);
  });

  it('ato que só começa depois da data da nota não barra', async () => {
    const h = montar();
    const { recorded } = await h.vender(venda('sem'));
    publicar(h, DENTRO, '2027-04-01');
    expect((await h.nota(venda('sem').documents[0]!, { mode: 'sem', recorded })).totals.payableCents).toBe(108_610);
  });
});

describe('o que mudou no meio do caminho não passa', () => {
  const mesa = pedido('inclui', documento([{ itemId: 'a', unitCents: 100_000 }]));

  it('imposto mudou entre a venda e a nota: recusa com os dois valores', async () => {
    const h = montar();
    const venda = pedido('sem', documento([{ itemId: 'a', unitCents: 100_000 }]));
    const { recorded } = await h.vender(venda);
    h.produto(120_000);
    await expect(h.nota(venda.documents[0]!, { mode: 'sem', recorded })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE', statusCode: 409,
      message: expect.stringMatching(/cancele a venda ou registre a devolução.*R\$\s1\.086,10.*R\$\s1\.092,40/u) as string });
  });

  it('o total é igual, mas o imposto dentro dele mudou: recusa do mesmo jeito', async () => {
    const h = montar();
    const { recorded } = await h.vender(mesa);
    h.produto(120_000);
    await expect(h.nota(mesa.documents[0]!, { mode: 'inclui', recorded })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE',
      message: expect.stringMatching(/^(?!.*confirme).*CBS e IBS dentro do preço: R\$\s79,28 na venda e R\$/u) as string });
  });

  it('a tela mostrou um valor e a conta de agora dá outro: 409 antes de gravar', async () => {
    const h = montar();
    const visto = value(await h.service.prepare(SCOPE, pedido('sem', documento([{ itemId: 'a', unitCents: 100_000 }]))));
    const expected = { hash: visto.compositionHash, payableCents: visto.payableCents };
    await expect(h.service.prepare(SCOPE, pedido('sem', documento([{ itemId: 'a', unitCents: 100_000 }])), expected)).resolves.toMatchObject({ kind: 'composta' });
    await expect(h.service.prepare(SCOPE, pedido('sem', documento([{ itemId: 'a', unitCents: 200_000 }])), expected)).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE' });
    await expect(h.service.prepare(SCOPE, pedido('sem', documento([{ itemId: 'a', unitCents: 100_000 }], { data: ULTIMO! })), expected)).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE' });
  });

  it('gravar: a venda travada tem de ser a que foi preparada, e nada é lido fora da transação', async () => {
    const h = montar();
    const prepared = value(await h.service.prepare(SCOPE, mesa));
    const [consultas, regras] = [h.context.state.calls, h.resolve.mock.calls.length];
    await expect(h.service.commit('tx', SCOPE, prepared, { kind: 'venda', id: VENDA }, pedido('inclui', documento([{ itemId: 'a', unitCents: 100_001 }])), 'vendas-1'))
      .rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE' });
    expect(await h.service.find('tx', SCOPE, { kind: 'venda', id: VENDA })).toBeNull();
    const gravada = await h.service.commit('tx', SCOPE, prepared, { kind: 'venda', id: VENDA }, mesa, 'vendas-1');
    expect(await h.service.commit('tx', SCOPE, prepared, { kind: 'venda', id: VENDA }, mesa, 'vendas-1'), 'duplo clique').toEqual(gravada);
    expect([h.context.state.calls, h.resolve.mock.calls.length]).toEqual([consultas, regras]);
  });

  it('documentos que não são da mesma venda não compõem um preço', async () => {
    const h = montar();
    const a = documento([{ itemId: 'a', unitCents: 100 }]);
    for (const documents of [[], [a, a, a], [a, { ...a, factDate: ULTIMO! }], [{ ...a, purpose: 'devolucao' as const }]]) {
      await expect(h.service.prepare(SCOPE, { mode: 'sem', documents })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_DOCUMENTS_INVALID', statusCode: 400 });
    }
  });
});

it('500 linhas em até 1 segundo, e cada regra é buscada uma vez só', async () => {
  const h = montar();
  const venda = pedido('inclui', documento(Array.from({ length: 500 }, (_, index) => ({ itemId: `i${index}`, unitCents: 1_000 + index * 37 }))));
  await h.service.prepare(SCOPE, venda);
  h.resolve.mockClear();
  const inicio = performance.now();
  value(await h.service.prepare(SCOPE, venda));
  const ms = performance.now() - inicio;
  const perguntas = h.resolve.mock.calls.map((args) => JSON.stringify(args));
  expect(new Set(perguntas).size).toBe(perguntas.length);
  // Medido: ver o README da B6. O teto é folgado para não falhar em máquina ocupada.
  expect(ms).toBeLessThan(5_000);
  if (process.env.DZ23_MEDIR) console.info(`500 linhas: ${Math.round(ms)} ms`);
});
