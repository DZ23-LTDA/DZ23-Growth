import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';

import { InventoryMathError, parseQuantityMachine } from '../../../shared/src/quantity.js';
import { postgresCatalogBackend } from '../catalog/catalog.service.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../inventory/ledger/index.js';
import { PostgresXmlEntryRepository, XmlEntryConflict } from '../purchases/xml-entry/xml-entry.repository.js';
import { CatalogFiscalProductImportRepository, databaseErrorCode } from './catalog-fiscal-product-import.repository.js';
import { FiscalFocusError } from './fiscal-focus.errors.js';
import { fiscalReceivedProductImports } from './fiscal-focus.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CatalogScope } from '../catalog/catalog.types.js';
import type { LedgerSqlClient, NewLotInput, StockLedgerPort, StockMovementRequest } from '../inventory/ledger/index.js';
import type {
  FiscalImportAuditWriter,
  FiscalImportLedger,
  FiscalImportLedgerRecord,
  FiscalStockEntries,
  FiscalStockEntry,
} from './catalog-fiscal-product-import.repository.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';
import type { FiscalImportedStockInfo } from './fiscal-product-import.service.js';
import type { FiscalImportedProduct, FiscalProductImportResult } from './fiscal-product-import.types.js';

/**
 * F2-I2: importação da NF-e recebida no Postgres — catálogo novo (`catalog_items`, RLS da empresa), registro da chave em
 * `fiscal_received_product_imports` e a entrada de estoque, tudo numa transação com a trilha. Não lê nem grava o recurso
 * antigo de produtos (registros genéricos da empresa).
 *
 * F5-C3 (R-F5-01, ADR-0007 P-06): a entrada de estoque passa pelo RAZÃO (`StockLedgerPort.post`), na MESMA transação da
 * importação — não há mais `INSERT`/`UPDATE` em movimento ou saldo por aqui (antes: movimento `entry` sem depósito e o
 * saldo da unidade, sem a empresa). Ordem na transação:
 *   1. catálogo (o código da F2: trava/cria cada item, trilha `catalog.item.*`) — a entrada de cada item é só ANOTADA;
 *   2. T1 o registro da importação (`fiscal_received_product_imports`, chave única por empresa: a repetição com a mesma
 *      chave cai na corrida → devolve o gravado) e a ENTRADA DA NOTA em `purchase_xml_entries` (`importacao_produtos`,
 *      chave de acesso única por empresa — se a nota já entrou pela entrada por XML da C3, recusa:
 *      409 FISCAL_IMPORT_STOCK_ALREADY_ENTERED);
 *   3. T2–T5 UM `post` com uma entrada (`entry`) por produto: depósito padrão de venda da unidade da importação (sem unidade,
 *      o da empresa), valor = custo de aquisição da linha pelo MESMO rateio da entrada por XML (FIX-F5-O4, M3: vProd − vDesc +
 *      frete + seguro + outras + IPI + ST, com a parte do cabeçalho) — sem valor legível, 0 e custo desconhecido —,
 *      origem `nota_importada` (id = o registro da importação, linha = nItem), `effectKey = fiscal-import:<chave>:<nItem>`,
 *      lote do `rastro` quando o produto controla lote.
 * A L1 (onda 9) corta a gravação de estoque deste caminho.
 */
type ImportCall = {
  businessUnitId: string | undefined;
  /** FIX-F5-O4 (M3): cada entrada anotada leva o PRÓPRIO produto da nota (com o `stock`); nada casa pela posição. */
  entries: FiscalStockEntry[];
};

export class DrizzleFiscalProductImportRepository extends CatalogFiscalProductImportRepository<DatabaseTransaction> {
  private readonly calls: AsyncLocalStorage<ImportCall>;
  private readonly db: DatabaseService;
  private readonly entries = new PostgresXmlEntryRepository();

  constructor(database: DatabaseService, audit: FiscalImportAuditWriter<DatabaseTransaction>, options: { ledger?: StockLedgerPort<LedgerSqlClient> & LedgerLocationResolver } = {}) {
    const calls = new AsyncLocalStorage<ImportCall>();
    const ledger = options.ledger ?? new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
    super({
      backend: postgresCatalogBackend(database),
      ledger: new PostgresFiscalImportLedger(database, { calls, ledger }),
      stock: bufferedFiscalStockEntries(calls),
      audit,
    });
    this.calls = calls;
    this.db = database;
  }

  override async import(context: FiscalActorContext, accessKey: string, products: FiscalImportedProduct[], businessUnitId?: string): Promise<FiscalProductImportResult> {
    const scope: CatalogScope = { tenantId: context.tenantId, companyId: context.companyId };
    // Leitura antes da transação (recusa cedo; o índice único dentro da transação é a garantia).
    const entered = await this.db.withTenantScope(scope, (tx) => this.entries.findByAccessKey(tx, scope, accessKey));
    if (entered && entered.kind !== 'importacao_produtos') throw stockAlreadyEntered();
    try {
      return await this.calls.run({ businessUnitId, entries: [] }, () => super.import(context, accessKey, products, businessUnitId));
    } catch (error) {
      // O catálogo da F2 trava os itens na ordem da nota (FOR UPDATE) e a linha do recebimento toma FOR KEY SHARE pela FK:
      // impasse com outra importação ou com uma entrada de compra ao mesmo tempo vira 409 (refazer), nunca 500 (ADR-0007 §2.9 (i)).
      const code = databaseErrorCode(error);
      if (code === '40P01' || code === '40001') {
        throw new FiscalFocusError('FISCAL_IMPORT_CONCURRENT_UPDATE', 'O estoque ou o catálogo mudou ao mesmo tempo por outra operação. Nada foi gravado; importe a nota de novo.', 409);
      }
      throw error;
    }
  }
}

/** O que o adaptador usa do razão para achar o depósito padrão (o `StockLedgerService` da B2 atende). */
type LedgerLocationResolver = {
  resolveDefaultSalesLocation(tx: LedgerSqlClient, scope: CatalogScope, actorId: string, businessUnitId: string | null): Promise<{ id: string }>;
};

export class PostgresFiscalImportLedger implements FiscalImportLedger<DatabaseTransaction> {
  private readonly entries = new PostgresXmlEntryRepository();

  constructor(private readonly database: DatabaseService, private readonly stock?: { calls: AsyncLocalStorage<ImportCall>; ledger: StockLedgerPort<LedgerSqlClient> & LedgerLocationResolver }) {}

  /**
   * F5-C3 (defeito latente achado pela integração): o registro da importação com unidade só é visível com a unidade na
   * sessão (política `fiscal_received_product_imports_scope` filtra por `dz23.business_unit_ids`); sem ela, a repetição da
   * importação com unidade não se achava (409 no lugar de devolver o gravado). A unidade é a da importação, já autorizada
   * pela rota (`requirePermission` com a unidade).
   */
  async find(scope: CatalogScope, accessKey: string): Promise<FiscalImportLedgerRecord | undefined> {
    const unit = this.stock?.calls.getStore()?.businessUnitId;
    const rows = await this.database.withTenantScope({ ...scope, ...(unit ? { businessUnitIds: [unit] } : {}) }, async (tx) => tx.select().from(fiscalReceivedProductImports).where(and(
      eq(fiscalReceivedProductImports.tenantId, scope.tenantId),
      eq(fiscalReceivedProductImports.companyId, scope.companyId),
      eq(fiscalReceivedProductImports.accessKey, accessKey),
    )).limit(1));
    const row = rows[0];
    if (!row) return undefined;
    return { ...row.result, ...(row.businessUnitId ? { businessUnitId: row.businessUnitId } : {}) };
  }

  async save(tx: DatabaseTransaction, scope: CatalogScope, accessKey: string, actorId: string, record: FiscalImportLedgerRecord): Promise<void> {
    const importId = randomUUID();
    if (record.businessUnitId) {
      // A unidade da importação (autorizada pela rota) entra no escopo desta transação: sem ela, a política da tabela da
      // importação recusava o registro com unidade (defeito latente da F2-I2 no Postgres, achado pela integração da C3).
      await tx.execute(sql`SELECT pg_catalog.set_config('dz23.business_unit_ids',
        pg_catalog.concat_ws(',', NULLIF(pg_catalog.current_setting('dz23.business_unit_ids', true), ''), ${record.businessUnitId}::text), true)`);
    }
    // T1: o registro da importação (chave repetida → 23505 → a importação devolve o gravado).
    await tx.insert(fiscalReceivedProductImports).values({
      id: importId,
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      accessKey,
      ...(record.businessUnitId ? { businessUnitId: record.businessUnitId } : {}),
      providerId: 'focus_nfe',
      result: record,
      createdBy: actorId,
      createdAt: new Date(),
    });
    if (!this.stock) return;
    const call = this.stock.calls.getStore();
    if (!call) throw new Error('FISCAL_IMPORT_CALL_STATE_MISSING');
    // T1: a entrada da nota (uma por chave de acesso e empresa, entre a importação e a entrada por XML).
    try {
      await this.entries.insert(tx, scope, {
        id: randomUUID(), kind: 'importacao_produtos', accessKey, receivedFiscalDocumentId: null, receiptId: null, fiscalProductImportId: importId,
        supplierPartyId: null, purchaseOrderId: null, idempotencyKey: null, requestFingerprint: null, previewHash: null, createdBy: actorId,
      });
    } catch (error) {
      if (error instanceof XmlEntryConflict && error.constraint === 'access_key') throw stockAlreadyEntered();
      throw error;
    }
    if (call.entries.length === 0) return;
    // T2–T5: uma chamada ao razão (depósito padrão de venda da unidade; o razão trava na ordem fixa e confere tudo).
    const location = await this.stock.ledger.resolveDefaultSalesLocation(tx, scope, actorId, record.businessUnitId ?? null);
    const tracksLots = await lotTracking(tx, scope, call.entries.map((entry) => entry.productId));
    const requests: StockMovementRequest[] = call.entries.map((entry, index) => {
      const stock = stockInfoOf(entry.product, entry.quantity, index + 1);
      if (stock.qtyMilli === null) {
        throw new FiscalFocusError('FISCAL_RECEIVED_INVOICE_QUANTITY_INVALID',
          `A quantidade do item ${stock.itemNumber} da nota tem mais de 3 casas decimais ou está fora do formato e não entra no estoque. Dê entrada por XML em Compras, com a conversão de unidade.`, 422);
      }
      const withLot = tracksLots.get(entry.productId) === true;
      if (withLot && (stock.lotConflict || !stock.lot)) {
        throw new FiscalFocusError('FISCAL_RECEIVED_INVOICE_LOT_REQUIRED',
          `O produto do item ${stock.itemNumber} controla lote e a nota não traz um lote único para ele. Dê entrada por XML em Compras, informando o lote.`, 422);
      }
      const newLot: NewLotInput | null = withLot && stock.lot ? { ...stock.lot } : null;
      return {
        kind: 'entry', productId: entry.productId, locationId: location.id, lotId: null, ...(newLot ? { newLot } : {}), qtyMilli: stock.qtyMilli,
        // FIX-F5-O4 (M3): o custo rateado como na entrada por XML (C3), nunca o vProd bruto; desconhecido → 0 (custo desconhecido).
        valueCents: stock.costCents ?? 0, origin: { kind: 'nota_importada', id: importId, lineId: String(stock.itemNumber) },
        effectKey: `fiscal-import:${accessKey}:${stock.itemNumber}`, reason: 'Entrada por importação de nota fiscal',
      };
    });
    await this.stock.ledger.post(tx, scope, actorId, requests);
  }

  /**
   * Corrida da mesma chave: o registro da importação (`uq_fiscal_received_import_scope_key`) ou, na repetição exata, a
   * chave de efeito do razão — a importação relê o registro gravado e devolve (ou recusa outra unidade). A nota já entrada
   * pela entrada por XML não chega aqui (vira 409 FISCAL_IMPORT_STOCK_ALREADY_ENTERED no `save`).
   */
  isDuplicate(error: unknown): boolean {
    return databaseErrorCode(error) === '23505';
  }
}

/** A entrada de cada item é só anotada na transação; o razão grava tudo de uma vez no `save` (depois do registro, T1). */
export function bufferedFiscalStockEntries(calls: AsyncLocalStorage<ImportCall>): FiscalStockEntries<DatabaseTransaction> {
  return {
    async record(_tx, _context, entry) {
      const call = calls.getStore();
      if (!call) throw new Error('FISCAL_IMPORT_CALL_STATE_MISSING');
      // FIX-F5-O4b (B3): o tipo exige o produto; um chamador que o omita (JavaScript, tipo afrouxado) é recusado aqui, antes de
      // anotar — erro interno (falha fechada), a importação inteira é desfeita.
      if (!entry || typeof entry.product !== 'object' || entry.product === null) throw new Error('FISCAL_IMPORT_STOCK_PRODUCT_REQUIRED');
      call.entries.push({ ...entry });
    },
  };
}

function stockAlreadyEntered(): FiscalFocusError {
  return new FiscalFocusError('FISCAL_IMPORT_STOCK_ALREADY_ENTERED',
    'Esta nota já deu entrada no estoque pela entrada por XML em Compras (uma entrada por nota). Os produtos não entram de novo por esta importação.', 409);
}

/**
 * O que o razão precisa do produto da nota: do `stock` lido pelo serviço; produto sem `stock` (chamada direta do repositório,
 * sem passar pelo leitor da nota), da quantidade, com custo desconhecido.
 */
function stockInfoOf(product: FiscalImportedProduct, quantity: number, fallbackItem: number): FiscalImportedStockInfo {
  const info = (product as FiscalImportedProduct & { stock?: FiscalImportedStockInfo }).stock;
  if (info && typeof info === 'object' && Number.isInteger(info.itemNumber)) return info;
  let qtyMilli: number | null = null;
  try {
    qtyMilli = Number.isFinite(quantity) ? parseQuantityMachine(String(quantity)) : null;
  } catch (error) {
    if (!(error instanceof InventoryMathError)) throw error;
  }
  return { qtyMilli: qtyMilli !== null && qtyMilli > 0 ? qtyMilli : null, lineTotalCents: null, costCents: null, itemNumber: Number.isInteger(product.itemNumber) ? product.itemNumber : fallbackItem, lot: null, lotConflict: false };
}

async function lotTracking(tx: DatabaseTransaction, scope: CatalogScope, productIds: readonly string[]): Promise<Map<string, boolean>> {
  const ids = [...new Set(productIds)];
  const result = await tx.execute(sql`SELECT c.id::text AS id, c.tracks_lots FROM public.catalog_items AS c
    WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
      AND c.id::text = ANY(ARRAY[${sql.join(ids.length > 0 ? ids.map((id) => sql`${id}`) : [sql`NULL`], sql`, `)}]::text[])
    ORDER BY c.id`);
  return new Map((result.rows as Array<{ id: string; tracks_lots: boolean }>).map((row) => [row.id, row.tracks_lots === true]));
}
