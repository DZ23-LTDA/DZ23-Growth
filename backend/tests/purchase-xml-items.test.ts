import { describe, expect, it } from 'vitest';

import { buildXmlLines, purchaseUnitOf, readNfeItems, xmlItemCosts, xmlLineId, xmlMoneyCents, xmlPreviewHash, xmlReceiptId } from '../api/src/purchases/xml-entry/index.js';
import { KEY_3_ITENS, lotXml, readFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { XmlLineChoice } from '../api/src/purchases/xml-entry/index.js';

/*
 * F5-C3 — leitura dos itens da NF-e recebida (XML SINTETICO, dado não confiável) e o custo de aquisição de cada item com
 * os valores do próprio XML (decisão 6: vProd − vDesc + vFrete + vSeg + vOutro + vIPI + vICMSST; PEND-78). Contas puras.
 */
const encode = (text: string) => new TextEncoder().encode(text);
const three = () => readNfeItems(readFixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'));

function minimal(det: string, totals = '', head = '<ide><tpAmb>1</tpAmb></ide><emit><CNPJ>12345678000195</CNPJ></emit>'): Uint8Array {
  return encode(`<NFe><infNFe Id="NFe${KEY_3_ITENS}">${head}${det}<total><ICMSTot>${totals}</ICMSTot></total></infNFe></NFe>`);
}
const det = (n: number, prod: string, imposto = '') => `<det nItem="${n}"><prod>${prod}</prod><imposto>${imposto}</imposto></det>`;
const prodOf = (over: Record<string, string> = {}) => {
  const fields = { cProd: 'X-1', cEAN: 'SEM GTIN', xProd: 'Item SINTETICO', uCom: 'UN', qCom: '1.0000', vUnCom: '1.00', vProd: '1.00', ...over };
  return Object.entries(fields).map(([key, value]) => `<${key}>${value}</${key}>`).join('');
};

describe('F5-C3: leitura dos itens do XML (det/prod, imposto, totais)', () => {
  it('lê os 3 itens, frete, IPI e ST do XML sintético em centavos', () => {
    const read = three();
    expect(read.valid).toBe(true);
    if (!read.valid) return;
    expect(read.facts).toEqual({ accessKey: KEY_3_ITENS, emitterCnpj: '12345678000195', environment: '1' });
    expect(read.items).toEqual([
      expect.objectContaining({ itemNumber: 1, supplierCode: 'PARAF-SINT-01', gtin: '7891234567895', purchaseUnit: 'UN', qtyMilli: 10_000, productCents: 2500,
        discountCents: 100, freightCents: 200, insuranceCents: null, otherCents: null, ipiCents: 120, icmsStCents: 0, unitPriceText: '2.5000000000', lots: [] }),
      // uCom em minúsculas vira a unidade de compra em maiúsculas; o ST vem do ICMS10.
      expect.objectContaining({ itemNumber: 2, supplierCode: 'PORCA-SINT-02', gtin: null, commercialUnit: 'un', purchaseUnit: 'UN', qtyMilli: 4_000, productCents: 1333,
        discountCents: 0, freightCents: null, ipiCents: 0, icmsStCents: 67 }),
      expect.objectContaining({ itemNumber: 3, supplierCode: 'ARRUELA-SINT-03', qtyMilli: 3_000, productCents: 300, ipiCents: 0, icmsStCents: 0 }),
    ]);
    // Cabeçalho = o que o TOTAL tem a mais que os itens: frete 3,00 − 2,00 do item 1 = 1,00; seguro só no total (0,50).
    expect(read.header).toEqual({ freightCents: 100, insuranceCents: 50, otherCents: 0, discountCents: 0, totalCents: 4570, productsCents: 4133 });
  });

  it('custo por item = produto − desconto + frete + seguro + outras + IPI + ST do XML (rateio exato do cabeçalho)', () => {
    const read = three();
    if (!read.valid) throw new Error('XML sintético inválido');
    const costs = xmlItemCosts(read.items, read.header);
    // Seguro do cabeçalho (50) entre os 3 itens pelo líquido [2400, 1333, 300] (Σ 4033): 29,75 / 16,53 / 3,72 → [29, 16, 3]
    // e os 2 centavos que sobram vão para os maiores restos (,75 item 1; ,72 item 3) → [30, 16, 4].
    // Frete do cabeçalho (100) só entre os itens SEM frete próprio (2 e 3), pelo líquido [1333, 300]: 81,63 / 18,37 → [82, 18].
    //   item 1: 2500 − 100 + 120 (IPI) + 200 (frete próprio) + 30 (seguro)        = 2750
    //   item 2: 1333 + 67 (ST) + 82 (frete) + 16 (seguro)                         = 1498
    //   item 3: 300 + 18 (frete) + 4 (seguro)                                      =  322
    expect([...costs.entries()]).toEqual([[1, 2750], [2, 1498], [3, 322]]);
    // Nenhum centavo some: Σ custos = vNF (45,70).
    expect([...costs.values()].reduce((sum, value) => sum + value, 0)).toBe(read.header.totalCents);
  });

  it('XML com DOCTYPE é recusado sem interpretar (entidade externa nunca é lida)', () => {
    const xml = encode(`<?xml version="1.0"?><!DOCTYPE NFe [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><NFe><infNFe Id="NFe${KEY_3_ITENS}">${det(1, prodOf({ xProd: '&xxe;' }))}</infNFe></NFe>`);
    expect(readNfeItems(xml)).toMatchObject({ valid: false, reason: 'xml_inseguro_ou_malformado', items: [] });
  });

  it('XML acima de 1 MiB é recusado antes de interpretar', () => {
    const big = encode(`<NFe><infNFe Id="NFe${KEY_3_ITENS}">${'<!-- x -->'.repeat(110_000)}</infNFe></NFe>`);
    expect(big.byteLength).toBeGreaterThan(1024 * 1024);
    expect(readNfeItems(big)).toMatchObject({ valid: false, reason: 'xml_inseguro_ou_malformado' });
  });

  it('quantidade pelo leitor de MÁQUINA (R-F5-07): vírgula, 4ª casa ≠ 0 e notação científica são recusadas', () => {
    expect(readNfeItems(minimal(det(1, prodOf({ qCom: '2.5000' }))))).toMatchObject({ valid: true, items: [{ qtyMilli: 2_500 }] });
    expect(readNfeItems(minimal(det(1, prodOf({ qCom: '1,5' }))))).toMatchObject({ valid: false, reason: 'qCom_fora_do_formato' });
    expect(readNfeItems(minimal(det(1, prodOf({ qCom: '1.2345' }))))).toMatchObject({ valid: false, reason: 'qCom_com_mais_de_3_casas' });
    expect(readNfeItems(minimal(det(1, prodOf({ qCom: '1e3' }))))).toMatchObject({ valid: false, reason: 'qCom_fora_do_formato' });
    expect(readNfeItems(minimal(det(1, prodOf({ qCom: '0.0000' }))))).toMatchObject({ valid: false, reason: 'qCom_zero' });
  });

  it('dinheiro só com ponto e até 2 casas, em centavos BigInt (nunca Number(reais))', () => {
    expect(xmlMoneyCents('0.07', 'vProd')).toBe(7);
    expect(xmlMoneyCents('1234567890123.45', 'vProd')).toBe(123_456_789_012_345);
    for (const bad of ['1,50', '1.505', '-1.00', ' 1.00', '1e2']) expect(() => xmlMoneyCents(bad, 'vProd'), bad).toThrow();
    expect(readNfeItems(minimal(det(1, prodOf({ vProd: '1,00' }))))).toMatchObject({ valid: false, reason: 'vProd_fora_do_formato' });
  });

  it('totais que não fecham com os itens recusam a nota (vProd, vIPI, vST) e frete do total menor que o dos itens também', () => {
    expect(readNfeItems(minimal(det(1, prodOf()), '<vProd>2.00</vProd>'))).toMatchObject({ valid: false, reason: 'vProd_total_diverge_dos_itens' });
    expect(readNfeItems(minimal(det(1, prodOf(), '<IPI><IPITrib><vIPI>0.10</vIPI></IPITrib></IPI>'), '<vIPI>0.20</vIPI>')))
      .toMatchObject({ valid: false, reason: 'vIPI_total_diverge_dos_itens' });
    expect(readNfeItems(minimal(det(1, prodOf({ vFrete: '1.00' })), '<vFrete>0.50</vFrete>'))).toMatchObject({ valid: false, reason: 'vFrete_total_menor_que_itens' });
    expect(readNfeItems(minimal(det(1, prodOf({ vDesc: '2.00' }))))).toMatchObject({ valid: false, reason: 'vDesc_maior_que_vProd' });
  });

  it('item sem código, nItem repetido ou fora de 1 a 990, sem itens e raiz que não é NF-e → inválido', () => {
    expect(readNfeItems(minimal(det(1, prodOf({ cProd: '' }))))).toMatchObject({ valid: false, reason: 'cProd_fora_do_formato' });
    expect(readNfeItems(minimal(det(1, prodOf()) + det(1, prodOf())))).toMatchObject({ valid: false, reason: 'nItem_repetido' });
    expect(readNfeItems(minimal(det(991, prodOf())))).toMatchObject({ valid: false, reason: 'nItem_fora_do_formato' });
    expect(readNfeItems(minimal(''))).toMatchObject({ valid: false, reason: 'sem_itens' });
    expect(readNfeItems(encode('<CTe><infCte/></CTe>'))).toMatchObject({ valid: false, reason: 'nao_e_nfe' });
  });

  it('rastro: lotes com quantidade e validade; a soma dos lotes precisa dar o qCom', () => {
    const read = readNfeItems(lotXml(KEY_3_ITENS));
    expect(read).toMatchObject({ valid: true, items: [{ lots: [
      { code: 'L-A', qtyMilli: 6_000, manufacturedOn: '2027-01-10', expiresOn: '2027-12-31' },
      { code: 'L-B', qtyMilli: 4_000, manufacturedOn: '2027-01-10', expiresOn: '2028-01-31' },
    ] }] });
    expect(readNfeItems(lotXml(KEY_3_ITENS, { lots: [{ code: 'L-A', qty: '6.0000' }] }))).toMatchObject({ valid: false, reason: 'qLote_nao_soma_qCom' });
    expect(readNfeItems(lotXml(KEY_3_ITENS, { lots: [{ code: 'L-A', qty: '6.0000', dVal: '2027-02-30' }, { code: 'L-B', qty: '4.0000' }] })))
      .toMatchObject({ valid: false, reason: 'dVal_fora_do_formato' });
  });

  it('unidade de compra: uCom em maiúsculas, só letras e números, até 6; vazia → UN', () => {
    expect(purchaseUnitOf('cx')).toBe('CX');
    expect(purchaseUnitOf('Kg.')).toBe('KG');
    expect(purchaseUnitOf('m²')).toBe('M');
    expect(purchaseUnitOf('')).toBe('UN');
    expect(purchaseUnitOf('PACOTE12')).toBe('PACOTE');
  });
});

describe('F5-C3: linhas do recebimento a partir do XML', () => {
  const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
  const productLot = 'b0000000-0000-4000-8000-0000000000d1';

  it('ids determinísticos: a mesma nota na mesma empresa dá o mesmo recebimento; outra empresa, outro', () => {
    const doc = 'e0000000-0000-4000-8000-000000000001';
    expect(xmlReceiptId(scope, doc)).toBe(xmlReceiptId(scope, doc.toUpperCase()));
    expect(xmlReceiptId(scope, doc)).not.toBe(xmlReceiptId({ ...scope, companyId: 'company-2' }, doc));
    expect(xmlReceiptId(scope, doc)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(xmlLineId('r', 1, 0)).not.toBe(xmlLineId('r', 1, 1));
  });

  it('item com dois lotes vira duas linhas; produto, desconto e custo repartidos pela quantidade com soma exata', () => {
    const read = readNfeItems(lotXml(KEY_3_ITENS));
    if (!read.valid) throw new Error('XML sintético inválido');
    const costs = xmlItemCosts(read.items, read.header);
    expect(costs.get(1)).toBe(4999); // 5000 − 1 de desconto
    const choices = new Map<number, XmlLineChoice>([[1, { productId: productLot, orderLineId: null, conversionFactor4: 10_000, newLot: null }]]);
    const lines = buildXmlLines('recebimento-sintetico', read.items, costs, choices, () => true);
    // 6,000 e 4,000: produto 3000 / 2000; desconto 1 → [1, 0]; custo 4999 → 2999,4 / 1999,6 → [2999, 2000] (maior resto).
    expect(lines.map((line) => [line.lot?.code, line.qtyMilli, line.stockQtyMilli, line.productCents, line.discountCents, line.costCents, line.lotIndex]))
      .toEqual([['L-A', 6_000, 6_000, 3000, 1, 2999, 1], ['L-B', 4_000, 4_000, 2000, 0, 2000, 2]]);
    expect(lines.reduce((sum, line) => sum + line.costCents, 0)).toBe(4999);
    expect(lines[0]!.lot).toEqual({ code: 'L-A', expiresOn: '2027-12-31', manufacturedOn: '2027-01-10' });
    // Produto que não controla lote ignora o rastro: uma linha, sem lote.
    const plain = buildXmlLines('recebimento-sintetico', read.items, costs, choices, () => false);
    expect(plain).toHaveLength(1);
    expect(plain[0]).toMatchObject({ lot: null, qtyMilli: 10_000, costCents: 4999 });
  });

  it('CX com 12: 2 caixas viram 24,000 UN no estoque e o valor continua o total da linha', () => {
    const read = readNfeItems(readFixture('nfe-cx12.SINTETICO.xml'));
    if (!read.valid) throw new Error('XML sintético inválido');
    const lines = buildXmlLines('r', read.items, xmlItemCosts(read.items, read.header),
      new Map([[1, { productId: 'b0000000-0000-4000-8000-0000000000c2', orderLineId: null, conversionFactor4: 120_000, newLot: null }]]), () => false);
    expect(lines[0]).toMatchObject({ purchaseUnit: 'CX', qtyMilli: 2_000, stockQtyMilli: 24_000, productCents: 12_000, costCents: 12_000, unitPriceCents: 6000 });
  });

  it('previewHash muda com escolha, quantidade e lote; não depende de custo médio (não entra)', () => {
    const read = readNfeItems(readFixture('nfe-cx12.SINTETICO.xml'));
    if (!read.valid) throw new Error('XML sintético inválido');
    const costs = xmlItemCosts(read.items, read.header);
    const hashWith = (factor: number) => xmlPreviewHash({
      receivedDocumentId: 'doc', accessKey: 'k', xmlSha256: 'a'.repeat(64), purchaseOrderId: null, supplierPartyId: 's', locationId: 'l', header: read.header,
      lines: buildXmlLines('r', read.items, costs, new Map([[1, { productId: 'p', orderLineId: null, conversionFactor4: factor, newLot: null }]]), () => false),
      unmatchedItems: [], divergences: [],
    });
    expect(hashWith(120_000)).toBe(hashWith(120_000));
    expect(hashWith(120_000)).not.toBe(hashWith(10_000));
  });
});
