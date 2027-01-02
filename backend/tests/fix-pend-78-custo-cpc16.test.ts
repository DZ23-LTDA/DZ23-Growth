import { describe, expect, it } from 'vitest';

import { acquisitionCreditRules, recoverableCredits } from '../shared/src/acquisition-credits.js';
import { PurchaseCostError, allocatePurchaseCosts } from '../shared/src/purchase-cost.js';
import { readNfeItems, xmlItemCosts, xmlItemCredits } from '../api/src/purchases/xml-entry/index.js';
import { accessWith, newKey } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import { EMITTER_CNPJ, P, PURCHASE_SCOPE, XP, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { AcquisitionCreditPolicy } from '../shared/src/acquisition-credits.js';
import type { XmlItem } from '../api/src/purchases/xml-entry/index.js';

/*
 * FIX-PEND-78 (decisão da dona delegada ao coordenador em 22/12/2026; CPC 16): o custo de aquisição abate os créditos
 * RECUPERÁVEIS pelo regime do estabelecimento que recebe a nota — Simples nada; Presumido o ICMS; Real o ICMS, o PIS e a COFINS
 * (não cumulativos). IPI e ICMS-ST nunca. Dados SINTETICOS; valores exatos em centavos.
 *
 * Nota de crédito (2 itens, frete só no total):
 *   item 1: vProd 1.000,00; IPI 50,00; ICMS00 vICMS 180,00; vPIS 16,50; vCOFINS 76,00
 *   item 2: vProd 333,33; ICMS10 vICMS 40,00 + vICMSST 15,00; vPIS 5,50; vCOFINS 25,33
 *   frete do total 10,00 → rateio pelo líquido (100000 : 33333, maior resto) = 750 e 250
 *   vNF = 100000 + 33333 + 1000 + 5000 + 1500 = 140833
 *
 *   | regime                    | custo item 1           | custo item 2          | Σ custos |
 *   |---------------------------|------------------------|-----------------------|----------|
 *   | Simples                   | 100000+750+5000=105750 | 33333+250+1500=35083  | 140833   |
 *   | Presumido (−ICMS)         | 105750−18000=87750     | 35083−4000=31083      | 118833   |
 *   | Real não cumulativo       | 105750−25654=80096     | 35083−6736=28347      | 108443   |
 *   | Real cumulativo (−ICMS)   | 87750                  | 31083                 | 118833   |
 *
 * No Real não cumulativo o PIS e a COFINS não são os da nota: 1,65 % e 7,6 % sobre a aquisição sem o ICMS destacado, sem IPI e sem ICMS-ST.
 *   item 1: 100000 + 750 − 18000 = 82750 → 1365 + 6289; com o ICMS, 25654
 *   item 2:  33333 + 250 − 4000 = 29583 →  488 + 2248; com o ICMS, 6736
 */
const CREDIT_KEY = '35261212345678000195550010000078001000078001';

function creditXml(accessKey = CREDIT_KEY): Uint8Array {
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${accessKey}"><ide><tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ></emit>
<det nItem="1"><prod><cProd>PARAF-SINT-01</cProd><cEAN>7891234567895</cEAN><xProd>Parafuso SINTETICO</xProd><uCom>UN</uCom><qCom>100.0000</qCom><vUnCom>10.00</vUnCom><vProd>1000.00</vProd></prod>
<imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><vBC>1000.00</vBC><pICMS>18.00</pICMS><vICMS>180.00</vICMS></ICMS00></ICMS>
<IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vIPI>50.00</vIPI></IPITrib></IPI>
<PIS><PISAliq><CST>01</CST><vBC>1000.00</vBC><pPIS>1.65</pPIS><vPIS>16.50</vPIS></PISAliq></PIS>
<COFINS><COFINSAliq><CST>01</CST><vBC>1000.00</vBC><pCOFINS>7.60</pCOFINS><vCOFINS>76.00</vCOFINS></COFINSAliq></COFINS></imposto></det>
<det nItem="2"><prod><cProd>PORCA-SINT-02</cProd><cEAN>SEM GTIN</cEAN><xProd>Porca SINTETICA</xProd><uCom>UN</uCom><qCom>3.0000</qCom><vUnCom>111.11</vUnCom><vProd>333.33</vProd></prod>
<imposto><ICMS><ICMS10><orig>0</orig><CST>10</CST><vICMS>40.00</vICMS><vBCST>100.00</vBCST><vICMSST>15.00</vICMSST></ICMS10></ICMS>
<PIS><PISAliq><CST>01</CST><vPIS>5.50</vPIS></PISAliq></PIS><PISST><vPIS>9.99</vPIS></PISST>
<COFINS><COFINSAliq><CST>01</CST><vCOFINS>25.33</vCOFINS></COFINSAliq></COFINS></imposto></det>
<total><ICMSTot><vProd>1333.33</vProd><vFrete>10.00</vFrete><vIPI>50.00</vIPI><vST>15.00</vST><vNF>1408.33</vNF></ICMSTot></total>
<infAdic><infCpl>XML SINTETICO de teste (FIX-PEND-78): creditos de ICMS, PIS e COFINS por regime.</infCpl></infAdic></infNFe></NFe></nfeProc>`);
}

/** Fornecedor do Simples: o crédito é o `vCredICMSSN` (o `vICMS` do ICMSSN900 não é crédito). */
function simplesSupplierXml(group: 'ICMSSN101' | 'ICMSSN900'): Uint8Array {
  const icms = group === 'ICMSSN101'
    ? '<ICMSSN101><orig>0</orig><CSOSN>101</CSOSN><pCredSN>3.33</pCredSN><vCredICMSSN>3.33</vCredICMSSN></ICMSSN101>'
    : '<ICMSSN900><orig>0</orig><CSOSN>900</CSOSN><vBC>100.00</vBC><pICMS>5.00</pICMS><vICMS>5.00</vICMS><pCredSN>2.00</pCredSN><vCredICMSSN>2.00</vCredICMSSN></ICMSSN900>';
  return new TextEncoder().encode(`<nfeProc><NFe><infNFe Id="NFe${CREDIT_KEY}"><ide><tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ></emit>
<det nItem="1"><prod><cProd>ARRUELA-SINT-03</cProd><cEAN>SEM GTIN</cEAN><xProd>Arruela SINTETICA</xProd><uCom>UN</uCom><qCom>10.0000</qCom><vUnCom>10.00</vUnCom><vProd>100.00</vProd></prod>
<imposto><ICMS>${icms}</ICMS><PIS><PISOutr><CST>99</CST><vPIS>0.00</vPIS></PISOutr></PIS></imposto></det>
<total><ICMSTot><vProd>100.00</vProd><vNF>100.00</vNF></ICMSTot></total></infNFe></NFe></nfeProc>`);
}

const SIMPLES: AcquisitionCreditPolicy = { regime: 'simples_nacional', pisCofinsRegime: 'simples' };
const PRESUMIDO: AcquisitionCreditPolicy = { regime: 'lucro_presumido', pisCofinsRegime: 'cumulativo' };
const REAL: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'nao_cumulativo' };
const REAL_CUMULATIVO: AcquisitionCreditPolicy = { regime: 'lucro_real', pisCofinsRegime: 'cumulativo' };

function parsedCreditNote(): { items: XmlItem[]; header: { freightCents: number; insuranceCents: number; otherCents: number; discountCents: number } } {
  const parsed = readNfeItems(creditXml());
  if (!parsed.valid) throw new Error(`XML de teste inválido: ${parsed.reason}`);
  return parsed;
}

describe('FIX-PEND-78: regras de crédito por regime (CPC 16)', () => {
  it('Simples (os três), Presumido, Real não cumulativo, Real cumulativo, imune/isenta e sem perfil', () => {
    const view = (policy: AcquisitionCreditPolicy | null) => {
      const rules = acquisitionCreditRules(policy);
      return [rules.regime, rules.abates, rules.reason];
    };
    const none = { icms: false, pisCofins: false, ipi: false, icmsSt: false };
    expect(view(SIMPLES)).toEqual(['simples_nacional', none, 'simples_sem_credito']);
    expect(view({ regime: 'simples_excesso_sublimite', pisCofinsRegime: 'simples' })).toEqual(['simples_excesso_sublimite', none, 'simples_sem_credito']);
    expect(view({ regime: 'mei', pisCofinsRegime: 'simples' })).toEqual(['mei', none, 'simples_sem_credito']);
    expect(view(PRESUMIDO)).toEqual(['lucro_presumido', { icms: true, pisCofins: false, ipi: false, icmsSt: false }, 'presumido_abate_icms']);
    // Presumido é cumulativo por lei: mesmo um perfil incoerente não abate PIS/COFINS.
    expect(view({ regime: 'lucro_presumido', pisCofinsRegime: 'nao_cumulativo' })[1]).toEqual({ icms: true, pisCofins: false, ipi: false, icmsSt: false });
    expect(view(REAL)).toEqual(['lucro_real', { icms: true, pisCofins: true, ipi: false, icmsSt: false }, 'real_abate_icms_pis_cofins']);
    expect(view(REAL_CUMULATIVO)).toEqual(['lucro_real', { icms: true, pisCofins: false, ipi: false, icmsSt: false }, 'real_cumulativo_abate_icms']);
    expect(view({ regime: 'imune_isenta', pisCofinsRegime: 'cumulativo' })).toEqual(['imune_isenta', none, 'regime_sem_credito']);
    expect(view({ regime: null, pisCofinsRegime: null })).toEqual([null, none, 'sem_perfil_fiscal']);
    expect(view(null)).toEqual([null, none, 'sem_perfil_fiscal']);
    expect(view({ regime: 'regime_inventado', pisCofinsRegime: 'nao_cumulativo' })).toEqual([null, none, 'sem_perfil_fiscal']);
  });

  it('mensagens em português, sem nome técnico de campo', () => {
    for (const policy of [SIMPLES, PRESUMIDO, REAL, REAL_CUMULATIVO, null]) {
      const { message } = acquisitionCreditRules(policy);
      expect(message).toMatch(/custo de aquisição|custo abate/u);
      expect(message).not.toMatch(/Cents|regime_|pisCofins|\b(the|is|not)\b/u);
    }
  });

  it('crédito do item = só o que o regime abate (soma exata)', () => {
    const taxes = { icmsCents: 18_000, pisCst: '01', cofinsCst: '01', acquisitionCents: 100_000 };
    expect(recoverableCredits(acquisitionCreditRules(SIMPLES), taxes)).toEqual({ icmsCents: 0, pisCents: 0, cofinsCents: 0, totalCents: 0 });
    expect(recoverableCredits(acquisitionCreditRules(PRESUMIDO), taxes)).toEqual({ icmsCents: 18_000, pisCents: 0, cofinsCents: 0, totalCents: 18_000 });
    expect(recoverableCredits(acquisitionCreditRules(REAL), taxes)).toEqual({ icmsCents: 18_000, pisCents: 1_353, cofinsCents: 6_232, totalCents: 25_585 });
    expect(recoverableCredits(acquisitionCreditRules(REAL), {})).toEqual({ icmsCents: 0, pisCents: 0, cofinsCents: 0, totalCents: 0 });
  });
});

describe('FIX-PEND-78: allocatePurchaseCosts com crédito recuperável', () => {
  const line = (lineId: string, productCents: number, extra: Record<string, unknown> = {}) => ({
    lineId, productCents, discountCents: 0, freightCents: null, insuranceCents: null, otherCents: null, ipiCents: 0, icmsStCents: 0, ...extra,
  });
  const NO_HEADER = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };

  it('o crédito sai DEPOIS do rateio: o frete continua rateado pelo líquido e Σ = antes − Σ créditos', () => {
    const header = { ...NO_HEADER, freightCents: 1_000 };
    const without = allocatePurchaseCosts([line('1', 100_000, { ipiCents: 5_000 }), line('2', 33_333, { icmsStCents: 1_500 })], header);
    const withCredit = allocatePurchaseCosts([line('1', 100_000, { ipiCents: 5_000, recoverableCreditCents: 27_250 }),
      line('2', 33_333, { icmsStCents: 1_500, recoverableCreditCents: 7_083 })], header);
    expect(without).toEqual([{ lineId: '1', costCents: 105_750 }, { lineId: '2', costCents: 35_083 }]);
    expect(withCredit).toEqual([{ lineId: '1', costCents: 78_500 }, { lineId: '2', costCents: 28_000 }]);
  });

  it('crédito ausente ou zero = custo de antes (recebimento manual e importação F2-I2)', () => {
    expect(allocatePurchaseCosts([line('a', 1_000, { recoverableCreditCents: 0 })], NO_HEADER)).toEqual([{ lineId: 'a', costCents: 1_000 }]);
    expect(allocatePurchaseCosts([line('a', 1_000)], NO_HEADER)).toEqual([{ lineId: 'a', costCents: 1_000 }]);
  });

  it('crédito igual ao custo zera; maior que o custo recusa com o campo e mensagem em português', () => {
    expect(allocatePurchaseCosts([line('a', 1_000, { recoverableCreditCents: 1_000 })], NO_HEADER)).toEqual([{ lineId: 'a', costCents: 0 }]);
    let error: unknown;
    try {
      allocatePurchaseCosts([line('a', 1_000, { recoverableCreditCents: 1_001 })], NO_HEADER);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PurchaseCostError);
    expect(error).toMatchObject({ code: 'PURCHASE_COST_CREDIT_EXCEEDS_COST', field: 'recoverableCreditCents' });
    expect((error as Error).message).toBe('O crédito de imposto recuperável do item a (R$ 10,01) é maior que o custo do item (R$ 10,00): o custo seria negativo. Confira os valores de ICMS, PIS e COFINS da nota.');
  });

  it('crédito fora do formato (negativo, fração, texto) recusa como valor inválido', () => {
    for (const bad of [-1, 0.5, Number.NaN, '10']) {
      expect(() => allocatePurchaseCosts([line('a', 1_000, { recoverableCreditCents: bad })], NO_HEADER)).toThrow(
        expect.objectContaining({ code: 'PURCHASE_COST_INVALID', field: 'recoverableCreditCents' }) as Error);
    }
  });
});

describe('FIX-PEND-78: leitura dos tributos do item da NF-e', () => {
  it('vICMS próprio (nunca vICMSST), vPIS e vCOFINS dos grupos PIS/COFINS (PIS-ST fora)', () => {
    const parsed = parsedCreditNote();
    expect(parsed.items.map((item) => [item.itemNumber, item.icmsCents, item.pisCst, item.pisCents, item.cofinsCst, item.cofinsCents, item.ipiCents, item.icmsStCents])).toEqual([
      [1, 18_000, '01', 1_650, '01', 7_600, 5_000, 0],
      [2, 4_000, '01', 550, '01', 2_533, 0, 1_500],
    ]);
  });

  it('fornecedor do Simples: ICMSSN101 → vCredICMSSN; ICMSSN900 → vCredICMSSN (não o vICMS)', () => {
    for (const [group, expected] of [['ICMSSN101', 333], ['ICMSSN900', 200]] as const) {
      const parsed = readNfeItems(simplesSupplierXml(group));
      expect(parsed.valid).toBe(true);
      expect(parsed.items[0]).toMatchObject({ icmsCents: expected, pisCents: 0, cofinsCents: 0 });
    }
  });

  it('item sem ICMS, PIS ou COFINS = 0; valor repetido ou fora do formato recusa a nota com o motivo', () => {
    const base = new TextDecoder().decode(creditXml());
    const noTaxes = base.replace(/<imposto>[\s\S]*?<\/imposto>/u, '<imposto></imposto>').replace('<vIPI>50.00</vIPI></ICMSTot>', '').replace('<vIPI>50.00</vIPI>', '');
    const parsed = readNfeItems(new TextEncoder().encode(noTaxes));
    expect(parsed.valid).toBe(true);
    expect(parsed.items[0]).toMatchObject({ icmsCents: 0, pisCents: 0, cofinsCents: 0 });
    const twice = base.replace('<vPIS>16.50</vPIS>', '<vPIS>16.50</vPIS><vPIS>1.00</vPIS>');
    expect(readNfeItems(new TextEncoder().encode(twice))).toMatchObject({ valid: false, reason: 'vPIS_repetido' });
    const badCofins = base.replace('<vCOFINS>76.00</vCOFINS>', '<vCOFINS>76,00</vCOFINS>');
    expect(readNfeItems(new TextEncoder().encode(badCofins))).toMatchObject({ valid: false, reason: 'vCOFINS_fora_do_formato' });
    const twoGroups = base.replace('</ICMS00></ICMS>', '</ICMS00><ICMS20><vICMS>1.00</vICMS></ICMS20></ICMS>');
    expect(readNfeItems(new TextEncoder().encode(twoGroups))).toMatchObject({ valid: false, reason: 'ICMS_grupo_repetido' });
  });
});

describe('FIX-PEND-78: custo de aquisição por item do XML nos três regimes (valores exatos)', () => {
  const costsFor = (policy: AcquisitionCreditPolicy | null) => {
    const { items, header } = parsedCreditNote();
    return [...xmlItemCosts(items, header, acquisitionCreditRules(policy)).entries()];
  };

  it('Simples: nada abatido — Σ custos = vNF (140833), igual ao comportamento anterior', () => {
    expect(costsFor(SIMPLES)).toEqual([[1, 105_750], [2, 35_083]]);
    const { items, header } = parsedCreditNote();
    expect([...xmlItemCosts(items, header).entries()]).toEqual([[1, 105_750], [2, 35_083]]);
    expect(costsFor(null)).toEqual([[1, 105_750], [2, 35_083]]);
  });

  it('Lucro Presumido: abate só o ICMS (PIS/COFINS cumulativos ficam; IPI e ICMS-ST ficam)', () => {
    expect(costsFor(PRESUMIDO)).toEqual([[1, 87_750], [2, 31_083]]);
  });

  it('Lucro Real não cumulativo: abate ICMS, PIS e COFINS (IPI 5000 e ST 1500 continuam no custo)', () => {
    expect(costsFor(REAL)).toEqual([[1, 80_096], [2, 28_347]]);
    const { items, header } = parsedCreditNote();
    expect([...xmlItemCredits(items, acquisitionCreditRules(REAL), header).values()]).toEqual([
      { icmsCents: 18_000, pisCents: 1_365, cofinsCents: 6_289, totalCents: 25_654 },
      { icmsCents: 4_000, pisCents: 488, cofinsCents: 2_248, totalCents: 6_736 },
    ]);
  });

  it('Lucro Real com PIS/COFINS cumulativo no perfil: abate só o ICMS', () => {
    expect(costsFor(REAL_CUMULATIVO)).toEqual([[1, 87_750], [2, 31_083]]);
  });

  it('crédito maior que o custo do item → PURCHASE_XML_INVALID com o motivo', () => {
    const { items, header } = parsedCreditNote();
    const inflated = items.map((item) => (item.itemNumber === 2 ? { ...item, icmsCents: 40_000 } : item));
    expect(() => xmlItemCosts(inflated, header, acquisitionCreditRules(PRESUMIDO))).toThrow(
      expect.objectContaining({ code: 'PURCHASE_XML_INVALID', details: expect.objectContaining({ reason: 'PURCHASE_COST_CREDIT_EXCEEDS_COST' }) as unknown }) as Error);
  });
});

describe('FIX-PEND-78: entrada por XML (serviço em memória) com o regime do estabelecimento', () => {
  const DOC = 'e0000000-0000-4000-8000-000000000078';

  async function enter(policy: AcquisitionCreditPolicy | undefined) {
    const f = xmlEntryFixture();
    f.addDocument(DOC, CREDIT_KEY, creditXml(), policy ? { acquisitionCredit: policy } : {});
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: DOC, locationId: P.location });
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: DOC, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    return { f, preview, result };
  }

  it('Simples: custo = vNF, crédito zero, mensagem do Simples', async () => {
    const { preview, result } = await enter(SIMPLES);
    expect(preview.acquisitionCredit).toMatchObject({ regime: 'simples_nacional', reason: 'simples_sem_credito', abates: { icms: false, pisCofins: false, ipi: false, icmsSt: false } });
    expect(preview.lines.map((line) => [line.xmlItem, line.costCents, line.recoverableCredits?.totalCents])).toEqual([[1, 105_750, 0], [2, 35_083, 0]]);
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 140_833, recoverableCreditCents: 0 });
    expect(result.receipt.totalCostCents).toBe(140_833);
  });

  it('Lucro Presumido: abate o ICMS no recebimento, no razão e na trilha', async () => {
    const { f, preview, result } = await enter(PRESUMIDO);
    expect(preview.lines.map((line) => [line.xmlItem, line.costCents, line.recoverableCredits])).toEqual([
      [1, 87_750, { icmsCents: 18_000, pisCents: 0, cofinsCents: 0, totalCents: 18_000 }],
      [2, 31_083, { icmsCents: 4_000, pisCents: 0, cofinsCents: 0, totalCents: 4_000 }],
    ]);
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 118_833, recoverableCreditCents: 22_000 });
    expect(result.receipt.lines.map((line) => [line.xmlItemNumber, line.costCents])).toEqual([[1, 87_750], [2, 31_083]]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 100_000, valueCents: 87_750 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productB)).toMatchObject({ qtyMilli: 3_000, valueCents: 31_083 });
    const audit = f.events.find((event) => event.action === 'purchases.xml_entry.confirm');
    expect(audit?.after).toMatchObject({ acquisitionCredit: { regime: 'lucro_presumido', reason: 'presumido_abate_icms', recoverableCreditCents: 22_000 } });
  });

  it('Lucro Real: abate ICMS, PIS e COFINS (Σ custos 108443 = vNF 140833 − créditos 32390)', async () => {
    const { f, preview, result } = await enter(REAL);
    expect(preview.lines.map((line) => [line.xmlItem, line.costCents, line.recoverableCredits?.totalCents])).toEqual([[1, 80_096, 25_654], [2, 28_347, 6_736]]);
    expect(preview.totals).toEqual({ goodsCents: 133_333, totalCostCents: 108_443, recoverableCreditCents: 32_390 });
    expect(result.receipt.totalCostCents).toBe(108_443);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ valueCents: 80_096 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productB)).toMatchObject({ valueCents: 28_347 });
  });

  it('sem perfil fiscal na data: nada abatido e a prévia diz como resolver', async () => {
    const { preview } = await enter(undefined);
    expect(preview.acquisitionCredit).toMatchObject({ regime: null, reason: 'sem_perfil_fiscal' });
    expect(preview.acquisitionCredit.message).toContain('Configure o regime em Configurações fiscais');
    expect(preview.totals?.totalCostCents).toBe(140_833);
  });

  it('quem não vê custo não recebe o crédito por item nem os totais (R-F5-08); a regra do regime aparece', async () => {
    const f = xmlEntryFixture();
    f.addDocument(DOC, CREDIT_KEY, creditXml(), { acquisitionCredit: REAL });
    // `purchases.create` sem `view`: não vê custo (R-F5-08: `purchases.view` revela custo).
    const preview = await f.xmlEntries.preview(f.ctx('estoquista-sem-custo', accessWith(['create'])), { receivedDocumentId: DOC, locationId: P.location });
    expect(preview.costVisible).toBe(false);
    expect(preview.lines.every((line) => line.recoverableCredits === undefined && line.costCents === undefined)).toBe(true);
    expect(preview.totals).toBeUndefined();
    expect(preview.acquisitionCredit.reason).toBe('real_abate_icms_pis_cofins');
  });

  it('a nota de sempre (3 itens, sem PIS/COFINS) no Presumido abate só o vICMS de cada item', async () => {
    const f = xmlEntryFixture();
    f.documents.update(XP.docThree, { acquisitionCredit: PRESUMIDO });
    const preview = await f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: XP.docThree, locationId: P.location });
    // antes: 2750, 1498, 322 (Σ 4570 = vNF); vICMS 300, 160 e 36
    expect(preview.lines.map((line) => [line.xmlItem, line.costCents])).toEqual([[1, 2_450], [2, 1_338], [3, 286]]);
    expect(preview.totals).toEqual({ goodsCents: 4_133, totalCostCents: 4_074, recoverableCreditCents: 496 });
  });
});
