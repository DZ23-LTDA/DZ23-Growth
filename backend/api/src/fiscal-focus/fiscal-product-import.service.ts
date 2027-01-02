import { NO_REFORM_TAXES, outsideTaxesCents } from '../../../shared/src/acquisition-reform.js';
import { InventoryMathError, parseQuantityMachine } from '../../../shared/src/quantity.js';
import { xmlItemCosts } from '../purchases/xml-entry/xml-entry-lines.js';
import { PurchaseXmlError } from '../purchases/xml-entry/xml-entry.errors.js';
import { FiscalFocusError } from './fiscal-focus.errors.js';

import type { XmlCostItem } from '../purchases/xml-entry/xml-entry-lines.js';
import type {
  FiscalImportedProduct,
  FiscalProductImportRepository,
  FiscalProductImportResult,
  FiscalReceivedInvoiceClient,
} from './fiscal-product-import.types.js';
import { reformCharges } from '../fiscal/tax-rules/index.js';
import type { FiscalActorContext, FiscalProviderCredential } from './fiscal-focus.types.js';

/** F5-L1 (R-F5-01, ADR-0007 P-06): o que a resposta da importação diz sobre o estoque (nada entra por aqui). */
export const FISCAL_IMPORT_STOCK_ENTRY = Object.freeze({
  entered: false as const,
  message: 'Os produtos da nota foram cadastrados ou atualizados no catálogo; o estoque não mudou. Para dar entrada no estoque, use Compras → Notas para dar entrada.',
  next: '/dashboard/compras?aba=notas',
});

export class FiscalProductImportService {
  constructor(
    private readonly repository: FiscalProductImportRepository,
    private readonly client: FiscalReceivedInvoiceClient,
  ) {}

  async importByAccessKey(
    context: FiscalActorContext,
    credential: FiscalProviderCredential,
    input: { accessKey: string; cnpj: string; businessUnitId?: string },
  ): Promise<FiscalProductImportResult> {
    const invoice = await this.client.getReceivedInvoice(
      credential,
      input.accessKey,
      input.cnpj,
    );
    const products = parseReceivedInvoiceProducts(invoice.payload);
    if (products.length === 0) {
      throw new FiscalFocusError(
        'FISCAL_RECEIVED_INVOICE_ITEMS_UNAVAILABLE',
        'A nota recebida ainda não traz os dados completos dos produtos. Confirme a operação no emissor e tente de novo.',
        409,
      );
    }
    const result = await this.repository.import(context, input.accessKey, products, input.businessUnitId);
    // F5-L1 (R-F5-01): a importação só cria ou vincula os produtos; o estoque entra pela entrada por XML em Compras.
    return { ...result, stockEntry: FISCAL_IMPORT_STOCK_ENTRY };
  }
}

/**
 * F5-C3 (R-F5-01, ADR-0007 P-06): o que a entrada no RAZÃO precisava de cada produto da nota. F5-L1: a importação não grava
 * mais estoque; o leitor continua lendo quantidade, custo rateado e lote só como informação (nada disso chega ao estoque), do
 * texto original (nunca do
 * `quantity`/`unitPrice` em ponto flutuante): quantidade em milésimos pelo leitor de MÁQUINA (R-F5-07: só ponto, até 4
 * casas, a 4ª zero), valor total da linha (vProd / valor_bruto) em centavos (só ponto, até 2 casas), o nItem do primeiro
 * item com o código (a chave do efeito `fiscal-import:<chave>:<nItem>`) e o lote do `rastro` (um só por código).
 * Fora do formato: `qtyMilli`/`lineTotalCents` null — a importação recusa a quantidade (422) e entra o valor 0 com custo
 * desconhecido (ADR-0007 §2.6).
 */
export interface FiscalImportedStockInfo {
  qtyMilli: number | null;
  /** vProd (valor bruto da linha), só informativo: NÃO é o custo de entrada (FIX-F5-O4, M3). */
  lineTotalCents: number | null;
  /**
   * FIX-F5-O4 (M3): custo de aquisição da linha = o MESMO rateio da entrada por XML da C3 (`xmlItemCosts` →
   * `allocatePurchaseCosts`): vProd − vDesc + frete + seguro + outras + IPI + ST, com a parte do cabeçalho (o que o total da
   * nota tem a mais que a soma dos itens). Algum valor fora do formato, total que não fecha com os itens ou rateio impossível
   * → null em TODA a nota (entra 0 com custo desconhecido, ADR-0007 §2.6; nunca o vProd bruto).
   * FIX-CUSTO-2027: na nota emitida desde o início da cobrança da CBS soma CBS, IBS, monofásico e Imposto Seletivo, que vêm por fora. A importação
   * não conhece o regime da empresa, então não presume crédito (o número é só informativo; a entrada em Compras usa o perfil fiscal).
   */
  costCents: number | null;
  itemNumber: number;
  lot: { code: string; expiresOn?: string; manufacturedOn?: string } | null;
  /** Mais de um lote DIFERENTE (código ou datas) para o mesmo código de produto (a entrada do razão leva um lote só por movimento). */
  lotConflict: boolean;
}

export type FiscalImportedStockProduct = FiscalImportedProduct & { stock: FiscalImportedStockInfo };

/** Os valores de custo de um item como vieram (centavos; `null` = o item não trouxe o campo) e se algum estava fora do formato. */
type ItemMoney = { cost: XmlCostItem; invalid: boolean; reform: { cents: number; invalid: boolean } };

export function parseReceivedInvoiceProducts(payload: Record<string, unknown>): FiscalImportedStockProduct[] {
  const { items: candidates, totals, issuedOn } = findProductItems(payload);
  const normalized = candidates.map((candidate, index) => normalizeItem(candidate, index + 1)).filter(isNormalized);
  // FIX-F5-O4b (B2): item descartado (sem código, nome, quantidade ou preço) leva os valores dele junto: o frete, o seguro, as
  // outras despesas e o desconto que estão no total virariam "cabeçalho" e iriam para os outros itens. Algum item descartado →
  // custo desconhecido na nota TODA (entra 0, ADR-0007 §2.6), como valor fora do formato.
  const costs = normalized.length === candidates.length ? noteCosts(normalized.map((entry) => entry.money), totals, issuedOn !== null && reformCharges(issuedOn)) : null;
  const products = normalized.map(({ product }) => ({ ...product, stock: { ...product.stock, costCents: costs?.get(product.stock.itemNumber) ?? null } }));
  const consolidated = new Map<string, FiscalImportedStockProduct>();
  for (const product of products) {
    const key = product.sku.toLocaleLowerCase('pt-BR');
    const current = consolidated.get(key);
    consolidated.set(key, current ? {
      ...current,
      quantity: current.quantity + product.quantity,
      stock: {
        qtyMilli: current.stock.qtyMilli === null || product.stock.qtyMilli === null ? null : current.stock.qtyMilli + product.stock.qtyMilli,
        lineTotalCents: current.stock.lineTotalCents === null || product.stock.lineTotalCents === null ? null : current.stock.lineTotalCents + product.stock.lineTotalCents,
        costCents: current.stock.costCents === null || product.stock.costCents === null ? null : current.stock.costCents + product.stock.costCents,
        itemNumber: current.stock.itemNumber,
        lot: current.stock.lot ?? product.stock.lot,
        // FIX-F5-O4 (M3): o MESMO lote em duas linhas não é conflito; só lotes diferentes (código ou datas).
        lotConflict: current.stock.lotConflict || product.stock.lotConflict
          || (current.stock.lot !== null && product.stock.lot !== null && !sameLot(current.stock.lot, product.stock.lot)),
      },
    } : product);
  }
  return [...consolidated.values()];
}

function sameLot(left: NonNullable<FiscalImportedStockInfo['lot']>, right: NonNullable<FiscalImportedStockInfo['lot']>): boolean {
  return left.code.toLocaleUpperCase('pt-BR') === right.code.toLocaleUpperCase('pt-BR')
    && (left.expiresOn ?? null) === (right.expiresOn ?? null) && (left.manufacturedOn ?? null) === (right.manufacturedOn ?? null);
}

/**
 * O custo de cada item pela regra da entrada por XML (C3): o cabeçalho é o que o total da nota tem a mais que a soma dos itens
 * (frete, seguro, outras e desconto); vProd, IPI e ST do total, quando vêm, têm de bater com a soma dos itens. Qualquer
 * coisa fora disso → null (custo desconhecido em toda a nota).
 */
function noteCosts(items: readonly ItemMoney[], totals: Record<string, unknown>, reform2027: boolean): Map<number, number> | null {
  if (items.length === 0 || items.some((item) => item.invalid || (reform2027 && item.reform.invalid))) return null;
  const total = (...names: string[]) => moneyField(firstOf(totals, names));
  const fields = {
    productCents: total('vProd', 'valor_produtos'), ipiCents: total('vIPI', 'valor_ipi'), icmsStCents: total('vST', 'valor_icms_st', 'icms_valor_total_st'),
    freightCents: total('vFrete', 'valor_frete'), insuranceCents: total('vSeg', 'valor_seguro'), otherCents: total('vOutro', 'valor_outras_despesas'),
    discountCents: total('vDesc', 'valor_desconto'),
  };
  if (Object.values(fields).some((field) => field.invalid)) return null;
  const sum = (pick: (item: XmlCostItem) => number | null) => items.reduce((acc, item) => acc + (pick(item.cost) ?? 0), 0);
  for (const [field, pick] of [['productCents', (item: XmlCostItem) => item.productCents], ['ipiCents', (item: XmlCostItem) => item.ipiCents],
    ['icmsStCents', (item: XmlCostItem) => item.icmsStCents]] as const) {
    const value = fields[field].cents;
    if (value !== null && value !== sum(pick)) return null;
  }
  const residual = (value: number | null, pick: (item: XmlCostItem) => number | null): number | null => {
    if (value === null) return 0;
    const rest = value - sum(pick);
    return rest < 0 ? null : rest;
  };
  const header = {
    freightCents: residual(fields.freightCents.cents, (item) => item.freightCents),
    insuranceCents: residual(fields.insuranceCents.cents, (item) => item.insuranceCents),
    otherCents: residual(fields.otherCents.cents, (item) => item.otherCents),
    discountCents: residual(fields.discountCents.cents, (item) => item.discountCents),
  };
  if (Object.values(header).some((value) => value === null)) return null;
  try {
    return xmlItemCosts([...items.map((item) => item.cost)].sort((left, right) => left.itemNumber - right.itemNumber), header as Record<keyof typeof header, number>,
      undefined, reform2027 ? new Map(items.map((item) => [item.cost.itemNumber, item.reform.cents])) : undefined);
  } catch (error) {
    if (error instanceof PurchaseXmlError) return null;
    throw error;
  }
}

/** Data civil da emissão como veio (`dhEmi` do XML ou `data_emissao` da lista plana); null = sem data (vale a regra de 2026). */
function issuedOnOf(value: unknown): string | null {
  return /^(\d{4}-\d{2}-\d{2})(?:T|$)/u.exec(text(value))?.[1] ?? null;
}

/** CBS, IBS, monofásico e Imposto Seletivo do item: nomes do XML (NT 2025.002) ou da lista plana da Focus (`cbs_valor`, `ibs_valor`). */
function reformOf(imposto: Record<string, unknown>, product: Record<string, unknown>, value: Record<string, unknown>): ItemMoney['reform'] {
  const group = record(imposto.IBSCBS);
  const regular = record(group.gIBSCBS);
  const mono = record(group.gIBSCBSMono);
  const flat = (name: string) => product[name] ?? value[name];
  const fields = {
    cbsCents: moneyField(record(regular.gCBS).vCBS ?? flat('cbs_valor')), ibsCents: moneyField(regular.vIBS ?? flat('ibs_valor')),
    monoCbsCents: moneyField(mono.vTotCBSMonoItem), monoIbsCents: moneyField(mono.vTotIBSMonoItem), selectiveCents: moneyField(record(imposto.IS).vIS),
  };
  const cents = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.cents ?? 0])) as Record<keyof typeof fields, number>;
  return { cents: outsideTaxesCents({ ...NO_REFORM_TAXES, ...cents }), invalid: Object.values(fields).some((field) => field.invalid) };
}

function findProductItems(payload: Record<string, unknown>): { items: Record<string, unknown>[]; totals: Record<string, unknown>; issuedOn: string | null } {
  for (const key of ['items', 'itens', 'det']) {
    const value = payload[key];
    // Formato plano (lista de itens no topo): os totais da nota no topo também (valor_frete, valor_desconto…).
    if (Array.isArray(value)) return { items: value.map(record), totals: payload, issuedOn: issuedOnOf(payload.data_emissao ?? payload.dhEmi) };
  }
  const nested = nestedRecord(payload, ['nfeProc', 'NFe', 'infNFe'])
    ?? nestedRecord(payload, ['NFe', 'infNFe'])
    ?? nestedRecord(payload, ['nfe', 'infNFe']);
  const details = nested?.det;
  return { items: Array.isArray(details) ? details.map(record) : [], totals: record(record(nested?.total).ICMSTot), issuedOn: issuedOnOf(record(nested?.ide).dhEmi) };
}

function firstOf(value: Record<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) if (value[name] !== undefined && value[name] !== null && value[name] !== '') return value[name];
  return undefined;
}

/** Campo de dinheiro opcional: ausente → `cents: null`; presente fora do formato → `invalid`. */
function moneyField(value: unknown): { cents: number | null; invalid: boolean } {
  if (value === undefined || value === null || value === '') return { cents: null, invalid: false };
  const cents = machineCents(value);
  return cents === null ? { cents: null, invalid: true } : { cents, invalid: false };
}

/** vICMSST do grupo do ICMS (ICMS10, ICMS70, ICMSSN202…): o primeiro grupo que traz o campo. */
function icmsStOf(imposto: Record<string, unknown>): unknown {
  for (const group of Object.values(record(imposto.ICMS))) {
    const found = record(group).vICMSST;
    if (found !== undefined) return found;
  }
  return undefined;
}

function normalizeItem(value: Record<string, unknown>, fallbackNumber: number): { product: FiscalImportedStockProduct; money: ItemMoney } | undefined {
  const product = record(value.prod ?? value.produto ?? value);
  const sku = text(product.cProd ?? product.codigo_produto ?? product.codigo ?? product.sku);
  const name = text(product.xProd ?? product.descricao ?? product.nome);
  const rawQuantity = product.qCom ?? product.quantidade_comercial ?? product.quantidade;
  const quantity = number(rawQuantity);
  const unitPrice = number(product.vUnCom ?? product.valor_unitario_comercial ?? product.valor_unitario ?? product.preco);
  if (!sku || !name || quantity < 0 || unitPrice < 0) return undefined;
  const itemNumber = positiveInteger(value.nItem ?? value.numero_item) ?? fallbackNumber;
  const lots = rastroOf(product.rastro ?? value.rastro);
  const lineTotalCents = machineCents(product.vProd ?? product.valor_bruto ?? product.valor_total);
  // FIX-F5-O4 (M3): os valores do custo do item, com os nomes do XML (prod/imposto) e os da Focus (lista plana).
  const imposto = record(value.imposto ?? product.imposto);
  const fields = {
    discount: moneyField(product.vDesc ?? product.valor_desconto),
    freight: moneyField(product.vFrete ?? product.valor_frete),
    insurance: moneyField(product.vSeg ?? product.valor_seguro),
    other: moneyField(product.vOutro ?? product.valor_outras_despesas),
    ipi: moneyField(record(record(imposto.IPI).IPITrib).vIPI ?? product.valor_ipi ?? value.valor_ipi),
    st: moneyField(icmsStOf(imposto) ?? product.icms_valor_st ?? product.valor_icms_st ?? value.icms_valor_st),
  };
  const money: ItemMoney = {
    cost: {
      itemNumber, productCents: lineTotalCents ?? 0, discountCents: fields.discount.cents ?? 0, freightCents: fields.freight.cents,
      insuranceCents: fields.insurance.cents, otherCents: fields.other.cents, ipiCents: fields.ipi.cents ?? 0, icmsStCents: fields.st.cents ?? 0,
    },
    invalid: lineTotalCents === null || Object.values(fields).some((field) => field.invalid),
    reform: reformOf(imposto, product, value),
  };
  return {
    money,
    product: {
      itemNumber,
      sku: sku.slice(0, 160),
      name: name.slice(0, 300),
      quantity,
      unitPrice,
      ...optional('ncm', digits(product.NCM ?? product.codigo_ncm), 8),
      ...optional('cfop', digits(product.CFOP ?? product.cfop), 4),
      ...optional('unit', text(product.uCom ?? product.unidade_comercial ?? product.unidade), 12),
      ...optional('barcode', digits(product.cEAN ?? product.codigo_ean_comercial ?? product.ean), 14),
      stock: {
        qtyMilli: machineQuantity(rawQuantity),
        lineTotalCents,
        costCents: null,
        itemNumber,
        lot: lots.length === 1 ? lots[0]! : null,
        lotConflict: lots.length > 1,
      },
    },
  };
}

function isNormalized<T>(value: T | undefined): value is T {
  return value !== undefined;
}

/** Texto (ou número do JSON) → milésimos pelo leitor de máquina; fora do formato → null. */
function machineQuantity(value: unknown): number | null {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  try {
    const qtyMilli = parseQuantityMachine(raw);
    return qtyMilli > 0 ? qtyMilli : null;
  } catch (error) {
    if (error instanceof InventoryMathError) return null;
    throw error;
  }
}

/** Valor de máquina ("123.45", ponto e até 2 casas, ou número do JSON) → centavos em BigInt; fora do formato → null. */
function machineCents(value: unknown): number | null {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{1,13})(?:\.(\d{1,2}))?$/u.exec(raw);
  if (!match) return null;
  const cents = BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0'));
  return cents <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cents) : null;
}

/**
 * `rastro` (um ou vários): nLote e as datas; lote fora do formato fica de fora (a importação pede o lote se o produto exige).
 * FIX-F5-O4b (B1): o MESMO lote repetido no item (mesmo código, sem diferenciar maiúscula, e as mesmas datas — a nota reparte a
 * quantidade do lote em dois `rastro`) é um lote só; só lotes DIFERENTES fazem mais de um (e o conflito).
 */
function rastroOf(value: unknown): Array<{ code: string; expiresOn?: string; manufacturedOn?: string }> {
  const list = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  const lots: Array<{ code: string; expiresOn?: string; manufacturedOn?: string }> = [];
  for (const entry of list) {
    const lot = record(entry);
    const code = text(lot.nLote ?? lot.numero_lote);
    if (!/^[\p{L}\p{N}._/-]{1,60}$/u.test(code)) continue;
    const expiresOn = text(lot.dVal ?? lot.data_validade);
    const manufacturedOn = text(lot.dFab ?? lot.data_fabricacao);
    const parsed = { code, ...(/^\d{4}-\d{2}-\d{2}$/u.test(expiresOn) ? { expiresOn } : {}), ...(/^\d{4}-\d{2}-\d{2}$/u.test(manufacturedOn) ? { manufacturedOn } : {}) };
    if (!lots.some((known) => sameLot(known, parsed))) lots.push(parsed);
  }
  return lots;
}

function nestedRecord(value: Record<string, unknown>, path: string[]): Record<string, unknown> | undefined {
  let current: unknown = value;
  for (const key of path) current = record(current)[key];
  const result = record(current);
  return Object.keys(result).length ? result : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

function number(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(String(value ?? '').replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : -1;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function digits(value: unknown): string {
  return text(value).replace(/\D/gu, '');
}

function optional<K extends string>(key: K, value: string, maxLength: number): { [P in K]?: string } {
  return value ? { [key]: value.slice(0, maxLength) } as { [P in K]?: string } : {};
}
