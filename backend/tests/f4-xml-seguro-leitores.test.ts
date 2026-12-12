import { describe, expect, it } from 'vitest';

import { parseFiscalXmlTree } from '../api/src/fiscal/archive/xml-inspector.js';
import { cceProofFromXml } from '../api/src/fiscal/events/correction-letter.service.js';
import { receivedOriginalFromXml } from '../api/src/fiscal/events/returns/received-return-xml.js';
import { authorizationProofFromXml, eventProofFromXml } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { readPayableInstallments, readReceivedProducts, readReceivedReformTaxes } from '../api/src/fiscal/received/index.js';
import { supplierKey } from './helpers/fiscal-received-fakes.js';

/*
 * FIX-O9 (item 1): todo leitor de XML fiscal que interpreta conteúdo VINDO DE FORA (itens e duplicatas da nota recebida,
 * totais da Reforma, devolução de compra, prova de evento e de autorização devolvidas pela Focus, data do registro da CC-e)
 * usa o parser seguro do projeto (`fiscal/archive/xml-inspector.ts`): limite de 1 MiB ANTES de interpretar, DOCTYPE e
 * entidade recusados, estrutura mínima do modelo conferida, comentário ignorado (tag falsa dentro dele não vale) e CDATA
 * lido como texto. Dados SINTETICOS.
 */

const KEY = supplierKey(31);
const enc = (text: string) => new TextEncoder().encode(text);
const XXE = '<?xml version="1.0"?><!DOCTYPE nfeProc [<!ENTITY ext SYSTEM "file:///SINTETICO">]>';
/** Comentário que ocupa o tamanho pedido (XML continua válido; só o tamanho importa). */
const padding = (bytes: number) => `<!--${'x'.repeat(bytes)}-->`;

const det = (n: number, name: string, extra = '') => `<det nItem="${n}"><prod><cProd>COD-${n}</cProd><cEAN>SEM GTIN</cEAN><xProd>${name}</xProd>`
  + `<NCM>73181500</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>2.50</vUnCom><vProd>2.50</vProd></prod>`
  + `<imposto><ICMS><ICMS00><orig>0</orig></ICMS00></ICMS></imposto>${extra}</det>`;

function nfe(body: { items?: string; cobr?: string; total?: string; prolog?: string; tail?: string } = {}) {
  return `${body.prolog ?? '<?xml version="1.0" encoding="UTF-8"?>'}<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${KEY}">`
    + `<ide><mod>55</mod><dhEmi>2026-12-01T10:00:00-03:00</dhEmi></ide>`
    + `<emit><CNPJ>11222333000181</CNPJ><xNome>Fornecedor SINTETICO</xNome><IE>ISENTO</IE><enderEmit><xLgr>Rua</xLgr><cMun>3550308</cMun><UF>SP</UF></enderEmit></emit>`
    + `${body.items ?? det(1, 'Parafuso SINTETICO')}`
    + `<total><ICMSTot><vNF>2.50</vNF></ICMSTot>${body.total ?? ''}</total>`
    + `${body.cobr ?? ''}</infNFe></NFe>${body.tail ?? ''}</nfeProc>`;
}

const cobr = (dups: string) => `<cobr><fat><nFat>1</nFat></fat>${dups}</cobr>`;
const dup = (n: string, d: string, v: string) => `<dup><nDup>${n}</nDup><dVenc>${d}</dVenc><vDup>${v}</vDup></dup>`;
const reform = (vIBS: string, vCBS: string) => `<IBSCBSTot><gIBS><vIBS>${vIBS}</vIBS></gIBS><gCBS><vCBS>${vCBS}</vCBS></gCBS></IBSCBSTot>`;
const returnInput = { receivedId: 'r-SINTETICO', accessKey: KEY, establishmentId: 'e-SINTETICO', ownerUserId: 'u-SINTETICO' };

describe('FIX-O9 (1): árvore segura do XML fiscal', () => {
  it('recusa DOCTYPE/entidade externa, XML malformado e acima de 1 MiB; ignora comentário e lê CDATA como texto', () => {
    expect(() => parseFiscalXmlTree(`${XXE}<nfeProc>&ext;</nfeProc>`)).toThrowError(expect.objectContaining({ code: 'FISCAL_XML_UNSAFE' }));
    expect(() => parseFiscalXmlTree('<nfeProc><NFe></nfeProc>')).toThrowError(expect.objectContaining({ code: 'FISCAL_XML_INVALID' }));
    expect(() => parseFiscalXmlTree(nfe({ tail: padding(1024 * 1024) }))).toThrowError(expect.objectContaining({ code: 'FISCAL_XML_INVALID' }));
    const tree = parseFiscalXmlTree('<a><!-- <b>falso</b> --><b><![CDATA[x <c> & y]]></b></a>');
    expect(tree.descendants(tree.root, 'b').map((node) => node.text)).toEqual(['x <c> & y']);
    expect(tree.descendants(tree.root, 'c')).toEqual([]);
  });
});

describe('FIX-O9 (1): itens da nota recebida (importar produtos)', () => {
  it('lê os itens válidos; CDATA vira texto e o item "falso" dentro de comentário não aparece', () => {
    const xml = nfe({ items: `${det(1, '<![CDATA[Porca <M8> & arruela]]>')}<!-- ${det(2, 'Falso')} -->` });
    const parsed = readReceivedProducts(enc(xml));
    expect(parsed.valid).toBe(true);
    expect(parsed.items.map((item) => [item.itemNumber, item.name])).toEqual([[1, 'Porca <M8> & arruela']]);
  });

  it.each([
    ['entidade externa', `${XXE}${nfe({ prolog: '' })}`],
    ['XML malformado', nfe().replace('</NFe>', '')],
    ['acima de 1 MiB', nfe({ tail: padding(1024 * 1024) })],
    ['sem a estrutura da NF-e', `<outro><det nItem="1"><prod><cProd>A</cProd><xProd>B</xProd><qCom>1</qCom><vUnCom>1</vUnCom></prod></det></outro>`],
  ])('%s → leitura recusada (nada é sugerido)', (_name, xml) => {
    expect(readReceivedProducts(enc(xml))).toEqual({ items: [], valid: false });
  });
});

describe('FIX-O9 (1): duplicatas da nota recebida (conta a pagar)', () => {
  it('lê cobr/dup da NF-e; duplicata dentro de comentário não conta', () => {
    const xml = nfe({ cobr: cobr(`${dup('001', '2027-01-10', '1.50')}<!-- ${dup('002', '2027-02-10', '9.99')} -->${dup('003', '2027-03-10', '1.00')}`) });
    expect(readPayableInstallments(enc(xml))).toEqual({
      installments: [{ number: '001', dueDate: '2027-01-10', amountCents: 150 }, { number: '003', dueDate: '2027-03-10', amountCents: 100 }], valid: true,
    });
  });

  it('CT-e: cobr dentro de infCTeNorm; NFS-e Nacional: sem duplicatas', () => {
    const cte = `<cteProc><CTe><infCte Id="CTe${KEY}"><infCTeNorm>${cobr(dup('1', '2027-01-05', '10.00'))}</infCTeNorm></infCte></CTe></cteProc>`;
    expect(readPayableInstallments(enc(cte))).toEqual({ installments: [{ number: '1', dueDate: '2027-01-05', amountCents: 1000 }], valid: true });
    expect(readPayableInstallments(enc('<NFSe><infNFSe><nNFSe>1</nNFSe></infNFSe></NFSe>'))).toEqual({ installments: [], valid: true });
  });

  it.each([
    ['entidade externa', `${XXE}${nfe({ prolog: '', cobr: cobr(dup('1', '2027-01-10', '1.00')) })}`],
    ['XML malformado', nfe({ cobr: cobr(dup('1', '2027-01-10', '1.00')) }).replace('</cobr>', '')],
    ['acima de 1 MiB', nfe({ cobr: cobr(dup('1', '2027-01-10', '1.00')), tail: padding(1024 * 1024) })],
    ['raiz que não é nota fiscal', `<outro>${cobr(dup('1', '2027-01-10', '1.00'))}</outro>`],
  ])('%s → fora do leiaute (a sugestão cai para uma parcela pelo total)', (_name, xml) => {
    expect(readPayableInstallments(enc(xml))).toEqual({ installments: [], valid: false });
  });
});

describe('FIX-O9 (1): IBS/CBS destacados (Reforma) da nota recebida', () => {
  it('lê total/IBSCBSTot; o grupo dentro de comentário é ignorado; CDATA no valor é texto', () => {
    expect(readReceivedReformTaxes(enc(nfe({ total: reform('1.23', '4.56') })))).toEqual({ ibsCents: 123, cbsCents: 456 });
    expect(readReceivedReformTaxes(enc(nfe({ total: `<!-- ${reform('9.99', '9.99')} -->` })))).toBeNull();
    expect(readReceivedReformTaxes(enc(nfe({ total: reform('<![CDATA[2.00]]>', '0.10') })))).toEqual({ ibsCents: 200, cbsCents: 10 });
  });

  it.each([
    ['entidade externa', `${XXE}${nfe({ prolog: '', total: reform('1.00', '1.00') })}`],
    ['XML malformado', nfe({ total: reform('1.00', '1.00') }).replace('</total>', '')],
    ['acima de 1 MiB', nfe({ total: reform('1.00', '1.00'), tail: padding(1024 * 1024) })],
    ['fora de total/infNFe', `<outro>${reform('1.00', '1.00')}</outro>`],
  ])('%s → sem destaque (null)', (_name, xml) => {
    expect(readReceivedReformTaxes(enc(xml))).toBeNull();
  });
});

describe('FIX-O9 (1): devolução de compra (itens do XML recebido)', () => {
  it('lê o item real; item falso em comentário não entra; CDATA no nome é texto', () => {
    const original = receivedOriginalFromXml(enc(nfe({ items: `${det(1, '<![CDATA[Cabo <2m>]]>')}<!-- ${det(2, 'Falso')} -->` })), returnInput);
    expect(original.items.map((item) => [item.itemId, item.description, item.origin])).toEqual([['1', 'Cabo <2m>', 0]]);
  });

  it.each([
    ['entidade externa', `${XXE}${nfe({ prolog: '' })}`],
    ['XML malformado', nfe().replace('</infNFe>', '')],
    ['acima de 1 MiB', nfe({ tail: padding(1024 * 1024) })],
  ])('%s → recusa (FISCAL_RETURN_SOURCE_UNAVAILABLE)', (_name, xml) => {
    expect(() => receivedOriginalFromXml(enc(xml), returnInput)).toThrowError(expect.objectContaining({ code: 'FISCAL_RETURN_SOURCE_UNAVAILABLE' }));
  });
});

describe('FIX-O9 (1): provas devolvidas pela Focus (XML de evento e de autorização)', () => {
  const event = (ret: string, prefix = '') => `${prefix}<procEventoCTe><eventoCTe><infEvento><chCTe>${KEY}</chCTe><tpEvento>110111</tpEvento></infEvento></eventoCTe>${ret}</procEventoCTe>`;
  const ret = (nProt: string) => `<retEventoCTe><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><chCTe>${KEY}</chCTe><tpEvento>110111</tpEvento>`
    + `<dhRegEvento>2026-12-10T10:00:00-03:00</dhRegEvento><nProt>${nProt}</nProt></infEvento></retEventoCTe>`;

  it('lê o retorno do evento real; retorno falso dentro de comentário não prova nada', () => {
    expect(eventProofFromXml(event(ret('135260000000001')), '110111', 15, { accessKey: KEY, environment: 'homologacao' })).toMatchObject({ nProt: '135260000000001', chave: KEY });
    expect(eventProofFromXml(event(`<!-- ${ret('135260000000002')} -->`), '110111', 15)).toBeNull();
  });

  it('entidade externa, malformado e acima de 1 MiB → sem prova', () => {
    expect(eventProofFromXml(event(ret('135260000000001'), XXE), '110111', 15)).toBeNull();
    expect(eventProofFromXml(event(ret('135260000000001')).replace('</retEventoCTe>', ''), '110111', 15)).toBeNull();
    expect(eventProofFromXml(event(`${ret('135260000000001')}${padding(1024 * 1024)}`), '110111', 15)).toBeNull();
  });

  it('autorização: infProt real; infProt dentro de comentário não vale; DOCTYPE → sem prova', () => {
    const prot = `<protCTe><infProt><tpAmb>2</tpAmb><chCTe>${KEY}</chCTe><dhRecbto>2026-12-01T10:00:00-03:00</dhRecbto><nProt>135260000000009</nProt><cStat>100</cStat></infProt></protCTe>`;
    expect(authorizationProofFromXml(`<cteProc><CTe/>${prot}</cteProc>`, 'cte')).toMatchObject({ chave: KEY, nProt: '135260000000009', cStat: '100' });
    expect(authorizationProofFromXml(`<cteProc><CTe/><!-- ${prot} --></cteProc>`, 'cte')).toBeNull();
    expect(authorizationProofFromXml(`${XXE}<cteProc><CTe/>${prot}</cteProc>`, 'cte')).toBeNull();
  });
});

describe('FIX-O9 (1): data do registro da CC-e', () => {
  it('dhRegEvento vem do retorno do evento, nunca de um comentário', () => {
    const xml = (inner: string) => `<procEventoNFe><evento><infEvento><chNFe>${KEY}</chNFe><tpEvento>110110</tpEvento><nSeqEvento>1</nSeqEvento></infEvento></evento>`
      + `<!-- <dhRegEvento>2020-01-01T00:00:00-03:00</dhRegEvento> --><retEvento><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><chNFe>${KEY}</chNFe><tpEvento>110110</tpEvento>`
      + `<nSeqEvento>1</nSeqEvento>${inner}<nProt>135260000000077</nProt></infEvento></retEvento></procEventoNFe>`;
    expect(cceProofFromXml('nfe', 1, enc(xml('<dhRegEvento>2026-12-10T10:00:00-03:00</dhRegEvento>')))).toEqual({ protocol: '135260000000077', registeredAt: '2026-12-10T13:00:00.000Z' });
    expect(cceProofFromXml('nfe', 1, enc(xml('')))).toEqual({ protocol: '135260000000077', registeredAt: null });
  });
});
