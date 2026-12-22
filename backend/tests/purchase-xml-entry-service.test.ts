import { describe, expect, it, vi } from 'vitest';

import { AccessDeniedError } from '../api/src/access-control/require-access.js';
import { PURCHASE_XML_ERRORS } from '../api/src/purchases/xml-entry/index.js';
import { BUYER_APPROVER, accessWith, newKey } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import {
  EMITTER_CNPJ, KEY_3_ITENS, KEY_CX12, P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE, RP, XP, lotXml, readFixture, xmlEntryFixture,
} from './helpers/purchase-xml-entry-fixtures.js';

import type { ReceiptPayablePort } from '../api/src/purchases/receipts/receipt.types.js';
import type { XmlEntryChoiceInput, XmlEntryConfirmInput } from '../api/src/purchases/xml-entry/index.js';

/*
 * F5-C3 — entrada por XML da nota recebida sobre o recebimento da C2, o razão e as notas em memória (mesmas regras de
 * escrita). A prova no Postgres real (trava da nota, índices únicos, gatilhos, RLS, duas conexões, importação F2-I2 pelo
 * razão) está em f5-entrada-por-xml.integration.test.ts. Dados SINTETICOS.
 */
const PORTUGUESE_FORBIDDEN = /\b(the|is|was|not|already|required|invalid)\b/iu;

async function errorOf(work: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown>; message: string } | null> {
  return work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; details?: Record<string, unknown>; message: string });
}

/** XML SINTETICO de dois itens: o parafuso e um item que o catálogo não conhece. */
function xmlWithUnknown(accessKey: string): Uint8Array {
  return new TextEncoder().encode(`<nfeProc><NFe><infNFe Id="NFe${accessKey}"><ide><tpAmb>1</tpAmb></ide><emit><CNPJ>${EMITTER_CNPJ}</CNPJ></emit>
<det nItem="1"><prod><cProd>PARAF-SINT-01</cProd><cEAN>SEM GTIN</cEAN><xProd>Parafuso SINTETICO</xProd><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>2.00</vUnCom><vProd>2.00</vProd></prod></det>
<det nItem="2"><prod><cProd>DESCONHECIDO-99</cProd><cEAN>SEM GTIN</cEAN><xProd>Item que o catalogo nao tem SINTETICO</xProd><uCom>UN</uCom><qCom>1.0000</qCom><vUnCom>3.00</vUnCom><vProd>3.00</vProd></prod></det>
<total><ICMSTot><vProd>5.00</vProd></ICMSTot></total></infNFe></NFe></nfeProc>`);
}

const keyFor = (n: number) => `352612${EMITTER_CNPJ}55001${String(9_000_000 + n).padStart(9, '0')}1${String(n).padStart(8, '0')}${n % 10}`;

describe('F5-C3: prévia e confirmação da entrada por XML', () => {
  it('3 itens sem pedido: sugestão por GTIN e código, custo do XML rateado (Σ = vNF) e entrada no estoque pelo recebimento de origem xml', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(preview.supplier).toEqual({ partyId: P.supplierA, name: 'Fornecedor A SINTETICO' });
    expect(preview.lines.map((line) => [line.xmlItem, line.suggestion.reason, line.suggestion.productId, line.qtyStockMilli, line.costCents])).toEqual([
      [1, 'gtin', P.productA, 10_000, 2750],
      [2, 'codigo_fornecedor', P.productB, 4_000, 1498],
      [3, 'codigo_fornecedor', P.productC, 3_000, 322],
    ]);
    // FIX-PEND-78: sem perfil fiscal na nota em memória → nada abatido (crédito 0; custo = vNF).
    expect(preview.totals).toEqual({ goodsCents: 4133, totalCostCents: 4570, recoverableCreditCents: 0 });
    expect(preview).toMatchObject({ unmatchedItems: [], divergences: [], readyToConfirm: true, costVisible: true, payable: { existingDocumentId: null, willCreate: true } });

    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result).toMatchObject({ replayed: false, receiptId: preview.receiptId, payableDocumentId: null, orderStatus: null,
      receipt: { status: 'confirmado', source: 'xml', receivedFiscalDocumentId: XP.docThree, totalCostCents: 4570, goodsCents: 4133 } });
    expect(result.receipt.lines.map((line) => [line.xmlItemNumber, line.productCents, line.costCents, line.stockQtyMilli])).toEqual([[1, 2500, 2750, 10_000], [2, 1333, 1498, 4_000], [3, 300, 322, 3_000]]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 10_000, valueCents: 2750 });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productB)).toMatchObject({ qtyMilli: 4_000, valueCents: 1498 });
    const movements = f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_receipt');
    expect(movements.map((row) => row.effectKey)).toEqual(result.receipt.lines.map((line) => `purchase-receipt:${result.receiptId}:${line.id}`));
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([expect.objectContaining({ kind: 'entrada_xml', accessKey: KEY_3_ITENS, receivedFiscalDocumentId: XP.docThree,
      receiptId: result.receiptId, supplierPartyId: P.supplierA, previewHash: preview.previewHash })]);
    expect(f.events.map((event) => event.action)).toEqual(expect.arrayContaining(['purchases.receipt.create', 'purchases.receipt.confirm', 'purchases.xml_entry.confirm']));
  });

  it('o custo médio novo é ESTIMADO e fica fora do previewHash: venda no meio não invalida a prévia', async () => {
    const f = xmlEntryFixture();
    await f.stockIn(P.productA, 10_000, 10_000);
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const before = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    // (R$ 100,00 + R$ 27,50) / 20,000 = R$ 6,3750 por unidade
    expect(before.lines[0]!.estimatedAverageCost).toBe('6.3750');
    await f.sale(P.productA, 5_000);
    const after = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(after.previewHash).toBe(before.previewHash);
    expect(after.lines[0]!.estimatedAverageCost).not.toBe(before.lines[0]!.estimatedAverageCost);
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: before.previewHash, idempotencyKey: newKey('xml') });
    expect(result.movements[0]).toMatchObject({ valueCents: 2750, companyQtyMilli: 15_000, companyValueCents: 7750 });
  });

  it('sugere pelo vínculo salvo antes do GTIN; "salvar vínculo" grava versão nova só quando muda', async () => {
    const f = xmlEntryFixture();
    await f.entries.saveLink(undefined, PURCHASE_SCOPE, { supplierPartyId: P.supplierA, supplierCode: 'PARAF-SINT-01', purchaseUnit: 'UN', productId: XP.productGtinTwin,
      conversionFactor4: 10_000, createdBy: 'comprador-1' });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(preview.lines[0]!.suggestion).toEqual({ productId: XP.productGtinTwin, orderLineId: null, conversionFactor4: 10_000, reason: 'vinculo_salvo' });
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 1, productId: P.productA, conversionFactor4: 10_000, saveLink: true }];
    const chosen = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location, choices });
    expect(chosen.lines[0]!.chosen.productId).toBe(P.productA);
    await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, choices, previewHash: chosen.previewHash, idempotencyKey: newKey('xml') });
    expect(f.entries.linksOf(PURCHASE_SCOPE).map((link) => [link.productId, link.version])).toEqual([[XP.productGtinTwin, 1], [P.productA, 2]]);
    expect(f.events.map((event) => event.action)).toContain('purchases.supplier_link.save');
  });

  it('nfe-cx12: fator 12 sugerido pelo vínculo e 24,000 UN no estoque (custo exibido 5,0000)', async () => {
    const f = xmlEntryFixture();
    await f.entries.saveLink(undefined, PURCHASE_SCOPE, { supplierPartyId: P.supplierA, supplierCode: 'COPO-CX12-SINT', purchaseUnit: 'CX', productId: XP.productCopo,
      conversionFactor4: 120_000, createdBy: 'comprador-1' });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location });
    expect(preview.lines).toEqual([expect.objectContaining({ xmlItem: 1, purchaseUnit: 'CX', qtyMilli: 2_000, qtyStockMilli: 24_000, costCents: 12_000, estimatedAverageCost: '5.0000',
      suggestion: { productId: XP.productCopo, orderLineId: null, conversionFactor4: 120_000, reason: 'vinculo_salvo' } })]);
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result.movements).toEqual([expect.objectContaining({ productId: XP.productCopo, qtyMilli: 24_000, valueCents: 12_000, averageUnitCost: '5.0000' })]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, XP.productCopo)).toMatchObject({ qtyMilli: 24_000, valueCents: 12_000 });
  });

  it('nota de homologação → 409 PURCHASE_XML_HOMOLOGATION (pelo ambiente da nota ou pelo tpAmb do XML)', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docHomolog, locationId: P.location }))).toMatchObject({ code: 'PURCHASE_XML_HOMOLOGATION', statusCode: 409 });
    const id = 'e0000000-0000-4000-8000-000000000010';
    f.addDocument(id, '35261212345678000195550010000012361000012367', readFixture('nfe-homologacao.SINTETICO.xml'), { environment: 'simulacao' });
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: id, locationId: P.location }))).toMatchObject({ code: 'PURCHASE_XML_HOMOLOGATION' });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
  });

  it('nota cancelada, denegada, desconhecida, recusada pelo destinatário ou que não é NF-e não entra (409 PURCHASE_XML_NOT_ENTERABLE)', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const cases: Array<Record<string, string>> = [{ status: 'cancelada' }, { status: 'denegada' }, { status: 'desconhecida' }, { manifestationStatus: 'nao_realizada' },
      { manifestationStatus: 'desconhecimento' }, { model: 'cte' }];
    for (const [index, change] of cases.entries()) {
      const id = `e0000000-0000-4000-8000-00000000002${index}`;
      f.addDocument(id, keyFor(20 + index), readFixture('nfe-cx12.SINTETICO.xml'), change);
      expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: id, locationId: P.location })), JSON.stringify(change)).toMatchObject({ code: 'PURCHASE_XML_NOT_ENTERABLE', statusCode: 409 });
    }
    // Cancelada DEPOIS da prévia: o confirm confere de novo com a nota travada e nada entra.
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    f.documents.update(XP.docThree, { status: 'cancelada' });
    expect(await errorOf(f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') })))
      .toMatchObject({ code: 'PURCHASE_XML_NOT_ENTERABLE' });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
  });

  it('a mesma nota em dois recebimentos → 409 PURCHASE_XML_ALREADY_ENTERED; confirmar duas vezes com a mesma chave → replayed', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    const body: XmlEntryConfirmInput = { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') };
    const first = await f.xmlEntries.confirm(who, body);
    const replay = await f.xmlEntries.confirm(who, body);
    expect(replay).toMatchObject({ replayed: true, receiptId: first.receiptId, receipt: { status: 'confirmado' } });
    const again = await errorOf(f.xmlEntries.confirm(who, { ...body, idempotencyKey: newKey('xml') }));
    expect(again).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED', statusCode: 409, details: { receiptId: first.receiptId, enteredBy: 'entrada_xml' } });
    expect(await errorOf(f.xmlEntries.confirm(who, { ...body, locationId: P.unitLocation }))).toMatchObject({ code: 'PURCHASE_XML_IDEMPOTENCY_CONFLICT' });
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location }))).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED' });
    // Duas confirmações ao mesmo tempo (chaves diferentes) de outra nota: uma entra, a outra é recusada; um movimento só.
    const cx = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }] });
    const race = await Promise.allSettled([1, 2].map(() => f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location,
      choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }], previewHash: cx.previewHash, idempotencyKey: newKey('xml') })));
    expect(race.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(race.find((outcome) => outcome.status === 'rejected')).toMatchObject({ reason: { code: 'PURCHASE_XML_ALREADY_ENTERED' } });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.productId === XP.productCopo)).toHaveLength(1);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toHaveLength(2);
  });

  it('nota que já virou conta: a entrada reaproveita a conta (a porta da C4 não é chamada); sem conta, a porta decide', async () => {
    const ensurePayable = vi.fn(async () => ({ payableDocumentId: 'f0000000-0000-4000-8000-0000000000c4', created: true }));
    const port: ReceiptPayablePort<unknown> = { ensurePayable };
    const f = xmlEntryFixture({ payable: port });
    f.documents.update(XP.docThree, { payableDocumentId: XP.payable });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(preview.payable).toEqual({ existingDocumentId: XP.payable, willCreate: false });
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result).toMatchObject({ payableDocumentId: XP.payable, receipt: { payableDocumentId: XP.payable } });
    expect(ensurePayable).not.toHaveBeenCalled();
    const cx = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }] });
    const second = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }],
      previewHash: cx.previewHash, idempotencyKey: newKey('xml') });
    expect(ensurePayable).toHaveBeenCalledTimes(1);
    expect(second.payableDocumentId).toBe('f0000000-0000-4000-8000-0000000000c4');
  });

  it('emitente diferente do fornecedor do pedido → 422 PURCHASE_XML_SUPPLIER_MISMATCH; emitente sem cadastro de fornecedor → 422', async () => {
    const f = xmlEntryFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierB, locationId: P.location, lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 250 }] });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location, purchaseOrderId: order.id })))
      .toMatchObject({ code: 'PURCHASE_XML_SUPPLIER_MISMATCH', statusCode: 422 });
    const id = 'e0000000-0000-4000-8000-000000000031';
    const otherEmitter = new TextDecoder().decode(readFixture('nfe-cx12.SINTETICO.xml')).replace(`<CNPJ>${EMITTER_CNPJ}</CNPJ>`, '<CNPJ>11444777000161</CNPJ>');
    f.addDocument(id, KEY_CX12, new TextEncoder().encode(otherEmitter), { emitterCnpj: '11444777000161' });
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: id, locationId: P.location }))).toMatchObject({ code: 'PURCHASE_XML_SUPPLIER_NOT_FOUND', statusCode: 422 });
  });

  it('XML com DOCTYPE é recusado sem interpretar; XML que não confere com a nota (chave ou emitente) também', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const doctype = new TextEncoder().encode(`<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><NFe><infNFe Id="NFe${KEY_CX12}">&e;</infNFe></NFe>`);
    f.addDocument('e0000000-0000-4000-8000-000000000041', KEY_CX12, doctype);
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: 'e0000000-0000-4000-8000-000000000041', locationId: P.location })))
      .toMatchObject({ code: 'PURCHASE_XML_INVALID', statusCode: 422, details: { reason: 'xml_inseguro_ou_malformado' } });
    f.addDocument('e0000000-0000-4000-8000-000000000042', keyFor(42), readFixture('nfe-cx12.SINTETICO.xml'));
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: 'e0000000-0000-4000-8000-000000000042', locationId: P.location })))
      .toMatchObject({ code: 'PURCHASE_XML_INVALID', details: { reason: 'chave_diverge_da_nota' } });
    f.addDocument('e0000000-0000-4000-8000-000000000043', KEY_CX12, null);
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: 'e0000000-0000-4000-8000-000000000043', locationId: P.location })))
      .toMatchObject({ code: 'PURCHASE_XML_UNAVAILABLE', statusCode: 409 });
  });

  it('item sem vínculo bloqueia a confirmação (422 PURCHASE_XML_ITEM_UNMATCHED); com a escolha da pessoa, entra', async () => {
    const f = xmlEntryFixture();
    const id = 'e0000000-0000-4000-8000-000000000051';
    f.addDocument(id, keyFor(51), xmlWithUnknown(keyFor(51)));
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: id, locationId: P.location });
    expect(preview).toMatchObject({ unmatchedItems: [2], readyToConfirm: false });
    expect(preview.lines[1]).toMatchObject({ xmlItem: 2, suggestion: { productId: null, reason: 'nenhum' }, chosen: { productId: null } });
    expect(await errorOf(f.xmlEntries.confirm(who, { receivedDocumentId: id, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') })))
      .toMatchObject({ code: 'PURCHASE_XML_ITEM_UNMATCHED', statusCode: 422, details: { items: [2] } });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 2, productId: P.productC, conversionFactor4: 10_000 }];
    const fixed = await f.xmlEntries.preview(who, { receivedDocumentId: id, locationId: P.location, choices });
    expect(fixed.readyToConfirm).toBe(true);
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: id, locationId: P.location, choices, previewHash: fixed.previewHash, idempotencyKey: newKey('xml') });
    expect(result.receipt.lines.map((line) => line.productId)).toEqual([P.productA, P.productC]);
    // Escolha de produto que não é produto ativo → 422.
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: [{ xmlItem: 1, productId: P.service, conversionFactor4: 10_000 }] })))
      .toMatchObject({ code: 'PURCHASE_XML_CHOICE_INVALID' });
  });

  it('lote e validade do XML (rastro) quando o produto exige: dois lotes → duas entradas; sem rastro, o lote é pedido', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const withLots = 'e0000000-0000-4000-8000-000000000061';
    f.addDocument(withLots, keyFor(61), lotXml(keyFor(61)));
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: withLots, locationId: P.location });
    expect(preview.lines.map((line) => [line.lot?.code, line.qtyStockMilli, line.costCents, line.lotMissing])).toEqual([['L-A', 6_000, 2999, false], ['L-B', 4_000, 2000, false]]);
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: withLots, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result.movements.map((movement) => movement.lotId)).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(result.movements.map((movement) => movement.lotId)).size).toBe(2);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, RP.lotProduct)).toMatchObject({ qtyMilli: 10_000, valueCents: 4999 });

    const noRastro = 'e0000000-0000-4000-8000-000000000062';
    f.addDocument(noRastro, keyFor(62), lotXml(keyFor(62), { lots: [] }));
    const missing = await f.xmlEntries.preview(who, { receivedDocumentId: noRastro, locationId: P.location });
    expect(missing).toMatchObject({ readyToConfirm: false, lines: [{ lotMissing: true, lot: null }] });
    expect(await errorOf(f.xmlEntries.confirm(who, { receivedDocumentId: noRastro, locationId: P.location, previewHash: missing.previewHash, idempotencyKey: newKey('xml') })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_LOT_REQUIRED', statusCode: 422 });
    const choices: XmlEntryChoiceInput[] = [{ xmlItem: 1, productId: RP.lotProduct, conversionFactor4: 10_000, newLot: { code: 'L-MANUAL', expiresOn: '2028-03-01' } }];
    const fixed = await f.xmlEntries.preview(who, { receivedDocumentId: noRastro, locationId: P.location, choices });
    expect(fixed.readyToConfirm).toBe(true);
    await f.xmlEntries.confirm(who, { receivedDocumentId: noRastro, locationId: P.location, choices, previewHash: fixed.previewHash, idempotencyKey: newKey('xml') });
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, RP.lotProduct)).toMatchObject({ qtyMilli: 20_000 });
    // Lote informado para produto que não controla lote → 422.
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location,
      choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000, newLot: { code: 'X' } }] }))).toMatchObject({ code: 'PURCHASE_XML_CHOICE_INVALID' });
  });

  it('divergência com o pedido segue a C2: quantidade a mais pede aceite de purchases.approve; estoquista não aceita (403)', async () => {
    const f = xmlEntryFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location,
      lines: [{ productId: XP.productCopo, qtyMilli: 1_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 }] });
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(keeper, { receivedDocumentId: XP.docCx, locationId: P.location, purchaseOrderId: order.id });
    // Nota de 1 item e pedido de 1 linha: sugestão pelo pedido (fator e linha do pedido).
    expect(preview.lines[0]!.suggestion).toEqual({ productId: XP.productCopo, orderLineId: order.lines[0]!.id, conversionFactor4: 120_000, reason: 'pedido' });
    expect(preview.divergences).toEqual([expect.objectContaining({ kind: 'quantidade_a_mais', expected: '1.000', received: '2.000', blocking: true })]);
    expect(preview).toMatchObject({ canAcceptDivergences: false, pendingDivergenceIds: [preview.divergences[0]!.id] });
    const body = { receivedDocumentId: XP.docCx, locationId: P.location, purchaseOrderId: order.id, previewHash: preview.previewHash };
    expect(await errorOf(f.xmlEntries.confirm(keeper, { ...body, idempotencyKey: newKey('xml') }))).toMatchObject({ code: 'PURCHASE_DIVERGENCE_NOT_ACCEPTED', statusCode: 409 });
    expect(await errorOf(f.xmlEntries.confirm(keeper, { ...body, idempotencyKey: newKey('xml'), acceptedDivergenceIds: preview.pendingDivergenceIds }))).toBeInstanceOf(AccessDeniedError);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
    const approver = f.ctx('aprovador-1', BUYER_APPROVER);
    const result = await f.xmlEntries.confirm(approver, { ...body, idempotencyKey: newKey('xml'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(result).toMatchObject({ orderStatus: 'recebido', receipt: { divergences: [expect.objectContaining({ kind: 'quantidade_a_mais', acceptedBy: 'aprovador-1' })] } });
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(2_000);
  });

  it('prévia velha (o pedido recebeu outra entrada depois) → 409 PURCHASE_XML_PREVIEW_STALE', async () => {
    const f = xmlEntryFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location,
      lines: [{ productId: XP.productCopo, qtyMilli: 3_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 }] });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, purchaseOrderId: order.id });
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [{ orderLineId: order.lines[0]!.id, productId: XP.productCopo, qtyMilli: 1_000, purchaseUnit: 'CX', conversionFactor4: 120_000,
      unitPriceCents: 6000, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], 1);
    const manual = await f.receipts.preview(who, receipt.id);
    await f.receipts.confirm(who, receipt.id, { previewHash: manual.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(await errorOf(f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, purchaseOrderId: order.id, previewHash: preview.previewHash,
      idempotencyKey: newKey('xml') }))).toMatchObject({ code: 'PURCHASE_XML_PREVIEW_STALE', statusCode: 409 });
  });

  it('nota que entrou pela importação de produtos (F2-I2) não entra de novo por XML', async () => {
    const f = xmlEntryFixture();
    await f.entries.insert(undefined, PURCHASE_SCOPE, { id: 'f0000000-0000-4000-8000-0000000000a1', kind: 'importacao_produtos', accessKey: KEY_CX12, receivedFiscalDocumentId: null,
      receiptId: null, fiscalProductImportId: 'f0000000-0000-4000-8000-0000000000a2', supplierPartyId: null, purchaseOrderId: null, idempotencyKey: null, requestFingerprint: null,
      previewHash: null, createdBy: 'importador' });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const refused = await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location }));
    expect(refused).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED', statusCode: 409, details: { enteredBy: 'importacao_produtos', reason: 'entrou pela importação de produtos' } });
    expect(refused?.message).toContain('importação de produtos');
    expect(await f.xmlEntries.status(who, XP.docCx)).toMatchObject({ entered: true, enteredBy: 'importacao_produtos', receiptId: null, enterable: { ok: false } });
  });

  it('unidade: membro sem unidade não usa depósito de unidade (422) nem vê pedido de unidade (404) e não fica sabendo do recebimento da unidade', async () => {
    const f = xmlEntryFixture();
    const inUnit = f.ctx('estoquista-loja', STOCKKEEPER, { businessUnitIds: [P.unit] });
    const noUnit = f.ctx('estoquista-sem-unidade', STOCKKEEPER, { businessUnitIds: [] });
    expect(await errorOf(f.xmlEntries.preview(noUnit, { receivedDocumentId: XP.docThree, locationId: P.unitLocation }))).toMatchObject({ code: 'PURCHASE_RECEIPT_LOCATION_INVALID', statusCode: 422 });
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.unitLocation, businessUnitId: P.unit,
      lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 250 }] }, PURCHASE_SCOPE, [P.unit]);
    expect(await errorOf(f.xmlEntries.preview(noUnit, { receivedDocumentId: XP.docThree, locationId: P.location, purchaseOrderId: order.id })))
      .toMatchObject({ code: 'PURCHASE_ORDER_NOT_FOUND', statusCode: 404 });
    const preview = await f.xmlEntries.preview(inUnit, { receivedDocumentId: XP.docThree, locationId: P.unitLocation });
    const result = await f.xmlEntries.confirm(inUnit, { receivedDocumentId: XP.docThree, locationId: P.unitLocation, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result.receipt.businessUnitId).toBe(P.unit);
    const hidden = await errorOf(f.xmlEntries.preview(noUnit, { receivedDocumentId: XP.docThree, locationId: P.location }));
    expect(hidden).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED' });
    expect(hidden?.details).not.toHaveProperty('receiptId');
    expect(await f.xmlEntries.status(noUnit, XP.docThree)).toMatchObject({ entered: true, receiptId: null });
    expect(await f.xmlEntries.status(inUnit, XP.docThree)).toMatchObject({ entered: true, receiptId: result.receiptId });
  });

  it('nota de outra empresa → 404 igual ao inexistente; mesma chave de acesso em outra empresa entra à parte', async () => {
    const f = xmlEntryFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docOther, locationId: P.location }))).toMatchObject({ code: 'PURCHASE_XML_DOCUMENT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: 'e0000000-0000-4000-8000-0000000000ff', locationId: P.location })))
      .toMatchObject({ code: 'PURCHASE_XML_DOCUMENT_NOT_FOUND', statusCode: 404 });
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    const other = f.ctx('estoquista-b', STOCKKEEPER, { scope: PURCHASE_OTHER_SCOPE });
    const otherPreview = await f.xmlEntries.preview(other, { receivedDocumentId: XP.docOther, locationId: P.otherCompanyLocation,
      choices: [1, 2, 3].map((xmlItem) => ({ xmlItem, productId: RP.otherProduct, conversionFactor4: 10_000 })) });
    const otherResult = await f.xmlEntries.confirm(other, { receivedDocumentId: XP.docOther, locationId: P.otherCompanyLocation,
      choices: [1, 2, 3].map((xmlItem) => ({ xmlItem, productId: RP.otherProduct, conversionFactor4: 10_000 })), previewHash: otherPreview.previewHash, idempotencyKey: newKey('xml') });
    expect(otherResult.replayed).toBe(false);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toHaveLength(1);
    expect(f.entries.entriesOf(PURCHASE_OTHER_SCOPE)).toEqual([expect.objectContaining({ accessKey: KEY_3_ITENS, receivedFiscalDocumentId: XP.docOther })]);
  });

  it('o XML é lido do armazenamento FORA de qualquer transação (preparar fora, conferir dentro)', async () => {
    const f = xmlEntryFixture();
    let open = 0;
    const transaction = f.xmlBackend.transaction.bind(f.xmlBackend);
    vi.spyOn(f.xmlBackend, 'transaction').mockImplementation(async (scope, work) => transaction(scope, async (tx) => {
      open += 1;
      try {
        return await work(tx);
      } finally {
        open -= 1;
      }
    }));
    const fetch = f.documents.fetch.bind(f.documents);
    const openAtFetch: number[] = [];
    vi.spyOn(f.documents, 'fetch').mockImplementation(async (file) => {
      openAtFetch.push(open);
      return fetch(file);
    });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(openAtFetch.length).toBeGreaterThanOrEqual(2);
    expect(openAtFetch.every((count) => count === 0)).toBe(true);
  });

  it('perfil sem purchases.create recebe 403 antes de ler a nota; mensagens em português', async () => {
    const f = xmlEntryFixture();
    const reader = f.ctx('leitura-1', accessWith(['view']));
    const read = vi.spyOn(f.documents, 'read');
    expect(await errorOf(f.xmlEntries.preview(reader, { receivedDocumentId: XP.docThree, locationId: P.location }))).toBeInstanceOf(AccessDeniedError);
    expect(await errorOf(f.xmlEntries.confirm(reader, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: 'a'.repeat(64), idempotencyKey: newKey('xml') })))
      .toBeInstanceOf(AccessDeniedError);
    expect(read).not.toHaveBeenCalled();
    expect(await f.xmlEntries.status(reader, XP.docThree)).toMatchObject({ entered: false, enterable: { ok: true } });
    for (const [code, { message }] of Object.entries(PURCHASE_XML_ERRORS)) expect(message, code).not.toMatch(PORTUGUESE_FORBIDDEN);
  });
});
