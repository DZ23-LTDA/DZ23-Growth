import { describe, expect, it, vi } from 'vitest';

import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { JANUARY, LUCRO_REAL, MEI, januaryHarness } from './helpers/fiscal-january-harness.js';
import { matrizSintetica } from './helpers/sales-fiscal-harness.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';

import type { ScenarioRule } from './helpers/fiscal-cenarios.js';
import type { JanuaryHarness } from './helpers/fiscal-january-harness.js';

/*
 * R27-JAN: a devolução de janeiro até o corpo que vai ao open_notas_br, com as conferências locais de verdade (o provedor falso não as faz).
 * Achado na prova com o emissor: a conferência local exigia CBS e IBS exatos, e a parcial que acerta a soma com a original pode ficar a 1
 * centavo de base × alíquota. A NT 2025.002 v1.61 aceita R$ 0,01 (regras 1041, 1052 e 1069, observação 1), e o emissor também. SINTETICO.
 */
vi.mock('../data/liberacao-fiscal/reforma-2027.json', async (original) => {
  const file = (await original() as { default: Record<string, unknown> }).default;
  return { default: { ...file, liberacoesOperacaoAnterior: ['lucro_presumido', 'lucro_real', 'mei'].map((contribuinte) => ({ operacao: 'devolucao', contribuinte, modelo: 'nfe',
    emissores: ['open_notas_br'], evidencia: 'SINTETICO de teste', liberadoEm: '2026-12-22', validaAte: '2027-02-28' })) } };
});

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const SCOPE = { tenantId: 'tenant-SINTETICO-r27jan-e', companyId: 'company-SINTETICO-r27jan-e' };
const mapped = (document: unknown) => toOpenNotasV2(document as never, 'nfe', { reference: 'JANSINTETICO'.padEnd(32, '0'), replaces: null, environment: 'simulacao' }) as unknown as Json;
const lastSent = (h: JanuaryHarness) => h.provider.issued.at(-1)!.document;
const withRegistration = (h: JanuaryHarness) => h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));

/** 5 × R$ 1.000 devolvidas em 2 e 3: a segunda leva R$ 21,16 de CBS sobre R$ 2.350,50 (a conta sozinha daria R$ 21,15). */
async function secondPart(): Promise<Json> {
  const h = await januaryHarness(SCOPE);
  withRegistration(h);
  const sold = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100_000 }] });
  h.at(JANUARY);
  await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '2' }]);
  await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '3' }]);
  return translateDz23ToOpenNotasV2(lastSent(h), 'nfe') as Json;
}
/** Muda a CBS do item e dos totais juntos: só a conta base × alíquota fica errada. */
function withCbs(document: Json, delta: number, finNFe = '4'): Json {
  const copy = structuredClone(document);
  copy.documento.ide.finNFe = finNFe;
  copy.documento.det[0].imposto.IBSCBS.gIBSCBS.gCBS.vCBS_cents += delta;
  copy.documento.total.IBSCBSTot.gCBS.vCBS_cents += delta;
  return copy;
}

const ST: ScenarioRule[] = [{ id: 'empresa.icms-st.sp.SINTETICO', sintetico: true, taxKind: 'icms_st', match: { ufDestination: 'SP' }, mvaPpm: 400_000, ratePpm: 180_000 }];
/** O enquadramento do IPI (cEnq) vem de tabela oficial, que o cenário em memória não carrega. */
const framed = (sent: unknown): Json => {
  const document = structuredClone(sent) as Json;
  for (const item of document.itens) for (const line of item.impostos) if (line.tipo === 'ipi') line.detalhe = { ...line.detalhe, cEnq: '999' };
  return document;
};
const TAXED = [
  ['ICMS-ST', { rules: ST, sale: { cfopInternal: '5403', icms: { cst: '10' } }, back: { cfopInternal: '1411', icms: { cst: '10' } } }],
  ['IPI', { sale: { ipi: { cst: '50', useTipi: true } }, back: { ipi: { cst: '50', useTipi: true } } }],
  ['IPI e ICMS-ST', { rules: ST, sale: { cfopInternal: '5403', icms: { cst: '10' }, ipi: { cst: '50', useTipi: true } }, back: { cfopInternal: '1411', icms: { cst: '10' }, ipi: { cst: '50', useTipi: true } } }],
] as unknown as Array<[string, NonNullable<Parameters<typeof januaryHarness>[1]>]>;

describe('R27-JAN: conferência local da devolução antes do emissor', () => {
  it.each(TAXED)('%s: as notas das partes passam na conferência do contrato e somam a nota da venda', async (_label, options) => {
    const h = await januaryHarness(SCOPE, options);
    withRegistration(h);
    const total = (document: Json) => document.documento.total.ICMSTot;
    for (const [quantity, unitPriceCents, parts] of [['5.5070', 1_333, ['1.1000', '2.2030', '2.2040']], ['7', 44_057, ['2', '2', '3']], ['3', 9_999, ['1', '1', '1']]] as const) {
      const sold = await h.invoiced({ freightCents: 1_001, items: [{ itemId: h.mesa.id, quantity, unitPriceCents, discountCents: 101 }] });
      // O pagamento da venda entra no valor da nota: aqui só interessam os totais dela.
      const issued = framed(lastSent(h));
      issued.identificacao.pagamentos = [{ ...issued.identificacao.pagamentos[0], valorCents: sold.document.totals.payableCents ?? sold.document.totals.documentCents }];
      const original = translateDz23ToOpenNotasV2(issued as never, 'nfe') as Json;
      const sums = { vNF_cents: 0, vProd_cents: 0, vIPI_cents: 0, vST_cents: 0, vFrete_cents: 0, vDesc_cents: 0 };
      for (const part of parts) {
        await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: part }]);
        const document = translateDz23ToOpenNotasV2(framed(lastSent(h)) as never, 'nfe') as Json;
        expect(() => mapped(document)).not.toThrow();
        for (const key of Object.keys(sums) as Array<keyof typeof sums>) sums[key] += total(document)[key] ?? 0;
      }
      expect(sums).toEqual(Object.fromEntries(Object.keys(sums).map((key) => [key, total(original)[key] ?? 0])));
    }
  });
  it('aceita 1 centavo na CBS e no IBS da devolução; 2 centavos, ou 1 centavo fora da devolução, continuam recusados', async () => {
    const document = await secondPart();
    expect(document.documento.det[0].imposto.IBSCBS.gIBSCBS).toMatchObject({ vBC_cents: 235_050, gCBS: { pCBS_ppm: 9_000, vCBS_cents: 2_116 } });
    expect(() => mapped(document)).not.toThrow();
    for (const wrong of [withCbs(document, 1), withCbs(document, 0, '1'), withCbs(document, 0, '2')]) {
      expect(() => mapped(wrong)).toThrow(expect.objectContaining({ providerCode: 'TRIBUTO_INCONSISTENTE' }));
    }
  });

  it.each([['Lucro Presumido', undefined], ['Lucro Real', LUCRO_REAL]] as const)('%s: todas as parciais de vendas sorteadas passam', async (_label, profile) => {
    const h = await januaryHarness(SCOPE, profile ? { profile } : {});
    withRegistration(h);
    let seed = 1_234;
    const random = (max: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return 1 + Math.floor((seed / 2_147_483_648) * max); };
    for (let round = 0; round < 15; round += 1) {
      h.at('2026-12-20T12:00:00.000Z');
      const total = 2 + random(6);
      const sold = await h.invoiced({ freightCents: random(900), items: [{ itemId: h.mesa.id, quantity: String(total), unitPriceCents: 100 + random(90_000) }] });
      h.at(JANUARY);
      for (let left = total; left > 0;) {
        const quantity = Math.min(left, random(3));
        await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: String(quantity) }]);
        expect(() => mapped(translateDz23ToOpenNotasV2(lastSent(h), 'nfe')), `rodada ${round}`).not.toThrow();
        left -= quantity;
      }
    }
  }, 60_000);
});

describe('R27-JAN: devolução do MEI com CSOSN 900', () => {
  it('sai como ICMSSN900 só com origem e CSOSN, sem IBSCBS; a Focus continua recusando', async () => {
    const mei = { icms: { cst: null, csosn: '900' }, pisCofins: { cst: '98' } };
    const h = await januaryHarness(SCOPE, { profile: MEI, sale: { icms: { cst: null, csosn: '102' }, pisCofins: { cst: '49' } }, back: mei });
    withRegistration(h);
    const sold = await h.invoiced({ items: [{ itemId: h.mesa.id, quantity: '2', unitPriceCents: 100_000 }] });
    h.at(JANUARY);
    await h.giveBack(sold.document.id, [{ itemId: sold.items[0]!, quantity: '1' }]);
    const body = mapped(translateDz23ToOpenNotasV2(lastSent(h), 'nfe'));
    expect(body.documento.det[0].imposto.ICMS).toEqual({ ICMSSN900: { orig: '0', CSOSN: '900' } });
    expect(body.documento.det[0].imposto).not.toHaveProperty('IBSCBS');
    await expect(translateDz23ToFocus(lastSent(h), 'nfe', { cityName: async () => 'São Paulo' } as never)).rejects.toThrow(/CSOSN 900 não sai pela Focus/u);
  });
});
