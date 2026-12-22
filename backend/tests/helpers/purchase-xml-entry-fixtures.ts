import { readFileSync } from 'node:fs';

import { PurchaseXmlEntryService } from '../../api/src/purchases/xml-entry/xml-entry.service.js';
import { inMemoryXmlEntryBackend } from '../../api/src/purchases/xml-entry/xml-entry.backend.js';
import { InMemoryReceivedDocuments } from '../../api/src/purchases/xml-entry/received-document.reader.js';
import { InMemoryXmlEntryRepository } from '../../api/src/purchases/xml-entry/xml-entry.repository.js';
import { P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE } from './purchase-fixtures.js';
import { RP, receiptFixture } from './purchase-receipt-fixtures.js';

import type { ReceiptPayablePort } from '../../api/src/purchases/receipts/receipt.types.js';
import type { PurchaseScope } from '../../api/src/purchases/purchases.types.js';
import type { ReceivedDocumentSnapshot } from '../../api/src/purchases/xml-entry/received-document.reader.js';

/**
 * F5-C3: cenário SINTETICO da entrada por XML em memória — o do recebimento da C2 (`receiptFixture`: compras, razão em
 * memória, recebimento) + as notas recebidas com o XML guardado + a entrada (vínculos salvos, catálogo e fornecedor pelo
 * CNPJ). A prova no Postgres (travas, índices únicos, RLS, gatilhos) está em `f5-entrada-por-xml.integration.test.ts`.
 */
export const XML_FIXTURES = new URL('../fixtures/nfe-recebida/', import.meta.url);
export const readFixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(name, XML_FIXTURES)));

/** CNPJ do emitente dos XMLs SINTETICOS (o fornecedor A do cenário). */
export const EMITTER_CNPJ = '12345678000195';
export const KEY_3_ITENS = '35261212345678000195550010000012341000012345';
export const KEY_CX12 = '35261212345678000195550010000012351000012356';
export const KEY_HOMOLOGACAO = '35261212345678000195550010000012361000012367';

export const XP = {
  ...RP,
  docThree: 'e0000000-0000-4000-8000-000000000001',
  docCx: 'e0000000-0000-4000-8000-000000000002',
  docHomolog: 'e0000000-0000-4000-8000-000000000003',
  docOther: 'e0000000-0000-4000-8000-0000000000b1',
  /** Copo em caixa com 12 (estoque em UN). */
  productCopo: 'b0000000-0000-4000-8000-0000000000c2',
  /** Segundo produto com o mesmo GTIN do parafuso (variação de cadastro). */
  productGtinTwin: 'b0000000-0000-4000-8000-0000000000c3',
  payable: 'f0000000-0000-4000-8000-000000000001',
} as const;

export function xmlEntryFixture(options: { payable?: ReceiptPayablePort<unknown> } = {}) {
  const base = receiptFixture(options.payable ? { payable: options.payable } : {});
  const documents = new InMemoryReceivedDocuments();
  const entries = new InMemoryXmlEntryRepository();
  base.backend.purchases.references
    .addProduct(PURCHASE_SCOPE, { id: XP.productCopo, name: 'Copo SINTETICO', unit: 'UN' })
    .addProduct(PURCHASE_SCOPE, { id: XP.productGtinTwin, name: 'Parafuso gêmeo SINTETICO', unit: 'UN' });
  base.ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: XP.productCopo, name: 'Copo SINTETICO' });
  base.ledgerRepository.seedProduct(PURCHASE_SCOPE, { productId: XP.productGtinTwin, name: 'Parafuso gêmeo SINTETICO' });
  entries
    .addParty(PURCHASE_SCOPE, { id: P.supplierA, name: 'Fornecedor A SINTETICO', document: EMITTER_CNPJ })
    .addParty(PURCHASE_SCOPE, { id: P.supplierB, name: 'Fornecedor B SINTETICO', document: '11222333000181' })
    .addParty(PURCHASE_OTHER_SCOPE, { id: P.otherCompanySupplier, name: 'Fornecedor da B SINTETICO', document: EMITTER_CNPJ })
    .addCatalogItem(PURCHASE_SCOPE, { id: P.productA, sku: 'PARAF-SINT-01', gtin: '7891234567895' })
    .addCatalogItem(PURCHASE_SCOPE, { id: P.productB, sku: 'porca-sint-02' })
    .addCatalogItem(PURCHASE_SCOPE, { id: P.productC, sku: 'ARRUELA-SINT-03' })
    .addCatalogItem(PURCHASE_SCOPE, { id: XP.productCopo, sku: 'COPO-UN' })
    .addCatalogItem(PURCHASE_SCOPE, { id: RP.lotProduct, sku: 'LEITE-SINT' })
    .addCatalogItem(PURCHASE_OTHER_SCOPE, { id: RP.otherProduct, sku: 'PARAF-SINT-01', gtin: '7891234567895' });
  const backend = inMemoryXmlEntryBackend({ receiptBackend: base.backend, documents, entries, now: base.now, ...(options.payable ? { payable: options.payable } : {}) });
  const xmlEntries = new PurchaseXmlEntryService({ backend });

  /** Nota recebida SINTETICA (autorizada, em simulação, com ciência) com o XML guardado. */
  function addDocument(id: string, accessKey: string, xml: Uint8Array | null, over: Partial<Omit<ReceivedDocumentSnapshot, 'id' | 'xmlFile' | 'recipientRefused'>> = {},
    scope: PurchaseScope = PURCHASE_SCOPE) {
    documents.add(scope, {
      id, accessKey, model: 'nfe', environment: 'simulacao', emitterCnpj: EMITTER_CNPJ, emitterName: 'Fornecedor SINTETICO Ltda', status: 'autorizada',
      manifestationStatus: 'ciencia', payableDocumentId: null, ...over, xml,
    });
  }

  addDocument(XP.docThree, KEY_3_ITENS, readFixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'));
  addDocument(XP.docCx, KEY_CX12, readFixture('nfe-cx12.SINTETICO.xml'));
  addDocument(XP.docHomolog, KEY_HOMOLOGACAO, readFixture('nfe-homologacao.SINTETICO.xml'), { environment: 'homologacao' });
  addDocument(XP.docOther, KEY_3_ITENS, readFixture('nfe-3-itens-frete-ipi-st.SINTETICO.xml'), {}, PURCHASE_OTHER_SCOPE);

  return { ...base, documents, entries, xmlBackend: backend, xmlEntries, addDocument };
}

/** XML SINTETICO com um item de produto com lote (dois lotes no `rastro`). */
export function lotXml(accessKey: string, options: { lots?: Array<{ code: string; qty: string; dVal?: string }>; qCom?: string; vProd?: string; vDesc?: string } = {}): Uint8Array {
  const lots = options.lots ?? [{ code: 'L-A', qty: '6.0000', dVal: '2027-12-31' }, { code: 'L-B', qty: '4.0000', dVal: '2028-01-31' }];
  const rastro = lots.map((lot) => `<rastro><nLote>${lot.code}</nLote><qLote>${lot.qty}</qLote><dFab>2027-01-10</dFab>${lot.dVal ? `<dVal>${lot.dVal}</dVal>` : ''}</rastro>`).join('');
  const vProd = options.vProd ?? '50.00';
  const vDesc = options.vDesc ?? '0.01';
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe"><NFe><infNFe Id="NFe${accessKey}"><ide><tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ></emit>
<det nItem="1"><prod><cProd>LEITE-SINT</cProd><cEAN>SEM GTIN</cEAN><xProd>Leite SINTETICO</xProd><uCom>UN</uCom><qCom>${options.qCom ?? '10.0000'}</qCom><vUnCom>5.00</vUnCom><vProd>${vProd}</vProd><vDesc>${vDesc}</vDesc>${rastro}</prod>
<imposto><ICMS><ICMS00><vICMS>0.00</vICMS></ICMS00></ICMS></imposto></det>
<total><ICMSTot><vProd>${vProd}</vProd><vDesc>${vDesc}</vDesc></ICMSTot></total><infAdic><infCpl>XML SINTETICO de teste com lote</infCpl></infAdic></infNFe></NFe></nfeProc>`);
}

export { P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE, RP };

/** FIX-F5-O4 (M3): a nota `nfe-3-itens-frete-ipi-st.SINTETICO.xml` no formato JSON que a importação F2-I2 recebe (os mesmos números). */
export const NOTA_3_ITENS_JSON = {
  nfeProc: { NFe: { infNFe: {
    det: [
      { nItem: '1', prod: { cProd: 'PARAF-SINT-01', cEAN: '7891234567895', xProd: 'Parafuso sextavado SINTETICO', NCM: '73181500', CFOP: '5102', uCom: 'UN', qCom: '10.0000',
        vUnCom: '2.5000000000', vProd: '25.00', vFrete: '2.00', vDesc: '1.00' },
        imposto: { ICMS: { ICMS00: { orig: '0', CST: '00', vICMS: '3.00' } }, IPI: { cEnq: '999', IPITrib: { CST: '50', vIPI: '1.20' } } } },
      { nItem: '2', prod: { cProd: 'PORCA-SINT-02', cEAN: 'SEM GTIN', xProd: 'Porca M8 SINTETICA', NCM: '73181600', CFOP: '5403', uCom: 'un', qCom: '4.0000',
        vUnCom: '3.3325000000', vProd: '13.33' },
        imposto: { ICMS: { ICMS10: { orig: '0', CST: '10', vICMS: '1.60', vBCST: '16.00', vICMSST: '0.67' } } } },
      { nItem: '3', prod: { cProd: 'ARRUELA-SINT-03', cEAN: 'SEM GTIN', xProd: 'Arruela lisa SINTETICA', NCM: '73182200', CFOP: '5102', uCom: 'UN', qCom: '3.0000',
        vUnCom: '1.0000000000', vProd: '3.00' },
        imposto: { ICMS: { ICMS00: { orig: '0', CST: '00', vICMS: '0.36' } } } },
    ],
    total: { ICMSTot: { vProd: '41.33', vFrete: '3.00', vSeg: '0.50', vDesc: '1.00', vOutro: '0.00', vIPI: '1.20', vST: '0.67', vNF: '45.70' } },
  } } },
};
