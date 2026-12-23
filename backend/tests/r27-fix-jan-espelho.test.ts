import { describe, expect, it, vi } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { buildReturnDraft } from '../api/src/fiscal/events/returns/index.js';
import { fiscalCalculationDraftSchema } from '../api/src/fiscal/tax-engine/preview.service.js';
import { MATRIZ, profileFor } from './helpers/fiscal-cenarios.js';
import { DECEMBER, JANUARY, LUCRO_REAL, SIMPLES, januaryHarness } from './helpers/fiscal-january-harness.js';
import { NFE_RULE, matrizSintetica } from './helpers/sales-fiscal-harness.js';
import { RETURN_PURCHASE_RULE, RETURN_RULE } from './helpers/fiscal-return-harness.js';
import { RECEIVED_ID, receivedAccessKey, receivedNfeXmlText, staticReceivedSource } from './helpers/fiscal-return-received.js';

import type { ItemTaxLine } from '../api/src/fiscal/tax-engine/calculation.types.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * FIX-R27-JAN (R-27-34): o ICMS da devolução repete a base e a alíquota da nota ORIGINAL, mesmo quando a regra cadastrada mudou entre a
 * venda e a devolução. Fontes: Convênio ICMS 54/00, cláusula primeira (interestadual); RICMS/SP, arts. 4º, IV, e 57; Respostas à Consulta
 * Sefaz-SP 23156/2021 (operação interna, alíquota que mudou de 12% para 13,3%) e 33626/2026 (parcial proporcional). PIS e COFINS: Lei
 * 10.833/2003, art. 3º, § 18. Vale também para a devolução feita em 2026, que não depende da trava.
 *
 * A trava é aberta só neste teste, em memória. Provedor falso: "autorizada" aqui não é SEFAZ. Dados SINTETICOS.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original() as { default: Record<string, unknown> }).default;
  return { default: { ...file, liberacoesOperacaoAnterior: ['lucro_presumido', 'lucro_real', 'simples_guia_unica'].map((contribuinte) => ({ operacao: 'devolucao', contribuinte,
    modelo: 'nfe', emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-22', validaAte: '2027-02-28' })) } };
});

const SCOPE = { tenantId: 'tenant-SINTETICO-fixjan', companyId: 'company-SINTETICO-fixjan' };
/** Ainda em 2026, depois da mudança da regra. */
const LATE_DECEMBER = '2026-12-28T12:00:00.000Z';
const WHEN = [['2026', LATE_DECEMBER], ['janeiro de 2027', JANUARY]] as const;
/** 12% até 24/12/2026 e 13,3% daí em diante (os números da resposta 23156/2021). */
const RATE_CHANGE: ScenarioRule[] = [
  { id: 'empresa.icms.interna.sp.antes.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 120_000, validTo: '2026-12-25' },
  { id: 'empresa.icms.interna.sp.depois.SINTETICO', sintetico: true, taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 133_000, validFrom: '2026-12-25' },
];
const RJ = (difal: number, fcp: number, period: Pick<ScenarioRule, 'validFrom' | 'validTo'>, suffix: string): ScenarioRule[] => [
  { id: `empresa.icms-difal.rj.${suffix}.SINTETICO`, sintetico: true, taxKind: 'icms_difal', match: { ufDestination: 'RJ' }, ratePpm: difal, ...period },
  { id: `empresa.fcp.rj.${suffix}.SINTETICO`, sintetico: true, taxKind: 'fcp', match: { ufDestination: 'RJ' }, ratePpm: fcp, ...period },
];

type Failure = Error & { code?: string; gaps?: Array<{ message: string }>; details?: Record<string, unknown> };
async function failure(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('era para recusar');
}
const numbersOf = (taxes: readonly ItemTaxLine[], kinds: readonly string[]) => taxes.filter((line) => kinds.includes(line.taxKind))
  .map(({ taxKind, cst, baseCents, ratePpm, amountCents, informative, detail }) => ({ taxKind, cst, baseCents, ratePpm, amountCents, informative, ...(detail ? { detail } : {}) }));
const five = (h: JanuaryHarness) => ({ items: [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100_000 }] });
const customerInRio = async (h: JanuaryHarness) => (await h.parties.create(undefined, SCOPE, {
  kind: 'pf', roles: ['customer'], name: 'Cliente RJ SINTETICO', document: { kind: 'cpf', value: '52998224725' }, taxpayerIndicator: 'nao_contribuinte',
  addresses: [{ kind: 'principal', street: 'Rua B', number: '2', district: 'Centro', city: 'Rio de Janeiro', cityIbge: '3304557', state: 'RJ', postalCode: '20010000' }],
}, 'user-dono')).id;

describe.each(WHEN)('FIX-R27-JAN: ICMS da devolução copia a original (devolvida em %s)', (_when, day) => {
  it('a alíquota do estado mudou entre a venda e a devolução: vale a da venda', async () => {
    const h = await januaryHarness(SCOPE, { icms: RATE_CHANGE });
    const sold = await h.invoiced(five(h));
    const item = sold.items[0]!;
    expect(numbersOf(sold.taxes[item]!, ['icms'])).toEqual([{ taxKind: 'icms', cst: '00', baseCents: 500_000, ratePpm: 120_000, amountCents: 60_000, informative: false }]);
    h.at(day);
    const back = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '5' }]);
    expect(numbersOf(back.taxes[item]!, ['icms'])).toEqual(numbersOf(sold.taxes[item]!, ['icms']));
    const sent = h.provider.issued.at(-1)!.document as { itens: Array<{ impostos: Array<{ tipo: string; baseCents: number; aliquotaPpm: number; valorCents: number }> }> };
    expect(sent.itens[0]!.impostos.find((line) => line.tipo === 'icms')).toMatchObject({ baseCents: 500_000, aliquotaPpm: 120_000, valorCents: 60_000 });
    // A tela diz de onde veio o número, com a norma do ICMS (e não a da CBS e do IBS).
    const shown = back.seen.preview.items[0]!.taxes.find((line) => line.taxKind === 'icms')!;
    expect(shown.source).toMatchObject({ kind: 'nota_original', label: expect.stringMatching(/Nota original \d{44}.*Convênio ICMS 54\/00/u) });
    expect(shown.source.label).not.toMatch(/LC 214/u);
    expect(back.seen.consequences.join(' ')).toMatch(/ICMS.*nota original/u);
  });

  it('a alíquota e a redução da regra de operação mudaram: valem as da venda', async () => {
    const h = await januaryHarness(SCOPE, { sale: { icms: { cst: '20', ratePpm: 180_000, baseReductionPpm: 333_333 } },
      back: { icms: { cst: '20', ratePpm: 200_000, baseReductionPpm: 100_000 } } });
    const sold = await h.invoiced(five(h));
    const item = sold.items[0]!;
    h.at(day);
    const back = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '5' }]);
    expect(numbersOf(back.taxes[item]!, ['icms'])).toEqual([expect.objectContaining({ cst: '20', baseCents: 333_334, ratePpm: 180_000, detail: { baseReductionPpm: 333_333 } })]);
  });

  it('interestadual com diferencial e fundo de pobreza: as parciais somam a original, mesmo com a regra do destino mudando', async () => {
    const kinds = ['icms', 'icms_difal', 'fcp'];
    const h = await januaryHarness(SCOPE, { sale: { cfopInterstate: '6108' },
      rules: [...RJ(200_000, 20_000, { validTo: '2026-12-25' }, 'antes'), ...RJ(220_000, 40_000, { validFrom: '2026-12-25' }, 'depois')] });
    const sold = await h.invoiced({ partyId: await customerInRio(h), freightCents: 1_001, items: [{ itemId: h.mesa.id, quantity: '7', unitPriceCents: 33_333, discountCents: 101 }] });
    const item = sold.items[0]!;
    const original = numbersOf(sold.taxes[item]!, kinds);
    expect(original.map((line) => line.taxKind)).toEqual(['icms', 'icms_difal', 'fcp']);
    h.at(day);
    const parts = [];
    for (const quantity of ['2', '0.3333', '4.6667']) parts.push(numbersOf((await h.giveBack(sold.document.id, [{ itemId: item, quantity }])).taxes[item]!, kinds));
    for (const [index, line] of original.entries()) {
      expect(parts.map((part) => part[index]!.ratePpm)).toEqual([line.ratePpm, line.ratePpm, line.ratePpm]);
      expect(parts.reduce((sum, part) => sum + part[index]!.baseCents, 0)).toBe(line.baseCents);
      // O emissor exige valor = base × alíquota exato nestes impostos: a base fecha sempre; o valor, a menos de meio centavo por parcial.
      for (const part of parts) expect(part[index]!.amountCents).toBe(taxOf(part[index]!.baseCents, line.ratePpm));
      expect(Math.abs(parts.reduce((sum, part) => sum + part[index]!.amountCents, 0) - line.amountCents)).toBeLessThanOrEqual(parts.length / 2);
    }
  });

  it('Simples com crédito (CSOSN 101): a alíquota do crédito é a da venda', async () => {
    const h = await januaryHarness(SCOPE, { profile: SIMPLES, sale: { icms: { cst: null, csosn: '101', ratePpm: 12_500 } }, back: { icms: { cst: null, csosn: '101', ratePpm: 34_000 } } });
    const sold = await h.invoiced(five(h));
    h.at(day);
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '2' }]);
    expect(numbersOf(back.taxes[sold.items[0]!]!, ['icms'])).toEqual([{ taxKind: 'icms', cst: '101', baseCents: 200_000, ratePpm: 12_500, amountCents: 2_500, informative: true }]);
  });

  it('regra de devolução que não combina com a original recusa e diz o que trocar', async () => {
    const reduced = await januaryHarness(SCOPE, { sale: { icms: { cst: '20', ratePpm: 180_000, baseReductionPpm: 333_333 } } });
    const sold = await reduced.invoiced(five(reduced));
    reduced.at(day);
    const refused = await failure(reduced.returns.preview(reduced.actor(), reduced.refOf(sold.document.id), { lines: [{ itemId: sold.items[0]!, quantity: '1' }] }));
    expect(refused.message).toMatch(/nota original.*redução.*CST 20/u);

    const exempt = await januaryHarness(SCOPE, { sale: { icms: { cst: '40' } } });
    const free = await exempt.invoiced(five(exempt));
    exempt.at(day);
    expect((await failure(exempt.returns.preview(exempt.actor(), exempt.refOf(free.document.id), { lines: [{ itemId: free.items[0]!, quantity: '1' }] }))).message)
      .toMatch(/nota original não destacou ICMS/u);
  });

  it('regra de devolução sem ICMS para original com ICMS: a nota avisa', async () => {
    const h = await januaryHarness(SCOPE, { back: { icms: { cst: '41' } } });
    const sold = await h.invoiced(five(h));
    h.at(day);
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '1' }]);
    expect(numbersOf(back.taxes[sold.items[0]!]!, ['icms'])).toEqual([]);
    expect(back.seen.preview.items[0]!.warnings.join(' ')).toMatch(/nota original destacou ICMS/u);
  });
});

describe('FIX-R27-JAN: parciais de 2026', () => {
  it('cancelar a do meio e devolver de novo fecha na original, com a regra mudando entre as parciais', async () => {
    const h = await januaryHarness(SCOPE, { icms: RATE_CHANGE });
    const sold = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_333 }] });
    const item = sold.items[0]!;
    const line = (taxes: Record<string, ItemTaxLine[]>) => numbersOf(taxes[item]!, ['icms'])[0]!;
    const first = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '1' }]);
    h.at(LATE_DECEMBER);
    const second = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '1' }]);
    await h.cancel(second.document.id);
    const third = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '1' }]);
    h.at(JANUARY);
    const last = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '1' }]);
    const kept = [first, third, last].map((back) => line(back.taxes));
    expect(kept.map((part) => part.ratePpm)).toEqual([120_000, 120_000, 120_000]);
    expect(kept.reduce((sum, part) => sum + part.baseCents, 0)).toBe(line(sold.taxes).baseCents);
    for (const part of kept) expect(part.amountCents).toBe(taxOf(part.baseCents, 120_000));
  });

  it('PIS e COFINS com destaque: a alíquota é a da venda, mesmo com o regime mudando no meio', async () => {
    const h = await januaryHarness(SCOPE, { back: { pisCofins: { cst: '01' } } });
    const sold = await h.invoiced(five(h));
    const item = sold.items[0]!;
    expect(numbersOf(sold.taxes[item]!, ['pis', 'cofins']).map((line) => line.ratePpm)).toEqual([6_500, 30_000]);
    h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, LUCRO_REAL));
    h.at(LATE_DECEMBER);
    const back = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '5' }]);
    expect(numbersOf(back.taxes[item]!, ['pis', 'cofins'])).toEqual(numbersOf(sold.taxes[item]!, ['pis', 'cofins']));
  });

  it('frete e desconto da nota voltam na proporção em que a venda os dividiu (valor já com o desconto do item)', async () => {
    const h = await januaryHarness(SCOPE);
    const sold = await h.invoiced({ freightCents: 3_000, items: [
      { itemId: h.mesa.id, quantity: '1', unitPriceCents: 10_000, discountCents: 5_000 }, { itemId: h.cadeira.id, quantity: '1', unitPriceCents: 10_000 }] });
    const [mesa, cadeira] = sold.items as [string, string];
    const first = await h.giveBack(sold.document.id, [{ itemId: mesa, quantity: '1' }]);
    const second = await h.giveBack(sold.document.id, [{ itemId: cadeira, quantity: '1' }]);
    // Venda: mesa 50,00 e cadeira 100,00 dividem o frete de 30,00 em 10,00 e 20,00.
    expect(first.seen.preview.result.items[0]!.allocated.freightCents).toBe(1_000);
    expect(second.seen.preview.result.items[0]!.allocated.freightCents).toBe(2_000);
    expect(first.document.totals.documentCents + second.document.totals.documentCents).toBe(sold.document.totals.documentCents);
    expect(numbersOf(first.taxes[mesa]!, ['icms'])[0]!.baseCents).toBe(6_000);
  });

  it('pedido gravado antes desta versão continua com a mesma conta e o mesmo insumo', async () => {
    const h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five(h));
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '2' }]);
    const { original } = (await h.returnsBackend.transaction(SCOPE, (tx) => h.returnsBackend.requests.findById(tx, SCOPE, back.request.id)))!;
    const before = { ...original, items: original.items.map(({ taxes: _taxes, ...item }) => item) };
    const draft = buildReturnDraft(before, [{ itemId: sold.items[0]!, quantity: '2' }], [], RETURN_RULE);
    expect(Object.keys(draft.items[0]!)).not.toContain('originalTaxes');
    expect(Object.keys(buildReturnDraft(original, [{ itemId: sold.items[0]!, quantity: '2' }], [], RETURN_RULE).items[0]!)).toContain('originalTaxes');
  });

  it('a tela e a nota manual não podem mandar impostos "da original"', () => {
    const draft = { operationRuleId: NFE_RULE, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
      items: [{ itemId: '1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 100,
        discountCents: 0, selectiveTaxTrigger: false, originalTaxes: null }] };
    expect(fiscalCalculationDraftSchema.safeParse(draft).success).toBe(false);
  });
});

describe('FIX-R27-JAN: original cancelada entre a prévia e a emissão', () => {
  it.each(['devolucao', 'complementar'] as const)('%s: a emissão relê a situação da original e recusa sem enviar', async (kind) => {
    const h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five(h));
    const item = sold.items[0]!;
    const issue = h.issuance.issue.bind(h.issuance);
    // O pedido já foi gravado; a original é cancelada por outra pessoa antes da reserva da nota.
    h.issuance.issue = async (...args) => {
      h.issuance.issue = issue;
      await h.cancel(sold.document.id);
      return issue(...args);
    };
    const sent = h.provider.issued.length;
    const refused = await failure(kind === 'devolucao' ? h.giveBack(sold.document.id, [{ itemId: item, quantity: '1' }]) : (async () => {
      const complement = { kind: 'valor' as const, itemId: item, amountCents: 5_000, reason: 'Preço menor que o combinado SINTETICO' };
      const seen = await h.complementary.preview(h.actor(), sold.document.id, complement);
      return h.complementary.issue(h.actor(), sold.document.id, { ...complement, previewHash: seen.previewHash, idempotencyKey: h.key() });
    })());
    expect(refused).toMatchObject({ code: 'FISCAL_RETURN_NOT_AUTHORIZED' });
    expect(h.provider.issued).toHaveLength(sent);
  });
});

describe.each(WHEN)('FIX-R27-JAN: devolução de compra copia o ICMS do XML (devolvida em %s)', (_when, day) => {
  const KEY = receivedAccessKey(1);
  const REFORM = '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vBC>200.00</vBC><gIBSUF><pIBSUF>0.1000</pIBSUF><vIBSUF>0.20</vIBSUF></gIBSUF>'
    + '<gIBSMun><pIBSMun>0.0000</pIBSMun><vIBSMun>0.00</vIBSMun></gIBSMun><vIBS>0.20</vIBS><gCBS><pCBS>0.9000</pCBS><vCBS>1.80</vCBS></gCBS></gIBSCBS></IBSCBS>';
  const harness = (icms: string, options: Parameters<typeof januaryHarness>[1] = {}) => januaryHarness(SCOPE, { ...options,
    received: staticReceivedSource(SCOPE, { receivedId: RECEIVED_ID, accessKey: KEY, body: new TextEncoder().encode(
      receivedNfeXmlText(KEY).replaceAll(/<ICMS>.*?<\/ICMS>/gu, `<ICMS>${icms}</ICMS>`).replaceAll('</ICMS></imposto>', `</ICMS>${REFORM}</imposto>`)) }) });
  const ref = { source: 'recebida' as const, receivedId: RECEIVED_ID };
  const preview = (h: JanuaryHarness, quantity = '10') => {
    h.at(day);
    return h.returns.preview(h.actor(), ref, { lines: [{ itemId: '1', quantity }] });
  };
  const ICMS00 = '<ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>257.00</vBC><pICMS>12.0000</pICMS><vICMS>30.84</vICMS></ICMS00>';

  it('alíquota do fornecedor diferente da regra de hoje: vale a do XML, total e parcial', async () => {
    const h = await harness(ICMS00);
    expect(numbersOf((await preview(h)).preview.result.items[0]!.taxes, ['icms'])).toEqual([{ taxKind: 'icms', cst: '00', baseCents: 25_700, ratePpm: 120_000, amountCents: 3_084, informative: false }]);
    expect(numbersOf((await preview(h, '3')).preview.result.items[0]!.taxes, ['icms'])).toEqual([expect.objectContaining({ baseCents: 7_710, ratePpm: 120_000, amountCents: taxOf(7_710, 120_000) })]);
  });

  it('redução de base e fundo de pobreza do XML', async () => {
    const h = await harness('<ICMS20><orig>0</orig><CST>20</CST><modBC>3</modBC><pRedBC>50.0000</pRedBC><vBC>128.50</vBC><pICMS>18.0000</pICMS><vICMS>23.13</vICMS>'
      + '<vBCFCP>128.50</vBCFCP><pFCP>2.0000</pFCP><vFCP>2.57</vFCP></ICMS20>', { purchase: { icms: { cst: '20' } } });
    expect(numbersOf((await preview(h)).preview.result.items[0]!.taxes, ['icms', 'fcp'])).toEqual([
      { taxKind: 'icms', cst: '20', baseCents: 12_850, ratePpm: 180_000, amountCents: 2_313, informative: false, detail: { baseReductionPpm: 500_000 } },
      { taxKind: 'fcp', cst: null, baseCents: 12_850, ratePpm: 20_000, amountCents: 257, informative: false }]);
  });

  it.each([
    ['diferimento', '<ICMS51><orig>0</orig><CST>51</CST><modBC>3</modBC><vBC>257.00</vBC><pICMS>18.0000</pICMS><vICMSOp>46.26</vICMSOp><pDif>50.0000</pDif><vICMSDif>23.13</vICMSDif><vICMS>23.13</vICMS></ICMS51>'],
    ['valor que não fecha com a base e a alíquota', ICMS00.replace('30.84', '46.26')],
    ['desoneração', ICMS00.replace('</ICMS00>', '<vICMSDeson>1.00</vICMSDeson><motDesICMS>9</motDesICMS></ICMS00>')],
  ])('%s: não inventa, recusa com a orientação', async (_label, icms) => {
    const h = await harness(icms);
    expect((await failure(preview(h))).message).toMatch(/ICMS da nota original.*contador/u);
  });

  it('empresa do Simples devolvendo compra com ICMS: a nota avisa que o imposto tem de voltar', async () => {
    const h = await harness(ICMS00, { profile: SIMPLES, purchase: { icms: { cst: null, csosn: '102' } } });
    const view = await preview(h);
    expect(numbersOf(view.preview.result.items[0]!.taxes, ['icms'])).toEqual([]);
    expect(view.preview.items[0]!.warnings.join(' ')).toMatch(/nota original destacou ICMS/u);
  });

  it('fornecedor do Simples sem ICMS destacado: regra sem ICMS sai sem aviso', async () => {
    const h = await harness('<ICMSSN102><orig>0</orig><CSOSN>102</CSOSN></ICMSSN102>', { purchase: { icms: { cst: '41' } } });
    const view = await preview(h);
    expect(view.operationRule.id).toBe(RETURN_PURCHASE_RULE);
    expect(view.preview.items[0]!.warnings.join(' ')).not.toMatch(/nota original/u);
  });
});

it('controle: a venda de dezembro é de antes da mudança da regra', () => expect(DECEMBER < LATE_DECEMBER && LATE_DECEMBER < '2026-12-31').toBe(true));

describe('FIX-R27-JAN: último dia da validade da liberação (28/02/2027), no fuso do estabelecimento', () => {
  /** Um segundo antes da meia-noite de 01/03 no lugar sai; à meia-noite trava, na prévia e na emissão. */
  it.each([
    ['America/Rio_Branco (UTC-5)', 'America/Rio_Branco', '2027-03-01T04:59:59.000Z', '2027-03-01T05:00:00.000Z'],
    ['America/Sao_Paulo (UTC-3)', 'America/Sao_Paulo', '2027-03-01T02:59:59.000Z', '2027-03-01T03:00:00.000Z'],
    ['America/Noronha (UTC-2)', 'America/Noronha', '2027-03-01T01:59:59.000Z', '2027-03-01T02:00:00.000Z'],
  ])('%s', async (_label, timeZone, lastSecond, midnight) => {
    const h = await januaryHarness(SCOPE);
    h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, timeZone }));
    const sold = await h.invoiced(five(h));
    const lines = [{ itemId: sold.items[0]!, quantity: '1' }];
    h.at(lastSecond);
    expect((await h.giveBack(sold.document.id, lines)).document.status).toBe('autorizada');
    const open = await h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines });
    expect(open).not.toHaveProperty('blocked');
    h.at(midnight);
    const closed = await h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines });
    expect(closed.blocked).toBe(true);
    expect(closed.preview.warnings[0]).toMatch(/a liberação para isso valeu até 28\/02\/2027/u);
    const sent = h.provider.issued.length;
    const refused = await failure(h.returns.issue(h.actor(), h.refOf(sold.document.id), { lines, previewHash: closed.previewHash, idempotencyKey: h.key() }));
    expect(refused.message).toMatch(/valeu até 28\/02\/2027/u);
    expect(h.provider.issued).toHaveLength(sent);
  });
});

describe('FIX-R27-JAN: original que não pode ser devolvida', () => {
  it.each(['cancelada', 'denegada', 'rejeitada', 'inutilizada', 'situacao_incerta'] as const)('original %s: nem prévia de devolução nem de complementar', async (status) => {
    const h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five(h));
    const lines = [{ itemId: sold.items[0]!, quantity: '1' }];
    const { repository } = h.fiscal;
    const find = repository.findById.bind(repository);
    vi.spyOn(repository, 'findById').mockImplementation(async (...args) => {
      const doc = await find(...args);
      return doc && { ...doc, status };
    });
    expect((await failure(h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines }))).code).toBe('FISCAL_RETURN_NOT_AUTHORIZED');
    expect((await failure(h.complementary.preview(h.actor(), sold.document.id, { kind: 'valor', itemId: sold.items[0]!, amountCents: 5_000, reason: 'Faltou parte do preço SINTETICO' }))).code)
      .toBe('FISCAL_RETURN_NOT_AUTHORIZED');
  });

  it('original de outra empresa do mesmo inquilino: não encontrada', async () => {
    const h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five(h));
    const other = { ...h.actor(), companyId: 'company-SINTETICO-outra' };
    expect((await failure(h.returns.preview(other, h.refOf(sold.document.id), { lines: [{ itemId: sold.items[0]!, quantity: '1' }] }))).code).toBe('FISCAL_RETURN_ORIGINAL_NOT_FOUND');
  });
});
