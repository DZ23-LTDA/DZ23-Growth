import { createHash, randomUUID } from 'node:crypto';

import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
import { catalogInputForImportedProduct } from '../../fiscal-focus/catalog-fiscal-product-import.repository.js';
import { NFE_XML_ROOTS as NFE_ROOTS, tryParseFiscalXmlTree as safeTree } from '../archive/xml-inspector.js';
import { generatesFinancialEffect } from '../issuance/financial-effects.js';
import { readBefore } from './read-before.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { CatalogItem, CatalogRepository } from '../../catalog/catalog.types.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalImportedProduct } from '../../fiscal-focus/fiscal-product-import.types.js';

/**
 * F4-F3 (REQ-F4-014, tela I4 "Importar produtos"): itens da NOTA RECEBIDA → produtos do catálogo, reaproveitando as regras da
 * importação por chave (`fiscal-focus/catalog-fiscal-product-import.repository.ts`): produto novo com nome, unidade (uCom; fora
 * da lista → UN), NCM, GTIN válido e preço = valor unitário da nota; registro da chave em `fiscal_received_product_imports`
 * (uma importação por nota e empresa — é ele que dá o `productImportId` da recebida).
 *
 * - `previewProductImport`: lê os itens (`det/prod`) do XML GUARDADO da recebida (G1, `xml_recebido`) e sugere, por item, o
 *   vínculo a um produto existente — primeiro pelo GTIN (cEAN), depois pelo código do fornecedor (cProd = SKU, sem diferenciar
 *   maiúscula) — ou "criar". `previewHash` (sha256) cobre os itens e as sugestões: mudou o XML ou o catálogo, muda o hash.
 * - `confirmProductImport`: com o `previewHash` da prévia (outro → 409 FISCAL_PREVIEW_STALE) e as escolhas da pessoa (por item:
 *   vincular a um produto ou criar; sem escolha vale a sugestão), cria os produtos novos e grava o registro da chave na MESMA
 *   transação da trilha (`catalog.item.create` por produto novo e `fiscal_received.products.import`). Idempotente: a mesma
 *   `idempotencyKey` (16–128) com o mesmo corpo devolve o mesmo resultado (`replayed`); com outro corpo → 409
 *   FISCAL_IDEMPOTENCY_CONFLICT; nota já importada com outra chave (ou pelo caminho antigo) → 409
 *   FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED.
 * - NÃO mexe em estoque nem no custo do produto vinculado (entrada completa por XML com estoque e custo é da F5). Só NF-e
 *   autorizada e não recusada pelo destinatário (desconhecimento / operação não realizada → 409).
 * - FIX-O10 (7): nota recebida em HOMOLOGAÇÃO não entra no catálogo (409 FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION, na prévia
 *   e na confirmação), como a conta a pagar (R-F4-18); simulação e produção entram.
 */

export const RECEIVED_PRODUCT_IMPORT_ACTION = 'fiscal_received.products.import';
export const RECEIVED_PRODUCT_IMPORT_PROVIDER = 'xml_recebido';
const MAX_ITEMS = 990; // nItem da NF-e: 1 a 990 (MOC 7.0, Anexo I, H02).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const BLOCKED_MANIFESTATIONS = new Set(['desconhecimento', 'nao_realizada']);
const GTIN_LENGTHS = new Set([8, 12, 13, 14]);

export type ProductImportScope = { tenantId: string; companyId: string };

export interface ProductImportReceived {
  id: string;
  model: 'nfe' | 'cte' | 'nfse_nacional';
  accessKey: string;
  providerStatus: string;
  manifestationStatus: string;
  /** Ambiente da própria nota (coluna `environment`, gravada pelo emissor que a entregou). */
  environment: string;
}

/** Registro da chave (`fiscal_received_product_imports`): `result` guarda as escolhas e a idempotência. */
export interface ProductImportLedgerRow {
  id: string;
  result: Record<string, unknown>;
}

export interface ReceivedProductImportBackend<Tx = unknown> {
  transaction<T>(scope: ProductImportScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  received: { find(tx: Tx, scope: ProductImportScope, id: string, options?: { lock?: boolean }): Promise<ProductImportReceived | null> };
  /** Lido ANTES da transação: o arquivo vem do armazenamento, um terceiro. */
  xml: { read(scope: ProductImportScope, receivedId: string): Promise<Uint8Array | null> };
  /** Catálogo da F2: leituras no escopo da empresa; `create`/`lock` na transação de quem chama. */
  catalog: Pick<CatalogRepository<Tx>, 'findByCodes' | 'findBySku' | 'create' | 'lock'>;
  imports: {
    find(tx: Tx, scope: ProductImportScope, accessKey: string): Promise<ProductImportLedgerRow | null>;
    /** Chave repetida (corrida) → erro de unicidade (23505). */
    save(tx: Tx, scope: ProductImportScope, row: { id: string; accessKey: string; actorId: string; result: Record<string, unknown> }): Promise<void>;
  };
}

export interface ReceivedProductImportContext extends ProductImportScope {
  actorId: string;
  requestId?: string;
  audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void>;
}

export type ProductImportAction = 'vincular' | 'criar';

export interface ReceivedProductItem {
  itemNumber: number;
  /** cProd: código do produto no fornecedor. */
  supplierCode: string;
  name: string;
  /** qCom como veio no XML (até 4 casas). */
  quantity: string;
  unit: string | null;
  /** vUnCom em centavos (arredondado). */
  unitPriceCents: number;
  ncm: string | null;
  cfop: string | null;
  gtin: string | null;
}

export type ProductSuggestion =
  | { action: 'vincular'; productId: string; productName: string; productSku: string; matchedBy: 'gtin' | 'codigo_fornecedor' }
  | { action: 'criar' };

export interface ProductImportPreview {
  receivedId: string;
  accessKey: string;
  /** Preenchido = já importada (a tela mostra o resultado e esconde o botão). */
  productImportId: string | null;
  items: Array<ReceivedProductItem & { suggestion: ProductSuggestion }>;
  previewHash: string;
}

export interface ConfirmProductImportInput {
  previewHash: string;
  idempotencyKey: string;
  items?: Array<{ itemNumber: number; action: ProductImportAction; productId?: string }>;
}

export interface ProductImportOutcome {
  replayed: boolean;
  productImportId: string;
  receivedId: string;
  accessKey: string;
  created: number;
  linked: number;
  items: Array<{ itemNumber: number; action: ProductImportAction; productId: string; productName: string; productSku: string }>;
}

const ERRORS = {
  FISCAL_RECEIVED_NOT_FOUND: { status: 404, message: 'Nota recebida não encontrada nesta empresa. Confira a lista de notas recebidas.' },
  FISCAL_RECEIVED_PRODUCT_IMPORT_NOT_ALLOWED: {
    status: 409,
    message: 'Os produtos desta nota não podem ser importados: só NF-e autorizada e não recusada (desconhecida ou operação não realizada).',
  },
  FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION: {
    status: 409,
    message: 'Nota de homologação (teste junto à SEFAZ, sem valor fiscal) não entra no catálogo. Importe os produtos pela nota de produção ou cadastre à mão.',
  },
  FISCAL_RECEIVED_XML_UNAVAILABLE: {
    status: 409,
    message: 'O XML completo desta nota ainda não foi guardado (ou não traz itens). Manifeste a ciência e aguarde a próxima captura.',
  },
  FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED: { status: 409, message: 'Os produtos desta nota já foram importados nesta empresa.' },
  FISCAL_IDEMPOTENCY_CONFLICT: { status: 409, message: 'Esta chave de idempotência já foi usada com outro pedido. Gere uma chave nova.' },
  FISCAL_PREVIEW_STALE: { status: 409, message: 'A prévia mudou (o XML ou o catálogo foram alterados). Abra a prévia de novo e confirme.' },
  FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID: { status: 422, message: 'Escolhas da importação inválidas: confira os itens, as ações e os produtos.' },
} as const;

export type ReceivedProductImportErrorCode = keyof typeof ERRORS;
export const RECEIVED_PRODUCT_IMPORT_ERROR_CODES = Object.keys(ERRORS) as ReceivedProductImportErrorCode[];
export const receivedProductImportErrorStatus = (code: ReceivedProductImportErrorCode): number => ERRORS[code].status;

/** GTIN igual (item ou variação) primeiro; depois o código do fornecedor igual ao SKU (sem caixa). Só produto ativo. */
function suggestProduct(item: ReceivedProductItem, known: { byGtin: ReadonlyMap<string, CatalogItem>; bySku: ReadonlyMap<string, CatalogItem> }): ProductSuggestion {
  const match = item.gtin ? known.byGtin.get(item.gtin) : undefined;
  if (match) return { action: 'vincular', productId: match.id, productName: match.name, productSku: match.sku, matchedBy: 'gtin' };
  const product = known.bySku.get(item.supplierCode.trim().toLowerCase());
  if (product?.active) return { action: 'vincular', productId: product.id, productName: product.name, productSku: product.sku, matchedBy: 'codigo_fornecedor' };
  return { action: 'criar' };
}

export class ReceivedProductImportError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: ReceivedProductImportErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'ReceivedProductImportError';
    this.statusCode = ERRORS[code].status;
  }
}

const invalid = (message: string, details?: Record<string, unknown>) => new ReceivedProductImportError('FISCAL_RECEIVED_PRODUCT_IMPORT_INVALID', details, message);

/* ------------------------------------------------------------------------------------------------
 * Leitura dos itens do XML (det/prod)
 * ---------------------------------------------------------------------------------------------- */

/**
 * `vUnCom` do XML (até 10 casas, já conferido pelo padrão) → centavos sem passar por número de ponto flutuante: inteiro em
 * 10^-10 (BigInt) e arredondamento ABNT NBR 5891 (meio para o par) para 2 casas, como o resto do dinheiro fiscal.
 */
function xmlUnitPriceCents(text: string): number {
  const [integer = '0', fraction = ''] = text.split('.');
  const scaled = BigInt(integer) * 10_000_000_000n + BigInt(fraction.padEnd(10, '0'));
  return Number(divideRoundHalfEven(scaled, 100_000_000n));
}

/**
 * Itens da NF-e (grupo `det`, atributo `nItem`, e `prod`: cProd, cEAN, xProd, NCM, CFOP, uCom, qCom, vUnCom — MOC 7.0, Anexo I).
 * O XML é dado do emitente: item sem código, sem nome ou com quantidade/valor fora do formato → `valid: false` (nada é sugerido).
 * FIX-O9 (item 1): lido pelo parser seguro do projeto (`parseFiscalXmlTree`: até 1 MiB antes de interpretar, sem DOCTYPE nem
 * entidade, comentário ignorado, CDATA como texto) e só na estrutura da NF-e (`nfeProc`/`NFe` → `infNFe` → `det` → `prod`).
 */
export function readReceivedProducts(body: Uint8Array): { items: ReceivedProductItem[]; valid: boolean } {
  const tree = safeTree(body);
  const infNFe = tree && NFE_ROOTS.has(tree.root.name) ? tree.descendant(tree.root, 'infNFe') : undefined;
  if (!tree || !infNFe) return { items: [], valid: false };
  const items: ReceivedProductItem[] = [];
  for (const det of tree.children(infNFe, 'det')) {
    const product = tree.child(det, 'prod');
    const itemNumber = /^\d{1,3}$/u.test(det.attributes.nItem ?? '') ? Number(det.attributes.nItem) : Number.NaN;
    if (product === undefined || !Number.isInteger(itemNumber) || itemNumber < 1 || itemNumber > MAX_ITEMS) return { items: [], valid: false };
    const text = (name: string) => tree.childText(product, name);
    const supplierCode = text('cProd');
    const name = text('xProd');
    const quantity = text('qCom');
    const unitPrice = text('vUnCom');
    if (!supplierCode || supplierCode.length > 60 || !name || !quantity || !/^\d{1,11}(\.\d{1,4})?$/u.test(quantity)
      || !unitPrice || !/^\d{1,11}(\.\d{1,10})?$/u.test(unitPrice)) {
      return { items: [], valid: false };
    }
    const ncm = text('NCM');
    const cfop = text('CFOP');
    const ean = (text('cEAN') ?? '').replace(/\D/gu, '');
    items.push({
      itemNumber, supplierCode, name: name.slice(0, 300), quantity, unit: text('uCom')?.slice(0, 12) ?? null,
      unitPriceCents: xmlUnitPriceCents(unitPrice),
      ncm: ncm && /^\d{8}$/u.test(ncm) ? ncm : null, cfop: cfop && /^\d{4}$/u.test(cfop) ? cfop : null,
      gtin: GTIN_LENGTHS.has(ean.length) ? ean : null,
    });
  }
  if (items.length > MAX_ITEMS || new Set(items.map((item) => item.itemNumber)).size !== items.length) return { items: [], valid: false };
  return { items: items.sort((left, right) => left.itemNumber - right.itemNumber), valid: true };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

const sha256 = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type Decision = { itemNumber: number; action: ProductImportAction; productId?: string };

function checkedInput(input: ConfirmProductImportInput): { previewHash: string; idempotencyKey: string; items: Decision[] } {
  if (!input || typeof input !== 'object') throw invalid('Envie o previewHash da prévia e a chave de idempotência.');
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length < 16 || input.idempotencyKey.length > 128) {
    throw invalid('Chave de idempotência: de 16 a 128 caracteres.');
  }
  if (typeof input.previewHash !== 'string' || !SHA256.test(input.previewHash)) throw invalid('previewHash: use o valor devolvido pela prévia.');
  const items: Decision[] = [];
  for (const row of input.items ?? []) {
    if (!row || !Number.isInteger(row.itemNumber) || row.itemNumber < 1 || row.itemNumber > MAX_ITEMS) throw invalid('Item: número de 1 a 990.');
    if (row.action === 'vincular') {
      if (typeof row.productId !== 'string' || !UUID.test(row.productId)) throw invalid(`Item ${row.itemNumber}: para vincular, escolha o produto.`);
      items.push({ itemNumber: row.itemNumber, action: 'vincular', productId: row.productId.toLowerCase() });
    } else if (row.action === 'criar') {
      if (row.productId !== undefined) throw invalid(`Item ${row.itemNumber}: "criar" não leva produto.`);
      items.push({ itemNumber: row.itemNumber, action: 'criar' });
    } else {
      throw invalid(`Item ${row.itemNumber}: a ação é "vincular" ou "criar".`);
    }
  }
  if (new Set(items.map((row) => row.itemNumber)).size !== items.length) throw invalid('Cada item aparece uma vez só nas escolhas.');
  return { previewHash: input.previewHash, idempotencyKey: input.idempotencyKey, items: items.sort((left, right) => left.itemNumber - right.itemNumber) };
}

function asImported(item: ReceivedProductItem): FiscalImportedProduct {
  return {
    itemNumber: item.itemNumber, sku: item.supplierCode, name: item.name, quantity: Number(item.quantity), unitPrice: item.unitPriceCents / 100,
    ...(item.ncm ? { ncm: item.ncm } : {}), ...(item.cfop ? { cfop: item.cfop } : {}), ...(item.unit ? { unit: item.unit } : {}),
    ...(item.gtin ? { barcode: item.gtin } : {}),
  };
}

function snapshot(item: CatalogItem): Record<string, unknown> {
  return {
    type: item.type, format: item.format, name: item.name, sku: item.sku, unit: item.unit, salePriceCents: item.salePriceCents,
    costPriceCents: item.costPriceCents ?? null, gtin: item.gtin ?? null, ncm: item.fiscal.ncm ?? null, active: item.active, origin: 'nfe_recebida',
  };
}

export class ReceivedProductImportService<Tx = unknown> {
  constructor(private readonly deps: { backend: ReceivedProductImportBackend<Tx> }) {}

  async previewProductImport(ctx: ReceivedProductImportContext, receivedId: string): Promise<ProductImportPreview> {
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const xml = await readBefore(() => this.deps.backend.xml.read(scope, receivedId));
    return this.deps.backend.transaction(scope, async (tx) => {
      const received = await this.received(tx, scope, receivedId, false);
      const ledger = await this.deps.backend.imports.find(tx, scope, received.accessKey);
      return this.preview(scope, received, ledger?.id ?? null, xml());
    });
  }

  async confirmProductImport(ctx: ReceivedProductImportContext, receivedId: string, raw: ConfirmProductImportInput): Promise<ProductImportOutcome> {
    const input = checkedInput(raw);
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const { backend } = this.deps;
    const xml = await readBefore(() => backend.xml.read(scope, receivedId));
    return backend.transaction(scope, async (tx) => {
      const received = await this.received(tx, scope, receivedId, true);
      const requestSha256 = sha256({ receivedId: received.id, previewHash: input.previewHash, items: input.items });
      const existing = await backend.imports.find(tx, scope, received.accessKey);
      if (existing) return replayOf(existing, received, input.idempotencyKey, requestSha256);

      const preview = await this.preview(scope, received, null, xml());
      if (preview.previewHash !== input.previewHash) throw new ReceivedProductImportError('FISCAL_PREVIEW_STALE', { previewHash: preview.previewHash });
      const known = new Set(preview.items.map((item) => item.itemNumber));
      const unknown = input.items.find((row) => !known.has(row.itemNumber));
      if (unknown) throw invalid(`O item ${unknown.itemNumber} não existe nesta nota.`, { itemNumber: unknown.itemNumber });
      const chosen = new Map(input.items.map((row) => [row.itemNumber, row]));

      const events: AuditEvent[] = [];
      const createdBySku = new Map<string, CatalogItem>();
      const items: ProductImportOutcome['items'] = [];
      let created = 0;
      for (const item of preview.items) {
        const decision: Decision = chosen.get(item.itemNumber)
          ?? (item.suggestion.action === 'vincular' ? { itemNumber: item.itemNumber, action: 'vincular', productId: item.suggestion.productId } : { itemNumber: item.itemNumber, action: 'criar' });
        let product: CatalogItem;
        if (decision.action === 'vincular') {
          product = await this.lockProduct(tx, scope, decision.productId!, item.itemNumber);
        } else {
          const skuKey = item.supplierCode.toLocaleLowerCase('pt-BR');
          const already = createdBySku.get(skuKey);
          if (already) {
            product = already; // dois itens com o mesmo código do fornecedor: um produto só.
          } else {
            if (await backend.catalog.findBySku(scope, item.supplierCode)) {
              throw invalid(`Item ${item.itemNumber}: já existe produto com o código ${item.supplierCode}. Escolha "vincular".`, { itemNumber: item.itemNumber });
            }
            product = await this.createProduct(tx, scope, item, ctx.actorId);
            createdBySku.set(skuKey, product);
            created += 1;
            events.push({ action: 'catalog.item.create', resource: 'catalog_items', recordId: product.id, scope,
              summary: `Item cadastrado pela nota fiscal recebida: ${product.name} (código ${product.sku}).`, after: snapshot(product) });
          }
        }
        items.push({ itemNumber: item.itemNumber, action: decision.action, productId: product.id, productName: product.name, productSku: product.sku });
      }

      const productImportId = randomUUID();
      const linked = items.filter((row) => row.action === 'vincular').length;
      const outcome: ProductImportOutcome = { replayed: false, productImportId, receivedId: received.id, accessKey: received.accessKey, created, linked, items };
      events.push({
        action: RECEIVED_PRODUCT_IMPORT_ACTION, resource: 'fiscal_received', recordId: received.id, scope,
        summary: `Produtos da nota recebida importados (${created} criado(s), ${linked} vinculado(s))`,
        after: { productImportId, created, linked, items: items.map((row) => ({ itemNumber: row.itemNumber, action: row.action, productId: row.productId })) },
      });
      for (const event of events) await ctx.audit(event, backend.auditTransaction(tx));
      // Mesmo formato do registro antigo (created/updated/products) + escolhas e idempotência da v2.
      await backend.imports.save(tx, scope, {
        id: productImportId, accessKey: received.accessKey, actorId: ctx.actorId,
        result: {
          created, updated: 0, linked, products: items.map((row) => ({ id: row.productId, sku: row.productSku, name: row.productName })),
          items, receivedId: received.id, idempotencyKey: input.idempotencyKey, requestSha256, previewHash: input.previewHash, source: RECEIVED_PRODUCT_IMPORT_PROVIDER,
        },
      });
      return outcome;
    });
  }

  private async received(tx: Tx, scope: ProductImportScope, id: string, lock: boolean): Promise<ProductImportReceived> {
    const row = UUID.test(id ?? '') ? await this.deps.backend.received.find(tx, scope, id.toLowerCase(), { lock }) : null;
    if (!row) throw new ReceivedProductImportError('FISCAL_RECEIVED_NOT_FOUND');
    if (row.model !== 'nfe' || row.providerStatus !== 'autorizada' || BLOCKED_MANIFESTATIONS.has(row.manifestationStatus)) {
      throw new ReceivedProductImportError('FISCAL_RECEIVED_PRODUCT_IMPORT_NOT_ALLOWED', { model: row.model, providerStatus: row.providerStatus, manifestationStatus: row.manifestationStatus });
    }
    // FIX-O10 (7): mesma linha do R-F4-18 (`generatesFinancialEffect`): homologação é dado de teste e não entra no catálogo
    // real; simulação (fora de produção) e produção entram. Vale na prévia e na confirmação (as duas passam por aqui).
    if (!generatesFinancialEffect(row.environment)) {
      throw new ReceivedProductImportError('FISCAL_RECEIVED_PRODUCT_IMPORT_HOMOLOGATION', { environment: row.environment });
    }
    return row;
  }

  private async preview(scope: ProductImportScope, received: ProductImportReceived, productImportId: string | null, xml: Uint8Array | null): Promise<ProductImportPreview> {
    const parsed = xml ? readReceivedProducts(xml) : { items: [], valid: false };
    if (!parsed.valid || parsed.items.length === 0) throw new ReceivedProductImportError('FISCAL_RECEIVED_XML_UNAVAILABLE');
    const known = await this.deps.backend.catalog.findByCodes(scope, { gtins: parsed.items.flatMap((item) => (item.gtin ? [item.gtin] : [])), skus: parsed.items.map((item) => item.supplierCode) });
    const items: ProductImportPreview['items'] = parsed.items.map((item) => ({ ...item, suggestion: suggestProduct(item, known) }));
    return { receivedId: received.id, accessKey: received.accessKey, productImportId, items, previewHash: sha256({ receivedId: received.id, accessKey: received.accessKey, items }) };
  }

  /** Erro de regra do catálogo (SKU tomado numa corrida, campo recusado) vira 422 com o item; o resto sobe. */
  private async createProduct(tx: Tx, scope: ProductImportScope, item: ReceivedProductItem, actorId: string): Promise<CatalogItem> {
    try {
      return await this.deps.backend.catalog.create(tx, scope, catalogInputForImportedProduct(asImported(item)), actorId);
    } catch (error) {
      const failure = error as { name?: unknown; code?: unknown } | null;
      if (failure?.name === 'CatalogError' && (failure.code === 'SKU_DUPLICATE' || failure.code === 'CATALOG_ITEM_INVALID')) {
        throw invalid(`Item ${item.itemNumber}: o catálogo recusou o produto (${String(failure.code)}). Escolha "vincular" ou corrija o cadastro.`,
          { itemNumber: item.itemNumber, catalogCode: failure.code });
      }
      throw error;
    }
  }

  private async lockProduct(tx: Tx, scope: ProductImportScope, productId: string, itemNumber: number): Promise<CatalogItem> {
    try {
      const product = await this.deps.backend.catalog.lock(tx, scope, productId);
      if (!product.active) throw invalid(`Item ${itemNumber}: o produto escolhido está inativo. Ative-o ou escolha outro.`, { itemNumber });
      return product;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'CATALOG_ITEM_NOT_FOUND') {
        throw invalid(`Item ${itemNumber}: o produto escolhido não existe nesta empresa.`, { itemNumber });
      }
      throw error;
    }
  }
}

function replayOf(existing: ProductImportLedgerRow, received: ProductImportReceived, idempotencyKey: string, requestSha256: string): ProductImportOutcome {
  const result = existing.result;
  if (result.idempotencyKey !== idempotencyKey) {
    throw new ReceivedProductImportError('FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED', { productImportId: existing.id });
  }
  if (result.requestSha256 !== requestSha256) throw new ReceivedProductImportError('FISCAL_IDEMPOTENCY_CONFLICT', { productImportId: existing.id });
  return {
    replayed: true, productImportId: existing.id, receivedId: received.id, accessKey: received.accessKey,
    created: Number(result.created ?? 0), linked: Number(result.linked ?? 0), items: structuredClone(result.items as ProductImportOutcome['items']),
  };
}
