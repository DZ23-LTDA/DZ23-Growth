import { describe, expect, it } from 'vitest';

import { acquisitionCreditRules } from '../shared/src/acquisition-credits.js';
import { readNfeItems, xmlItemCosts, xmlItemCredits } from '../api/src/purchases/xml-entry/index.js';
import { notaXml } from './helpers/nfe-reforma-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import { P, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { AcquisitionCreditPolicy } from '../shared/src/acquisition-credits.js';
import type { XmlCostItem } from '../api/src/purchases/xml-entry/xml-entry-lines.js';

/*
 * Crédito de PIS e COFINS da compra no Lucro Real não cumulativo, calculado pelo DZ23: 1,65 % e 7,6 % sobre a aquisição sem o ICMS destacado.
 * Lei 10.637/2002 e Lei 10.833/2003, art. 3º, § 1º e § 2º, III; IN RFB 2.121/2022, arts. 169 e 171, parágrafo único; fornecedor do Simples:
 * ADI RFB 15/2007. Contas feitas à mão, em centavos. Dados SINTETICOS.
 */
const REAL: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo', ibsCbsRegime: 'regular' };
/** Cabeçalho sem rateio; `crt` = regime do fornecedor (1 e 2 = Simples, 3 = normal, 4 = MEI). */
const fornecedor = (emitterCrt: string | null) => ({ ...SEM_CABECALHO, emitterCrt });
const SEM_CABECALHO = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };
const compra = (over: Partial<XmlCostItem> = {}): XmlCostItem => ({
  itemNumber: 1, productCents: 100_000, discountCents: 0, freightCents: null, insuranceCents: null, otherCents: null, ipiCents: 0, icmsStCents: 0,
  icmsCents: 18_000, pisCst: '01', cofinsCst: '01', ncm: '73181500', ...over,
});
/** [PIS, COFINS, custo] de cada item. */
function contas(items: XmlCostItem[], policy: AcquisitionCreditPolicy | null = REAL, header: Parameters<typeof xmlItemCredits>[2] = SEM_CABECALHO, reform2027 = false) {
  const rules = acquisitionCreditRules(policy, { reform2027 });
  const credits = xmlItemCredits(items, rules, header);
  const costs = xmlItemCosts(items, header, rules);
  return items.map(({ itemNumber }) => [credits.get(itemNumber)!.pisCents, credits.get(itemNumber)!.cofinsCents, costs.get(itemNumber)!]);
}

describe('crédito de PIS e COFINS da compra no Lucro Real', () => {
  it('1.000,00 com ICMS de 180,00: 13,53 e 62,32, custo de 744,15', () => {
    expect(contas([compra()])).toEqual([[1_353, 6_232, 74_415]]);
  });

  it('o valor escrito pelo fornecedor não muda o crédito: base cheia, Presumido ou já sem o ICMS', () => {
    for (const [vPIS, vCOFINS] of [['16.50', '76.00'], ['6.50', '30.00'], ['5.33', '24.60'], ['13.53', '62.32']] as const) {
      const nota = readNfeItems(notaXml({ accessKey: '35261212345678000195550010000079001000079001', itens: [{ code: 'PARAF-SINT-01', vProd: '1000.00', vICMS: '180.00', vPIS, vCOFINS }],
        totais: { vProd: '1000.00', vNF: '1000.00' } }));
      if (!nota.valid) throw new Error(nota.reason);
      expect(contas(nota.items, REAL, nota.header), vPIS).toEqual([[1_353, 6_232, 74_415]]);
    }
  });

  it('frete e desconto do total entram pela parte de cada item', () => {
    // Item 1: 1.000 + 20 − 10 − 181,80 = 828,20. Item 2: 500 + 10 − 5 − 90,90 = 414,10.
    const items = [compra({ icmsCents: 18_180 }), compra({ itemNumber: 2, productCents: 50_000, icmsCents: 9_090 })];
    expect(contas(items, REAL, { ...SEM_CABECALHO, freightCents: 3_000, discountCents: 1_500 })).toEqual([[1_367, 6_294, 75_159], [683, 3_147, 37_580]]);
    // Os mesmos valores escritos no item dão o mesmo resultado.
    expect(contas([compra({ icmsCents: 18_180, freightCents: 2_000, discountCents: 1_000 })])).toEqual([[1_367, 6_294, 75_159]]);
  });

  it('redução de base e isenção do ICMS: sai só o ICMS destacado', () => {
    expect(contas([compra({ icmsCents: 12_001 })])).toEqual([[1_452, 6_688, 79_859]]);
    expect(contas([compra({ icmsCents: 0 })])).toEqual([[1_650, 7_600, 90_750]]);
  });

  it('IPI e ICMS-ST não dão crédito e ficam no custo', () => {
    expect(contas([compra({ ipiCents: 5_000, icmsStCents: 1_500 })])).toEqual([[1_353, 6_232, 80_915]]);
  });

  it.each(['02', '03', '04', '05', '06', '07', '08', '09', '49', '98', '99', null])('situação %s do PIS e da COFINS: sem crédito automático, só o ICMS sai do custo', (cst) => {
    expect(contas([compra({ pisCst: cst, cofinsCst: cst, pisCents: 1_650, cofinsCents: 7_600 })])).toEqual([[0, 0, 82_000]]);
  });

  it('fornecedor do Simples: 1.000,00 dá 16,50 e 76,00, custo de 907,50, com qualquer situação que ele use para venda comum', () => {
    for (const crt of ['1', '2']) for (const cst of ['01', '49', '99']) {
      expect(contas([compra({ icmsCents: 0, pisCst: cst, cofinsCst: cst })], REAL, fornecedor(crt)), `${crt}/${cst}`).toEqual([[1_650, 7_600, 90_750]]);
    }
    // O crédito de ICMS que ele informa (33,30) sai do custo e da base: 966,70 → 15,95 e 73,47.
    expect(contas([compra({ icmsCents: 3_330, pisCst: '49', cofinsCst: '49' })], REAL, fornecedor('1'))).toEqual([[1_595, 7_347, 87_728]]);
  });

  it('fornecedor do Simples: sem crédito no item monofásico, de alíquota zero, isento, suspenso ou sem situação', () => {
    for (const cst of ['02', '03', '04', '05', '06', '07', '08', '09', null]) {
      expect(contas([compra({ icmsCents: 0, pisCst: cst, cofinsCst: cst })], REAL, fornecedor('1')), String(cst)).toEqual([[0, 0, 100_000]]);
    }
  });

  it('49 e 99 não dão crédito automático quando o fornecedor é do regime normal, MEI ou não diz o regime', () => {
    for (const crt of ['3', '4', null, '9']) for (const cst of ['49', '99']) {
      expect(contas([compra({ icmsCents: 0, pisCst: cst, cofinsCst: cst })], REAL, fornecedor(crt)), `${crt}/${cst}`).toEqual([[0, 0, 100_000]]);
    }
    // MEI é isento de PIS e COFINS (LC 123/2006, art. 18-A, § 3º, VI): nem com a situação 01.
    expect(contas([compra({ icmsCents: 0 })], REAL, fornecedor('4'))).toEqual([[0, 0, 100_000]]);
  });

  it('o regime do fornecedor vem do CRT da nota, não da situação do item', () => {
    for (const [crt, esperado] of [['1', [1_650, 7_600, 90_750]], ['3', [0, 0, 100_000]]] as const) {
      const xml = new TextDecoder().decode(notaXml({ accessKey: '35261212345678000195550010000079001000079001', crt, itens: [{ code: 'PARAF-SINT-01', ncm: '73181500', vProd: '1000.00', vICMS: '0.00', vPIS: '0.00', vCOFINS: '0.00' }],
        totais: { vProd: '1000.00', vNF: '1000.00' } })).replace(/(<(?:PIS|COFINS)>.*?<CST>)01/gu, '$149');
      const nota = readNfeItems(new TextEncoder().encode(xml));
      if (!nota.valid) throw new Error(nota.reason);
      expect(nota.items[0]!.pisCst).toBe('49');
      expect(contas(nota.items, REAL, { ...nota.header, emitterCrt: nota.reform.emitterCrt }), crt).toEqual([esperado]);
    }
  });

  it('comprador que não é do Lucro Real não cumulativo: fornecedor do Simples não cria crédito', () => {
    const item = compra({ icmsCents: 0, pisCst: '49', cofinsCst: '49' });
    for (const policy of [{ regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' }, { regime: 'simples_nacional', pisCofinsRegime: 'simples' }, null] as const) {
      expect(contas([item], policy, fornecedor('1'))).toEqual([[0, 0, 100_000]]);
    }
    expect(contas([item], REAL, fornecedor('1'), true)).toEqual([[0, 0, 100_000]]);
  });

  it('Presumido, Real cumulativo, Simples e sem perfil: nada muda', () => {
    expect(contas([compra()], { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' })).toEqual([[0, 0, 82_000]]);
    expect(contas([compra()], { regime: 'lucro_real', pisCofinsRegime: 'cumulativo' })).toEqual([[0, 0, 82_000]]);
    expect(contas([compra()], { regime: 'simples_nacional', pisCofinsRegime: 'simples' })).toEqual([[0, 0, 100_000]]);
    expect(contas([compra()], null)).toEqual([[0, 0, 100_000]]);
  });

  it('na entrada por XML: a nota do fornecedor do Simples entra com custo de 907,50 e mostra o crédito', async () => {
    const f = xmlEntryFixture();
    const id = 'e0000000-0000-4000-8000-000000000080';
    const accessKey = '35261212345678000195550010000080001000080001';
    const xml = new TextDecoder().decode(notaXml({ accessKey, crt: '1', dhEmi: '2026-12-10T10:00:00-03:00', itens: [{ code: 'PARAF-SINT-01', ncm: '73181500', gtin: '7891234567895', vProd: '1000.00', vICMS: '0.00', vPIS: '0.00', vCOFINS: '0.00' }],
      totais: { vProd: '1000.00', vNF: '1000.00' } })).replace(/(<(?:PIS|COFINS)>.*?<CST>)01/gu, '$149');
    f.addDocument(id, accessKey, new TextEncoder().encode(xml), { acquisitionCredit: REAL, issuedAt: '2026-12-10T10:00:00-03:00' });
    const preview = await f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: id, locationId: P.location });
    expect(preview.lines[0]).toMatchObject({ recoverableCredits: { icmsCents: 0, pisCents: 1_650, cofinsCents: 7_600, totalCents: 9_250 }, costCents: 90_750 });
  });

  it('pela data da nota: 28/02/2027 ainda tem o crédito; 01/03/2027 só o ICMS', async () => {
    const entrada = async (dia: string) => {
      const f = xmlEntryFixture();
      const id = 'e0000000-0000-4000-8000-000000000079';
      const accessKey = '35270212345678000195550010000079001000079001';
      const dhEmi = `${dia}T10:00:00-03:00`;
      f.addDocument(id, accessKey, notaXml({ accessKey, dhEmi, itens: [{ code: 'PARAF-SINT-01', gtin: '7891234567895', vProd: '1000.00', vICMS: '180.00', vPIS: '16.50', vCOFINS: '76.00' }],
        totais: { vProd: '1000.00', vNF: '1000.00' } }), { acquisitionCredit: REAL, issuedAt: dhEmi });
      const preview = await f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: id, locationId: P.location });
      return [preview.acquisitionCredit.reason, preview.lines[0]!.recoverableCredits, preview.lines[0]!.costCents];
    };
    const ate = ['real_abate_icms_pis_cofins', { icmsCents: 18_000, pisCents: 1_353, cofinsCents: 6_232, totalCents: 25_585 }, 74_415];
    expect(await entrada('2026-12-31')).toEqual(ate);
    expect(await entrada('2027-02-28')).toEqual(ate);
    expect(await entrada('2027-03-01')).toEqual(['real_abate_icms_2027', { icmsCents: 18_000, pisCents: 0, cofinsCents: 0, totalCents: 18_000 }, 82_000]);
  });
});
