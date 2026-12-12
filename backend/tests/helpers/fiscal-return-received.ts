import { accessKeyCheckDigit } from '../../shared/src/fiscal-keys.js';
import { MATRIZ } from './fiscal-cenarios.js';

import type { ReceivedReturnSource } from '../../api/src/fiscal/events/returns/index.js';
import type { FiscalScope } from '../../api/src/fiscal/issuance/index.js';

/*
 * F4-E4: NF-e RECEBIDA SINTETICA (nfeProc) com 2 itens, como o fornecedor emite (leiaute 4.00, MOC 7.0 Anexo I, grupos
 * det/prod e det/imposto). O fornecedor fica em SP para a devolução sair com CFOP interno (5202).
 */
export const RECEIVED_SUPPLIER_CNPJ = '11222333000181';
export const RECEIVED_ID = '0c5a0000-0000-4000-8000-0000000e4001';

export function receivedAccessKey(seq = 1): string {
  const base = `352612${RECEIVED_SUPPLIER_CNPJ}55001${String(seq).padStart(9, '0')}1${String(seq).padStart(8, '0')}`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

export function receivedNfeXmlText(key: string): string {
  const det = (n: number, product: { code: string; name: string; ncm: string; q: string; unit: string; total: string; desc?: string }) =>
    `<det nItem="${n}"><prod><cProd>${product.code}</cProd><cEAN>SEM GTIN</cEAN><xProd>${product.name}</xProd><NCM>${product.ncm}</NCM><CFOP>5102</CFOP>`
    + `<uCom>UN</uCom><qCom>${product.q}</qCom><vUnCom>${product.unit}</vUnCom><vProd>${product.total}</vProd>${product.desc ? `<vDesc>${product.desc}</vDesc>` : ''}`
    + '<indTot>1</indTot></prod><imposto><ICMS><ICMS00><orig>0</orig><CST>00</CST><modBC>3</modBC><vBC>0.00</vBC><pICMS>18.00</pICMS><vICMS>0.00</vICMS>'
    + '</ICMS00></ICMS></imposto></det>';
  return '<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe'
    + `${key}" versao="4.00"><ide><cUF>35</cUF><mod>55</mod><serie>1</serie><nNF>1</nNF><dhEmi>2026-12-08T09:00:00-03:00</dhEmi><tpNF>1</tpNF></ide>`
    + `<emit><CNPJ>${RECEIVED_SUPPLIER_CNPJ}</CNPJ><xNome>Fornecedor SINTETICO Ltda</xNome><enderEmit><xLgr>Rua do Fornecedor SINTETICA</xLgr><nro>200</nro><xBairro>Industrial</xBairro><cMun>3550308</cMun><xMun>Sao Paulo</xMun><UF>SP</UF><CEP>01002000</CEP><cPais>1058</cPais><xPais>BRASIL</xPais></enderEmit>`
    + '<IE>110042490114</IE><CRT>3</CRT></emit><dest><CNPJ>12345678000195</CNPJ><xNome>Empresa SINTETICO</xNome></dest>'
    + det(1, { code: 'PARAF', name: 'Parafuso SINTETICO', ncm: '73181500', q: '10.0000', unit: '25.0000000000', total: '250.00' })
    + det(2, { code: 'PORCA', name: 'Porca SINTETICO', ncm: '73181600', q: '3', unit: '10.00', total: '30.00', desc: '1.00' })
    + '<total><ICMSTot><vProd>280.00</vProd><vFrete>9.00</vFrete><vSeg>0.00</vSeg><vDesc>1.00</vDesc><vOutro>0.00</vOutro><vNF>288.00</vNF></ICMSTot></total>'
    + `</infNFe></NFe><protNFe versao="4.00"><infProt><chNFe>${key}</chNFe><nProt>135260000000001</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;
}

export function receivedNfeXml(seq = 1): { receivedId: string; accessKey: string; body: Uint8Array | null } {
  const accessKey = receivedAccessKey(seq);
  return { receivedId: RECEIVED_ID, accessKey, body: new TextEncoder().encode(receivedNfeXmlText(accessKey)) };
}

/** Fonte da recebida em memória: a linha da F1 (autorizada, estabelecimento MATRIZ) e o XML guardado (G1). */
export function staticReceivedSource(scope: FiscalScope, xml: { receivedId: string; accessKey: string; body: Uint8Array | null }): ReceivedReturnSource {
  return {
    async load(asked, receivedId) {
      if (asked.tenantId !== scope.tenantId || asked.companyId !== scope.companyId || receivedId !== xml.receivedId) return null;
      return { receivedId, model: 'nfe', accessKey: xml.accessKey, providerStatus: 'autorizada', establishmentId: MATRIZ, xml: xml.body };
    },
  };
}
