import { beforeEach, describe, expect, it, vi } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer, manualFiscalOriginReader } from '../api/src/fiscal/issuance/index.js';
import { fiscalCalculationDraftSchema } from '../api/src/fiscal/tax-engine/preview.service.js';
import { MATRIZ, profileFor } from './helpers/fiscal-cenarios.js';
import { fakeQuota } from './helpers/fiscal-issuance-fakes.js';
import { DECEMBER, JANUARY, LUCRO_REAL, MARCH, MEI, REFORM_KINDS, SIMPLES, januaryHarness, reformOf } from './helpers/fiscal-january-harness.js';
import { NFE_RULE } from './helpers/sales-fiscal-harness.js';
import { COMPLEMENTARY_RULE, RETURN_PURCHASE_RULE, RETURN_RULE } from './helpers/fiscal-return-harness.js';
import { receivedAccessKey, receivedNfeXmlText, staticReceivedSource, RECEIVED_ID } from './helpers/fiscal-return-received.js';

import type { ItemTaxLine } from '../api/src/fiscal/tax-engine/calculation.types.js';
import type { ScenarioRule } from './helpers/fiscal-cenarios.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * R27-JAN, itens 1 e 2: em janeiro de 2027, a devolução e a complementar de nota de 2026 copiam da ORIGINAL a base e a alíquota de CBS e
 * IBS (LC 214/2025, arts. 12, § 7º, e 17; NT 2026.005, item 2.4; R-27-30), em vez de refazer a conta sem PIS e COFINS. As parciais somam
 * exatamente a original. MEI devolve com CSOSN 900 (NT 2024.001 v1.20, N12a-80 e N12a-90).
 *
 * A trava é aberta só neste teste, por um arquivo de liberação em memória. Provedor falso: "autorizada" aqui não é SEFAZ.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original() as { default: Record<string, unknown> }).default;
  const line = (operacao: string, contribuinte: string) => ({ operacao, contribuinte, modelo: 'nfe', emissores: ['open_notas_br'], condicoesAceitas: ['ipi_ou_st_por_fora'],
    evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-22', validaAte: '2027-04-28' });
  return { default: { ...file, liberacoesOperacaoAnterior: ['devolucao', 'complementar'].flatMap((operacao) =>
    ['lucro_presumido', 'lucro_real', 'simples_guia_unica', 'simples_por_fora', 'mei'].map((contribuinte) => line(operacao, contribuinte))) } };
});

const SCOPE = { tenantId: 'tenant-SINTETICO-r27jan', companyId: 'company-SINTETICO-r27jan' };

type Failure = Error & { code?: string; statusCode?: number; details?: Record<string, unknown> };
async function failure(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    return error as Failure;
  }
  throw new Error('era para recusar');
}

type Reform = ReturnType<typeof reformOf>;
const cbs = (lines: Reform) => lines.find((line) => line.taxKind === 'cbs')!;
/** Soma por imposto (base e valor) de várias notas do mesmo item. */
const sumOf = (parts: Reform[]) => Object.fromEntries(REFORM_KINDS.map((kind) => [kind, parts.reduce((total, part) => {
  const line = part.find((entry) => entry.taxKind === kind)!;
  return { baseCents: total.baseCents + line.baseCents, amountCents: total.amountCents + line.amountCents };
}, { baseCents: 0, amountCents: 0 })]));
/** Cada nota sozinha também fecha: valor a no máximo 1 centavo de alíquota × base (a tolerância da NT 2025.002). */
function expectEachCloses(parts: Reform[]) {
  for (const line of parts.flat()) expect(Math.abs(line.amountCents - (line.baseCents * line.ratePpm) / 1_000_000), JSON.stringify(line)).toBeLessThanOrEqual(1);
}

let h: JanuaryHarness;
const five = () => ({ items: [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100_000 }] });

describe('R27-JAN: devolução total copia a original', () => {
  it.each([['Lucro Presumido', undefined, 395_035], ['Lucro Real', LUCRO_REAL, 372_075]] as const)('%s: a base continua a da nota de 2026', async (_label, profile, base) => {
    h = await januaryHarness(SCOPE, profile ? { profile } : {});
    const sold = await h.invoiced(five());
    const item = sold.items[0]!;
    expect(cbs(reformOf(sold.taxes[item]!)).baseCents, 'controle: a base da venda de 2026').toBe(base);
    h.at(JANUARY);
    const back = await h.giveBack(sold.document.id, [{ itemId: item, quantity: '5' }]);
    expect(reformOf(back.taxes[item]!)).toEqual(reformOf(sold.taxes[item]!));
    // Sem PIS e COFINS na nota de 2027: a extinção não muda a base copiada.
    expect(back.taxes[item]!.some((line) => line.taxKind === 'pis' || line.taxKind === 'cofins')).toBe(false);
    // A tela diz de onde vieram os números e o documento do emissor leva os mesmos.
    const shown = back.seen.preview.items[0]!.taxes.find((line) => line.taxKind === 'cbs')!;
    expect(shown.source).toMatchObject({ kind: 'nota_original', label: expect.stringMatching(/Nota original \d{44}, base e alíquotas copiadas/u) });
    expect(back.seen.consequences.join(' ')).toMatch(/copiam a base e a alíquota da nota original/u);
    const sent = h.provider.issued.at(-1)!.document as { itens: Array<{ impostos: Array<{ tipo: string; baseCents: number; valorCents: number }>; reforma: unknown }> };
    expect(sent.itens[0]!.impostos.find((line) => line.tipo === 'cbs')).toMatchObject({ baseCents: base, valorCents: cbs(reformOf(sold.taxes[item]!)).amountCents });
    expect(sent.itens[0]!.reforma).toEqual({ cst: '000', cClassTrib: '000001' });
  });

  it('a classificação vem da original mesmo quando a regra de devolução traz outra', async () => {
    h = await januaryHarness(SCOPE, { back: { ibsCbs: { cstIbsCbs: '200', cclasstrib: '200035' } } });
    const sold = await h.invoiced(five());
    h.at(JANUARY);
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '5' }]);
    expect(reformOf(back.taxes[sold.items[0]!]!)).toEqual(reformOf(sold.taxes[sold.items[0]!]!));
  });

  it('item com redução de alíquota: copia também a alíquota cheia e a redução', async () => {
    const reduced = { ibsCbs: { cstIbsCbs: '200', cclasstrib: '200035' } };
    h = await januaryHarness(SCOPE, { sale: reduced });
    const sold = await h.invoiced(five());
    const original = reformOf(sold.taxes[sold.items[0]!]!);
    expect(cbs(original).detail).toMatchObject({ nominalRatePpm: 9_000, rateReductionPpm: 600_000 });
    h.at(JANUARY);
    expect(reformOf((await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '5' }])).taxes[sold.items[0]!]!)).toEqual(original);
  });
});

describe('R27-JAN: devoluções parciais somam a original, sem sobra nem falta', () => {
  const RJ: ScenarioRule[] = [
    { id: 'empresa.icms-difal.rj.SINTETICO', sintetico: true, taxKind: 'icms_difal', match: { ufDestination: 'RJ' }, ratePpm: 200_000 },
    { id: 'empresa.fcp.rj.SINTETICO', sintetico: true, taxKind: 'fcp', match: { ufDestination: 'RJ' }, ratePpm: 20_000 },
  ];
  const ST: ScenarioRule[] = [{ id: 'empresa.icms-st.sp.SINTETICO', sintetico: true, taxKind: 'icms_st', match: { ufDestination: 'SP' }, mvaPpm: 400_000, ratePpm: 180_000 }];

  it.each<[string, Parameters<typeof januaryHarness>[1], boolean]>([
    ['vários itens, frete, outras despesas e desconto', {}, false],
    ['vários itens no Lucro Real', { profile: LUCRO_REAL }, false],
    ['ICMS-ST', { rules: ST, sale: { cfopInternal: '5403', icms: { cst: '10' } }, back: { cfopInternal: '1411', icms: { cst: '10' } } }, false],
    ['IPI', { sale: { ipi: { cst: '50', useTipi: true } }, back: { ipi: { cst: '50', useTipi: true } } }, false],
    ['interestadual com DIFAL e fundo de combate à pobreza', { rules: RJ, sale: { cfopInterstate: '6108' } }, true],
  ])('%s', async (_label, options, interstate) => {
    h = await januaryHarness(SCOPE, options);
    const partyId = interstate ? (await h.parties.create(undefined, SCOPE, {
      kind: 'pf', roles: ['customer'], name: 'Cliente RJ SINTETICO', document: { kind: 'cpf', value: '52998224725' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua B', number: '2', district: 'Centro', city: 'Rio de Janeiro', cityIbge: '3304557', state: 'RJ', postalCode: '20010000' }],
    }, 'user-dono')).id : h.cliente.id;
    const sold = await h.invoiced({ partyId, freightCents: 1_001, otherCostsCents: 307, discount: { type: 'valor', value: 503 } as never,
      items: [{ itemId: h.mesa.id, quantity: '7', unitPriceCents: 33_333, discountCents: 101 }, { itemId: h.cadeira.id, quantity: '3', unitPriceCents: 7_777 }] });
    const [mesa, cadeira] = sold.items as [string, string];
    h.at(JANUARY);
    const rounds = [[{ itemId: mesa, quantity: '2' }, { itemId: cadeira, quantity: '1' }], [{ itemId: mesa, quantity: '0.3333' }], [{ itemId: cadeira, quantity: '1' }],
      [{ itemId: mesa, quantity: '4.6667' }, { itemId: cadeira, quantity: '1' }]];
    const parts: Record<string, Reform[]> = { [mesa]: [], [cadeira]: [] };
    for (const lines of rounds) {
      const back = await h.giveBack(sold.document.id, lines);
      expect(back.document.status).toBe('autorizada');
      for (const { itemId } of lines) parts[itemId]!.push(reformOf(back.taxes[itemId]!));
    }
    for (const itemId of [mesa, cadeira]) {
      expect(sumOf(parts[itemId]!)).toEqual(sumOf([reformOf(sold.taxes[itemId]!)]));
      expectEachCloses(parts[itemId]!);
    }
  });

  it('parcial cancelada no meio devolve os valores dela: a próxima acerta a conta', async () => {
    h = await januaryHarness(SCOPE);
    // Base de R$ 0,01 em R$ 0,01: 3 unidades com base que não divide por 3.
    const sold = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33_334 }] });
    const item = sold.items[0]!;
    h.at(JANUARY);
    const line = [{ itemId: item, quantity: '1' }];
    const first = await h.giveBack(sold.document.id, line);
    const second = await h.giveBack(sold.document.id, line);
    const third = await h.giveBack(sold.document.id, line);
    await h.cancel(second.document.id);
    const again = await h.giveBack(sold.document.id, line);
    const live = [first, third, again].map((back) => reformOf(back.taxes[item]!));
    expect(sumOf(live)).toEqual(sumOf([reformOf(sold.taxes[item]!)]));
    expectEachCloses(live);
  });

  it('sorteio: 40 vendas divididas ao acaso, com cancelamentos no caminho, sempre somam a original', async () => {
    let seed = 20_270_115;
    const random = (max: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % max; };
    h = await januaryHarness(SCOPE, { profile: LUCRO_REAL });
    for (let round = 0; round < 40; round += 1) {
      h.at(DECEMBER);
      const quantity = 2 + random(9);
      const sold = await h.invoiced({ freightCents: random(999), items: [{ itemId: h.mesa.id, quantity: String(quantity), unitPriceCents: 101 + random(99_999) }] });
      const item = sold.items[0]!;
      h.at(JANUARY);
      const live: Array<{ id: string; units: number; reform: Reform }> = [];
      let left = quantity;
      let cancels = 1;
      while (left > 0) {
        const units = 1 + random(left);
        const back = await h.giveBack(sold.document.id, [{ itemId: item, quantity: String(units) }]);
        live.push({ id: back.document.id, units, reform: reformOf(back.taxes[item]!) });
        left -= units;
        if (cancels > 0 && live.length > 1 && random(3) === 0) {
          cancels -= 1;
          const [gone] = live.splice(random(live.length), 1);
          await h.cancel(gone!.id);
          left += gone!.units;
        }
      }
      expect(sumOf(live.map((part) => part.reform)), `rodada ${round}`).toEqual(sumOf([reformOf(sold.taxes[item]!)]));
      expectEachCloses(live.map((part) => part.reform));
    }
  }, 120_000);
});

describe('R27-JAN: complementar de preço', () => {
  it('leva a base na proporção da original e as alíquotas dela', async () => {
    h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five());
    const item = sold.items[0]!;
    h.at(JANUARY);
    const complement = { kind: 'valor' as const, itemId: item, amountCents: 10_000, reason: 'Faltou parte do preço SINTETICO' };
    const seen = await h.complementary.preview(h.actor(), sold.document.id, complement);
    const { document } = await h.complementary.issue(h.actor(), sold.document.id, { ...complement, previewHash: seen.previewHash, idempotencyKey: h.key() });
    const lines = reformOf((await h.taxesOf(document.id))[item]!);
    // 395.035 ÷ 500.000 do valor da venda: R$ 100,00 de complemento têm R$ 79,01 de base (7.900,7 centavos).
    expect(cbs(lines)).toMatchObject({ baseCents: 7_901, ratePpm: 9_000, amountCents: taxOf(7_901, 9_000) });
    expect(lines.map((line) => line.baseCents)).toEqual([7_901, 7_901, 7_901]);
    expect(seen.consequences.join(' ')).toMatch(/alíquota da nota original; os demais impostos seguem as regras da data da nota original/u);
  });
});

describe('R27-JAN: falta dado na original', () => {
  const xml = (reform: string, crt = '3') => receivedNfeXmlText(receivedAccessKey()).replace(/<\/ICMS><\/imposto>/gu, `</ICMS>${reform}</imposto>`).replace('<CRT>3</CRT>', `<CRT>${crt}</CRT>`);
  const source = (text: string) => staticReceivedSource(SCOPE, { receivedId: RECEIVED_ID, accessKey: receivedAccessKey(), body: new TextEncoder().encode(text) });
  const values = '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib><gIBSCBS><vBC>200.00</vBC><gIBSUF><pIBSUF>0.1000</pIBSUF><vIBSUF>0.20</vIBSUF></gIBSUF>'
    + '<gIBSMun><pIBSMun>0.0000</pIBSMun><vIBSMun>0.00</vIBSMun></gIBSMun><vIBS>0.20</vIBS><gCBS><pCBS>0.9000</pCBS><vCBS>1.80</vCBS></gCBS></gIBSCBS></IBSCBS>';
  const ref = { source: 'recebida' as const, receivedId: RECEIVED_ID };
  const half = [{ itemId: '1', quantity: '5' }];

  it('nota recebida com CBS e IBS: a devolução de compra copia a base e as alíquotas do XML do fornecedor', async () => {
    h = await januaryHarness(SCOPE, { received: source(xml(values)) });
    h.at(JANUARY);
    const seen = await h.returns.preview(h.actor(), ref, { lines: half });
    expect(reformOf(seen.preview.result.items[0]!.taxes).map(({ taxKind, baseCents, ratePpm, amountCents }) => [taxKind, baseCents, ratePpm, amountCents]))
      .toEqual([['cbs', 10_000, 9_000, 90], ['ibs_uf', 10_000, 1_000, 10], ['ibs_mun', 10_000, 0, 0]]);
    const { document } = await h.returns.issue(h.actor(), ref, { lines: half, previewHash: seen.previewHash, idempotencyKey: h.key() });
    expect(document.status).toBe('autorizada');
  });

  it.each([['2027-02-28', true], ['2027-03-01', false]] as const)('compra com nota de %s devolvida em março: CBS e IBS só em destaque = %s', async (dia, destaque) => {
    h = await januaryHarness(SCOPE, { received: source(xml(values).replace('2026-12-08T09:00', `${dia}T09:00`)) });
    h.at(MARCH);
    const linhas = reformOf((await h.returns.preview(h.actor(), ref, { lines: half })).preview.result.items[0]!.taxes);
    expect(linhas.map((line) => [line.taxKind, line.informative])).toEqual(REFORM_KINDS.map((kind) => [kind, destaque]));
  });

  it.each([
    ['sem o grupo', ''],
    ['só com a classificação', '<IBSCBS><CST>000</CST><cClassTrib>000001</cClassTrib></IBSCBS>'],
    ['com o grupo pela metade', values.replace(/<gCBS>.*<\/gCBS>/u, '')],
    ['com diferimento, que o DZ23 não copia', values.replace('<vIBSUF>', '<gDif><pDif>10.0000</pDif><vDif>0.02</vDif></gDif><vIBSUF>')],
  ])('nota recebida de fornecedor do regime normal %s: recusa com aviso claro e nada sai', async (_label, reform) => {
    h = await januaryHarness(SCOPE, { received: source(xml(reform)) });
    h.at(JANUARY);
    const error = await failure(h.returns.preview(h.actor(), ref, { lines: half }));
    expect(error).toMatchObject({ code: 'TAX_CALCULATION_GAPS', statusCode: 422 });
    expect(JSON.stringify(error.details)).toMatch(/nota original não traz a base e a alíquota de CBS e IBS.*contador/u);
    expect(h.provider.issued).toEqual([]);
  });

  it('nota recebida de fornecedor do Simples: sem CBS e IBS na original, sem CBS e IBS na devolução', async () => {
    h = await januaryHarness(SCOPE, { received: source(xml('', '1')) });
    h.at(JANUARY);
    const seen = await h.returns.preview(h.actor(), ref, { lines: half });
    expect(reformOf(seen.preview.result.items[0]!.taxes)).toEqual([]);
    await h.returns.issue(h.actor(), ref, { lines: half, previewHash: seen.previewHash, idempotencyKey: h.key() });
    expect((h.provider.issued.at(-1)!.document as { itens: Array<{ reforma: unknown }> }).itens[0]!.reforma, 'sem grupo IBSCBS').toBeNull();
  });

  it('Simples por fora devolvendo compra com CBS e IBS: recusa, porque a nota ainda não declara essa opção (tpRegimeIBSCBS)', async () => {
    const simples = { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } };
    const hybrid = { ...SIMPLES, ibsCbsRegime: 'simples_hibrido' as const };
    h = await januaryHarness(SCOPE, { profile: hybrid, purchase: simples, received: source(xml(values)) });
    h.at(JANUARY);
    const error = await failure(h.returns.preview(h.actor(), ref, { lines: half }));
    expect(error).toMatchObject({ code: 'TAX_CALCULATION_GAPS', statusCode: 422 });
    expect(JSON.stringify(error.details)).toMatch(/por fora da guia única.*contador/u);
    // Fornecedor do Simples não destacou nada: não há o que declarar, e a nota sai.
    h = await januaryHarness(SCOPE, { profile: hybrid, purchase: simples, received: source(xml('', '1')) });
    h.at(JANUARY);
    expect(reformOf((await h.returns.preview(h.actor(), ref, { lines: half })).preview.result.items[0]!.taxes)).toEqual([]);
  });

  it('nota emitida cujo cálculo guardado não tem CBS e IBS: recusa', async () => {
    h = await januaryHarness(SCOPE, { profile: SIMPLES, sale: { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } } });
    const sold = await h.invoiced(five());
    h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ));
    h.at(JANUARY);
    const error = await failure(h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines: [{ itemId: sold.items[0]!, quantity: '1' }] }));
    expect(JSON.stringify(error.details)).toMatch(/nota original não traz a base e a alíquota/u);
  });

  it('a base copiada não entra pela emissão manual nem pela rota pública da prévia', async () => {
    h = await januaryHarness(SCOPE);
    const item = { itemId: '1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: '000001', indOp: null,
      quantity: '1', unitCents: 100_000, discountCents: 0, selectiveTaxTrigger: false };
    const draft = { operationRuleId: NFE_RULE, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false }, items: [item] };
    const forged = { ...draft, items: [{ ...item, originalIbsCbs: { accessKey: '3'.repeat(44), baseCents: 1, lines: [] } }] };
    expect(fiscalCalculationDraftSchema.safeParse(draft).success).toBe(true);
    expect(fiscalCalculationDraftSchema.safeParse(forged).success).toBe(false);
    const composer = createTaxFiscalDocumentComposer(h.preview);
    const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins: manualFiscalOriginReader(), composer, calculations: h.calculationSink, providers: h.providers,
      quota: fakeQuota(), clock: { now: () => new Date(DECEMBER) } });
    const manual = { factDate: '2026-12-20', recipientPartyId: null, items: [{ itemId: '1', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100_000, productId: null }], fiscal: forged };
    const error = await failure(issuance.issue(h.actor(), { origin: { kind: 'manual', id: '0c5a0000-0000-4000-8000-00000000ffff', manual } as never, type: 'nfe',
      establishmentId: MATRIZ, previewHash: 'a'.repeat(64), idempotencyKey: h.key() } as never));
    expect(error.code).toBe('TAX_CALCULATION_INPUT_INVALID');
  });
});

describe('R27-JAN: PIS e COFINS na devolução de janeiro', () => {
  it.each(['08', '49', '98'])('CST %s, sem valor: calcula e sai sem PIS e COFINS', async (cst) => {
    h = await januaryHarness(SCOPE, { back: { pisCofins: { cst } }, complement: { pisCofins: { cst } } });
    const sold = await h.invoiced(five());
    h.at(JANUARY);
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '1' }]);
    expect(back.taxes[sold.items[0]!]!.filter((line) => line.taxKind === 'pis' || line.taxKind === 'cofins')).toEqual([]);
  });

  it('CST 01, com valor: recusa dizendo que o contador troca o CST da regra', async () => {
    h = await januaryHarness(SCOPE, { back: { pisCofins: { cst: '01' } } });
    const sold = await h.invoiced(five());
    h.at(MARCH);
    const error = await failure(h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines: [{ itemId: sold.items[0]!, quantity: '1' }] }));
    expect(JSON.stringify(error.details)).toMatch(/PIS e a COFINS acabaram.*contador.*08, 49 ou 98/u);
  });

  it('em dezembro o CST 49 continua recusado, como hoje', async () => {
    h = await januaryHarness(SCOPE, { back: { pisCofins: { cst: '49' } } });
    const sold = await h.invoiced(five());
    const error = await failure(h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines: [{ itemId: sold.items[0]!, quantity: '1' }] }));
    expect(JSON.stringify(error.details)).toContain('ainda não calcula o CST 49');
  });
});

describe('R27-JAN: MEI devolve com CSOSN 900', () => {
  const mei = (csosn: string) => ({ icms: { cst: null, csosn }, pisCofins: { cst: '49' } });
  const options = { profile: MEI, sale: mei('102'), back: mei('900'), complement: mei('102') };

  it('devolução de venda (CFOP 1202): sem ICMS, sem CBS e IBS, com o CSOSN 900 da regra', async () => {
    h = await januaryHarness(SCOPE, options);
    const sold = await h.invoiced(five());
    h.at(JANUARY);
    const back = await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '2' }]);
    expect(back.taxes[sold.items[0]!]).toEqual([]);
    const sent = h.provider.issued.at(-1)!.document as { itens: Array<{ cfop: string; reforma: unknown }>; operacao: { impostos: { icms: { csosn: string } } } };
    expect(sent.operacao.impostos.icms.csosn).toBe('900');
    expect(sent.itens[0]).toMatchObject({ cfop: '1202', reforma: null });
  });

  it('CSOSN 900 fora da lista da NT continua recusado: na venda, no Simples CRT 1 e com outro CFOP', async () => {
    for (const change of [
      { ...options, sale: mei('900') },
      { ...options, profile: SIMPLES },
      { ...options, back: { ...mei('900'), cfopInternal: '1411' } },
    ]) {
      h = await januaryHarness(SCOPE, change);
      const error = await failure((async () => {
        const sold = await h.invoiced(five());
        h.at(JANUARY);
        await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '1' }]);
      })());
      expect(JSON.stringify(error.details), JSON.stringify(change)).toContain('CSOSN 900');
    }
  });
});

describe('R27-JAN: nada muda em 2026', () => {
  it('devolução e complementar pedidas até 31/12/2026: mesmo cálculo e mesmo código de conferência de antes', async () => {
    h = await januaryHarness(SCOPE);
    const sold = await h.invoiced(five());
    const item = sold.items[0]!;
    h.at('2026-12-31T20:00:00.000Z');
    const seen = await h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines: [{ itemId: item, quantity: '5' }] });
    // Hoje a base é refeita com o PIS e a COFINS da regra de devolução (CST 08 no ajudante): 5.000,00 menos o ICMS.
    expect(cbs(reformOf(seen.preview.result.items[0]!.taxes)).baseCents).toBe(410_000);
    expect(JSON.stringify(seen.preview.input)).not.toContain('originalIbsCbs');
    // FIX-R27-JAN (R-27-34): só o ICMS passa a vir da original, também em 2026; os números são os mesmos porque a regra não mudou.
    expect(seen.preview.items[0]!.taxes.filter((line) => line.ruleId.startsWith('nota-original:')).map((line) => line.taxKind)).toEqual(['icms']);
    expect(seen.consequences[1]).toBe('O ICMS copia a base e a alíquota da nota original; os demais impostos seguem as regras de hoje.');
    expect(JSON.parse(JSON.stringify(seen.preview.result).replaceAll(item, 'item-1').replaceAll(sold.document.accessKey!, 'CHAVE'))).toMatchSnapshot('devolução de 31/12/2026');
  });

  it('Simples CRT 1: a devolução de janeiro sai igual à de dezembro', async () => {
    const simples = { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } };
    h = await januaryHarness(SCOPE, { profile: SIMPLES, sale: simples, back: simples, complement: simples });
    const sold = await h.invoiced(five());
    const lines = [{ itemId: sold.items[0]!, quantity: '2' }];
    const december = await h.returns.preview(h.actor(), h.refOf(sold.document.id), { lines });
    h.at(JANUARY);
    const january = await h.giveBack(sold.document.id, lines);
    expect(january.taxes[sold.items[0]!]).toEqual(december.preview.result.items[0]!.taxes as ItemTaxLine[]);
    expect(january.document.status).toBe('autorizada');
  });

  it('as regras do ajudante existem (o teste não passa por falta de cadastro)', () => {
    expect([RETURN_RULE, RETURN_PURCHASE_RULE, COMPLEMENTARY_RULE].every((id) => h.context.state.operations.has(id))).toBe(true);
  });
});

beforeEach(() => { vi.restoreAllMocks(); });
