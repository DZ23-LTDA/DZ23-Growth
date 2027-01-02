import { NFE_XML_ROOTS, tryParseFiscalXmlTree } from '../../fiscal/archive/xml-inspector.js';
import { readNfeReform } from '../../fiscal/received/reform-xml.js';
import { InventoryMathError, parseQuantityMachine } from '../../../../shared/src/quantity.js';

import type { FiscalXmlNode, FiscalXmlTree } from '../../fiscal/archive/xml-inspector.js';
import type { NfeReformFacts } from '../../fiscal/received/reform-xml.js';

/**
 * F5-C3: leitura dos itens da NF-e recebida para a entrada no estoque — XML como DADO NÃO CONFIÁVEL do emitente.
 *
 * - Parser seguro do projeto (`parseFiscalXmlTree`: até 1 MiB ANTES de interpretar, UTF-8 estrito, sem DOCTYPE/ENTITY nem
 *   instrução de processamento, uma raiz, tags balanceadas); só a estrutura da NF-e (`nfeProc`/`NFe` → `infNFe`).
 * - Por item (`det@nItem` 1 a 990, sem repetição): `prod` (cProd, cEAN, xProd, NCM, CFOP, uCom, qCom, vUnCom, vProd, vDesc,
 *   vFrete, vSeg, vOutro, `rastro` nLote/qLote/dFab/dVal) e `imposto` (IPI/IPITrib/vIPI; ICMS/<grupo>/vICMSST).
 * - Quantidade (`qCom`, `qLote`) pelo leitor de MÁQUINA (R-F5-07: só ponto decimal, até 4 casas, a 4ª tem de ser zero);
 *   dinheiro (vProd, vDesc, vFrete, vSeg, vOutro, vIPI, vICMSST e os totais) só com ponto e até 2 casas, para centavos em
 *   BigInt — nunca `Number(reais)`.
 * - Totais (`total/ICMSTot`): Σ vProd, Σ vIPI e Σ vICMSST dos itens têm de bater com o total (senão a nota é recusada:
 *   a conta do custo não fecharia); frete, seguro, outras e desconto do TOTAL que não vieram por item ficam no cabeçalho
 *   (`header`, rateado depois pelo `allocatePurchaseCosts`), nunca somados duas vezes.
 * - Qualquer campo fora do formato → `valid: false` com o motivo (nada é sugerido nem entra).
 * - FIX-PEND-78 (CPC 16): os tributos que podem virar crédito do comprador, só como vieram no documento — ICMS próprio
 *   (`vICMS` do grupo ICMS normal; nos grupos `ICMSSN*` do fornecedor do Simples, o crédito permitido `vCredICMSSN`, nunca o
 *   `vICMS` do ICMSSN900), e o CST, o `vPIS` e o `vCOFINS` dos grupos `PIS` e `COFINS` (PIS-ST e COFINS-ST ficam fora). O CST diz se a
 *   compra dá crédito; o valor do fornecedor serve só para a conferência da nota a partir do fim do PIS e da COFINS. Nenhum é
 *   conferido com o total (o SEFAZ já validou a nota autorizada; a nota não é recusada por eles). Quem decide se abatem é o
 *   regime do estabelecimento (`acquisition-credits.ts`).
 * - FIX-CUSTO-2027: CBS, IBS, monofásico e Imposto Seletivo (`reform`, de `reform-xml.ts`) são lidos à parte. A nota de 2026 os
 *   ignora (campo ruim ali não recusa a nota); a de 2027 usa no custo, no crédito a confirmar e no valor devido.
 */
export const MAX_XML_ITEMS = 990;
const MONEY = /^\d{1,13}(\.\d{1,2})?$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const GTIN_LENGTHS = new Set([8, 12, 13, 14]);
const KEY44 = /^[0-9]{6}[0-9A-Z]{12}[0-9]{26}$/u;
const LOT_CODE = /^[\p{L}\p{N}._/-]{1,60}$/u;

export interface XmlLot {
  code: string;
  /** Quantidade do lote na unidade comercial, em milésimos. */
  qtyMilli: number;
  manufacturedOn: string | null;
  expiresOn: string | null;
}

export interface XmlItem {
  /** nItem (1 a 990). */
  itemNumber: number;
  /** cProd: código do produto no fornecedor. */
  supplierCode: string;
  /** cEAN válido (8, 12, 13 ou 14 dígitos) ou null ("SEM GTIN"). */
  gtin: string | null;
  name: string;
  ncm: string | null;
  cfop: string | null;
  /** uCom como veio (até 6 caracteres) e normalizada para a unidade de compra (maiúsculas e dígitos; vazia → UN). */
  commercialUnit: string;
  purchaseUnit: string;
  /** qCom em milésimos (unidade comercial). */
  qtyMilli: number;
  /** vUnCom como veio (até 10 casas): só exibição. */
  unitPriceText: string;
  productCents: number;
  discountCents: number;
  /** null = o item não trouxe o campo (o valor do total vai para o cabeçalho). */
  freightCents: number | null;
  insuranceCents: number | null;
  otherCents: number | null;
  ipiCents: number;
  icmsStCents: number;
  /** FIX-PEND-78: ICMS próprio destacado (`vICMS`) ou crédito do Simples (`vCredICMSSN`); 0 sem o campo. */
  icmsCents: number;
  /** FIX-PEND-78: `PIS/<grupo>/vPIS` (0 sem o campo). */
  pisCents: number;
  /** FIX-PEND-78: `COFINS/<grupo>/vCOFINS` (0 sem o campo). */
  cofinsCents: number;
  /** `PIS/<grupo>/CST` e `COFINS/<grupo>/CST` (null sem o campo ou fora do formato: sem crédito). */
  pisCst: string | null;
  cofinsCst: string | null;
  lots: XmlLot[];
}

export interface XmlHeader {
  /** Só o que NÃO veio por item (total − Σ itens). */
  freightCents: number;
  insuranceCents: number;
  otherCents: number;
  discountCents: number;
  /** vNF (valor total da nota). */
  totalCents: number;
  productsCents: number;
}

export interface XmlDocumentFacts {
  /** Chave pelo `infNFe@Id` ("NFe" + 44). */
  accessKey: string | null;
  emitterCnpj: string | null;
  /** tpAmb: '1' produção, '2' homologação. */
  environment: '1' | '2' | null;
}

export type XmlReadResult =
  | { valid: true; items: XmlItem[]; header: XmlHeader; facts: XmlDocumentFacts; reform: NfeReformFacts }
  | { valid: false; reason: string; items: []; header: XmlHeader; facts: XmlDocumentFacts };

const EMPTY_HEADER: XmlHeader = Object.freeze({ freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0, totalCents: 0, productsCents: 0 });
const EMPTY_FACTS: XmlDocumentFacts = Object.freeze({ accessKey: null, emitterCnpj: null, environment: null });

class XmlFieldError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** "123.45" → 12345 (BigInt; até 2 casas, só ponto). Fora do formato → erro com o motivo. */
export function xmlMoneyCents(text: string | null, field: string): number {
  if (text === null || !MONEY.test(text)) throw new XmlFieldError(`${field}_fora_do_formato`);
  const [integer = '0', fraction = ''] = text.split('.');
  const cents = BigInt(integer) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new XmlFieldError(`${field}_acima_do_limite`);
  return Number(cents);
}

function optionalMoney(text: string | null, field: string): number | null {
  return text === null ? null : xmlMoneyCents(text, field);
}

function machineQty(text: string | null, field: string): number {
  if (text === null) throw new XmlFieldError(`${field}_ausente`);
  try {
    const qtyMilli = parseQuantityMachine(text);
    if (qtyMilli <= 0) throw new XmlFieldError(`${field}_zero`);
    return qtyMilli;
  } catch (error) {
    if (error instanceof InventoryMathError) {
      throw new XmlFieldError(error.code === 'INVENTORY_QUANTITY_PRECISION' ? `${field}_com_mais_de_3_casas` : `${field}_fora_do_formato`);
    }
    throw error;
  }
}

/** uCom → unidade de compra do recebimento (`^[A-Z0-9]{1,6}$`): maiúsculas, só letras e dígitos, até 6; vazia → UN. */
export function purchaseUnitOf(commercialUnit: string | null): string {
  const normalized = (commercialUnit ?? '').normalize('NFD').replace(/[̀-ͯ]/gu, '').toUpperCase().replace(/[^A-Z0-9]/gu, '').slice(0, 6);
  return normalized === '' ? 'UN' : normalized;
}

function digits(text: string | null): string {
  return (text ?? '').replace(/\D/gu, '');
}

function cnpjOf(text: string | null): string | null {
  const normalized = (text ?? '').toUpperCase().replace(/[^0-9A-Z]/gu, '');
  return /^[0-9A-Z]{12}[0-9]{2}$/u.test(normalized) ? normalized : null;
}

function sumOf(items: readonly XmlItem[], pick: (item: XmlItem) => number | null): number {
  return items.reduce((sum, item) => sum + (pick(item) ?? 0), 0);
}

/** Valor do grupo do ICMS (ICMS00, ICMS10, …, ICMSSN900): o primeiro `vICMSST` dentro de `imposto/ICMS`. */
function icmsSt(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined): number {
  const icms = tree.child(imposto, 'ICMS');
  if (!icms) return 0;
  const found = tree.descendants(icms, 'vICMSST');
  if (found.length === 0) return 0;
  if (found.length > 1) throw new XmlFieldError('vICMSST_repetido');
  return xmlMoneyCents(found[0]!.text.trim() || null, 'vICMSST');
}

/** Um valor que aparece no máximo uma vez dentro do grupo (repetido → nota recusada; ausente → 0). */
function single(tree: FiscalXmlTree, group: FiscalXmlNode | undefined, name: string): number {
  if (!group) return 0;
  const found = tree.descendants(group, name);
  if (found.length === 0) return 0;
  if (found.length > 1) throw new XmlFieldError(`${name}_repetido`);
  return xmlMoneyCents(found[0]!.text.trim() || null, name);
}

/**
 * FIX-PEND-78: o ICMS que o comprador pode creditar como veio no item. Grupo `ICMSSN*` (emitente do Simples, LC 123/2006 art. 23
 * § 1º): só o `vCredICMSSN`. Demais grupos: o `vICMS` próprio (nunca `vICMSST`, `vICMSDeson`, `vICMSMono`, `vICMSEfet`…: outro nome).
 */
function icmsOwn(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined): number {
  const icms = tree.child(imposto, 'ICMS');
  if (!icms) return 0;
  const groups = tree.children(icms);
  if (groups.length > 1) throw new XmlFieldError('ICMS_grupo_repetido');
  const group = groups[0];
  if (!group) return 0;
  return group.name.startsWith('ICMSSN') ? single(tree, group, 'vCredICMSSN') : single(tree, group, 'vICMS');
}

function contributionCst(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined, name: 'PIS' | 'COFINS'): string | null {
  const parent = tree.child(imposto, name);
  const cst = parent ? tree.childText(tree.children(parent)[0], 'CST') : null;
  return cst !== null && /^\d{2}$/u.test(cst) ? cst : null;
}

function ipi(tree: FiscalXmlTree, imposto: FiscalXmlNode | undefined): number {
  const trib = tree.child(tree.child(imposto, 'IPI'), 'IPITrib');
  const value = tree.childText(trib, 'vIPI');
  return value === null ? 0 : xmlMoneyCents(value, 'vIPI');
}

function lotsOf(tree: FiscalXmlTree, product: FiscalXmlNode): XmlLot[] {
  return tree.children(product, 'rastro').map((rastro) => {
    const code = tree.childText(rastro, 'nLote');
    if (code === null || !LOT_CODE.test(code)) throw new XmlFieldError('nLote_fora_do_formato');
    const manufacturedOn = tree.childText(rastro, 'dFab');
    const expiresOn = tree.childText(rastro, 'dVal');
    for (const [field, value] of [['dFab', manufacturedOn], ['dVal', expiresOn]] as const) {
      if (value !== null && (!DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value)) {
        throw new XmlFieldError(`${field}_fora_do_formato`);
      }
    }
    return { code, qtyMilli: machineQty(tree.childText(rastro, 'qLote'), 'qLote'), manufacturedOn, expiresOn };
  });
}

function readItem(tree: FiscalXmlTree, det: FiscalXmlNode): XmlItem {
  const rawNumber = det.attributes.nItem ?? '';
  const itemNumber = /^\d{1,3}$/u.test(rawNumber) ? Number(rawNumber) : Number.NaN;
  if (!Number.isInteger(itemNumber) || itemNumber < 1 || itemNumber > MAX_XML_ITEMS) throw new XmlFieldError('nItem_fora_do_formato');
  const product = tree.child(det, 'prod');
  if (!product) throw new XmlFieldError('prod_ausente');
  const text = (name: string) => tree.childText(product, name);
  const supplierCode = text('cProd');
  if (supplierCode === null || supplierCode.length > 60) throw new XmlFieldError('cProd_fora_do_formato');
  const name = text('xProd');
  if (name === null) throw new XmlFieldError('xProd_ausente');
  const unitPriceText = text('vUnCom');
  if (unitPriceText === null || !/^\d{1,11}(\.\d{1,10})?$/u.test(unitPriceText)) throw new XmlFieldError('vUnCom_fora_do_formato');
  const commercialUnit = (text('uCom') ?? '').slice(0, 6);
  const ean = digits(text('cEAN'));
  const ncm = text('NCM');
  const cfop = text('CFOP');
  const imposto = tree.child(det, 'imposto');
  const item: XmlItem = {
    itemNumber,
    supplierCode,
    gtin: GTIN_LENGTHS.has(ean.length) ? ean : null,
    name: name.slice(0, 300),
    ncm: ncm !== null && /^\d{8}$/u.test(ncm) ? ncm : null,
    cfop: cfop !== null && /^\d{4}$/u.test(cfop) ? cfop : null,
    commercialUnit,
    purchaseUnit: purchaseUnitOf(commercialUnit),
    qtyMilli: machineQty(text('qCom'), 'qCom'),
    unitPriceText,
    productCents: xmlMoneyCents(text('vProd'), 'vProd'),
    discountCents: optionalMoney(text('vDesc'), 'vDesc') ?? 0,
    freightCents: optionalMoney(text('vFrete'), 'vFrete'),
    insuranceCents: optionalMoney(text('vSeg'), 'vSeg'),
    otherCents: optionalMoney(text('vOutro'), 'vOutro'),
    ipiCents: ipi(tree, imposto),
    icmsStCents: icmsSt(tree, imposto),
    icmsCents: icmsOwn(tree, imposto),
    pisCents: single(tree, tree.child(imposto, 'PIS'), 'vPIS'),
    cofinsCents: single(tree, tree.child(imposto, 'COFINS'), 'vCOFINS'),
    pisCst: contributionCst(tree, imposto, 'PIS'),
    cofinsCst: contributionCst(tree, imposto, 'COFINS'),
    lots: lotsOf(tree, product),
  };
  if (item.discountCents > item.productCents) throw new XmlFieldError('vDesc_maior_que_vProd');
  if (item.lots.length > 0 && item.lots.reduce((sum, lot) => sum + lot.qtyMilli, 0) !== item.qtyMilli) throw new XmlFieldError('qLote_nao_soma_qCom');
  if (new Set(item.lots.map((lot) => lot.code.toLocaleUpperCase('pt-BR'))).size !== item.lots.length) throw new XmlFieldError('nLote_repetido');
  return item;
}

function residual(total: number | null, items: readonly XmlItem[], pick: (item: XmlItem) => number | null, field: string): number {
  const fromItems = sumOf(items, pick);
  if (total === null) return 0;
  if (total < fromItems) throw new XmlFieldError(`${field}_total_menor_que_itens`);
  return total - fromItems;
}

function exact(total: number | null, items: readonly XmlItem[], pick: (item: XmlItem) => number, field: string): void {
  if (total !== null && total !== sumOf(items, pick)) throw new XmlFieldError(`${field}_total_diverge_dos_itens`);
}

/** Lê os itens e os totais da NF-e (bytes do XML guardado). Nunca lança: formato ruim → `valid: false` com o motivo. */
export function readNfeItems(xml: Uint8Array): XmlReadResult {
  const tree = tryParseFiscalXmlTree(xml);
  if (!tree) return { valid: false, reason: 'xml_inseguro_ou_malformado', items: [], header: { ...EMPTY_HEADER }, facts: { ...EMPTY_FACTS } };
  const infNFe = NFE_XML_ROOTS.has(tree.root.name) ? tree.descendant(tree.root, 'infNFe') : undefined;
  if (!infNFe) return { valid: false, reason: 'nao_e_nfe', items: [], header: { ...EMPTY_HEADER }, facts: { ...EMPTY_FACTS } };
  const idMatch = /^NFe([0-9A-Z]{44})$/u.exec((infNFe.attributes.Id ?? '').trim());
  const tpAmb = tree.childText(tree.child(infNFe, 'ide'), 'tpAmb');
  const facts: XmlDocumentFacts = {
    accessKey: idMatch && KEY44.test(idMatch[1]!) ? idMatch[1]! : null,
    emitterCnpj: cnpjOf(tree.childText(tree.child(infNFe, 'emit'), 'CNPJ')),
    environment: tpAmb === '1' || tpAmb === '2' ? tpAmb : null,
  };
  try {
    const dets = tree.children(infNFe, 'det');
    if (dets.length === 0) throw new XmlFieldError('sem_itens');
    if (dets.length > MAX_XML_ITEMS) throw new XmlFieldError('itens_demais');
    const items = dets.map((det) => readItem(tree, det));
    if (new Set(items.map((item) => item.itemNumber)).size !== items.length) throw new XmlFieldError('nItem_repetido');
    const totals = tree.child(tree.child(infNFe, 'total'), 'ICMSTot');
    const total = (name: string) => optionalMoney(tree.childText(totals, name), name);
    exact(total('vProd'), items, (item) => item.productCents, 'vProd');
    exact(total('vIPI'), items, (item) => item.ipiCents, 'vIPI');
    exact(total('vST'), items, (item) => item.icmsStCents, 'vST');
    const header: XmlHeader = {
      freightCents: residual(total('vFrete'), items, (item) => item.freightCents, 'vFrete'),
      insuranceCents: residual(total('vSeg'), items, (item) => item.insuranceCents, 'vSeg'),
      otherCents: residual(total('vOutro'), items, (item) => item.otherCents, 'vOutro'),
      discountCents: residual(total('vDesc'), items, (item) => item.discountCents, 'vDesc'),
      totalCents: total('vNF') ?? 0,
      productsCents: sumOf(items, (item) => item.productCents),
    };
    return { valid: true, items: items.sort((left, right) => left.itemNumber - right.itemNumber), header, facts, reform: readNfeReform(tree, infNFe) };
  } catch (error) {
    if (error instanceof XmlFieldError) return { valid: false, reason: error.reason, items: [], header: { ...EMPTY_HEADER }, facts };
    throw error;
  }
}
