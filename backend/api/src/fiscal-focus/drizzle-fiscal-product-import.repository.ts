import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';

import { postgresCatalogBackend } from '../catalog/catalog.service.js';
import { CatalogFiscalProductImportRepository, databaseErrorCode } from './catalog-fiscal-product-import.repository.js';
import { FiscalFocusError } from './fiscal-focus.errors.js';
import { fiscalReceivedProductImports } from './fiscal-focus.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CatalogScope } from '../catalog/catalog.types.js';
import type { FiscalImportAuditWriter, FiscalImportLedger, FiscalImportLedgerRecord } from './catalog-fiscal-product-import.repository.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';
import type { FiscalImportedProduct, FiscalProductImportResult } from './fiscal-product-import.types.js';

/**
 * F2-I2: importação da NF-e recebida no Postgres — catálogo novo (`catalog_items`, RLS da empresa) e o registro da chave em
 * `fiscal_received_product_imports`, numa transação com a trilha. Não lê nem grava o recurso antigo de produtos.
 *
 * F5-L1 (R-F5-01, ADR-0007 P-06): esta importação NÃO grava mais estoque. Ela só cria ou vincula os produtos da nota no
 * catálogo; nenhum movimento, saldo, lote ou custo de estoque sai daqui (antes, a C3 levava a entrada ao razão; agora a
 * entrada por XML em Compras → Notas para dar entrada é a ÚNICA porta de estoque vinda de nota). A nota importada aqui
 * também não ocupa a "uma entrada por nota" (`purchase_xml_entries`): a entrada por XML dela continua livre.
 */
/**
 * Junção F5 O9 (defeito achado pela RW9): marcador do registro da importação feita DEPOIS do corte (só catálogo). O semeio da
 * migração 20261213000700 (entrada por XML) conta as importações `provider_id = 'focus_nfe'` — as do caminho antigo, que gravavam
 * estoque — como entrada da nota; com este marcador, desfazer e refazer a 000700 depois do corte não deixa uma importação que só
 * mexeu no catálogo ocupar a chave da nota e bloquear a entrada por XML. Nenhuma migração antiga fica acoplada ao corte.
 */
const FISCAL_PRODUCT_IMPORT_CATALOG_ONLY_PROVIDER = 'focus_nfe_catalogo';

type ImportCall = { businessUnitId: string | undefined };

export class DrizzleFiscalProductImportRepository extends CatalogFiscalProductImportRepository<DatabaseTransaction> {
  private readonly calls: AsyncLocalStorage<ImportCall>;

  constructor(database: DatabaseService, audit: FiscalImportAuditWriter<DatabaseTransaction>) {
    const calls = new AsyncLocalStorage<ImportCall>();
    super({ backend: postgresCatalogBackend(database), ledger: new PostgresFiscalImportLedger(database, calls), audit });
    this.calls = calls;
  }

  override async import(context: FiscalActorContext, accessKey: string, products: FiscalImportedProduct[], businessUnitId?: string): Promise<FiscalProductImportResult> {
    try {
      return await this.calls.run({ businessUnitId }, () => super.import(context, accessKey, products, businessUnitId));
    } catch (error) {
      // O catálogo da F2 trava os itens na ordem da nota (FOR UPDATE): impasse com outra importação vira 409 (refazer), nunca 500.
      const code = databaseErrorCode(error);
      if (code === '40P01' || code === '40001') {
        throw new FiscalFocusError('FISCAL_IMPORT_CONCURRENT_UPDATE', 'O catálogo mudou ao mesmo tempo por outra operação. Nada foi gravado; importe a nota de novo.', 409);
      }
      throw error;
    }
  }
}

export class PostgresFiscalImportLedger implements FiscalImportLedger<DatabaseTransaction> {
  constructor(private readonly database: DatabaseService, private readonly calls?: AsyncLocalStorage<ImportCall>) {}

  /**
   * F5-C3: o registro da importação com unidade só é visível com a unidade na sessão (política
   * `fiscal_received_product_imports_scope` filtra por `dz23.business_unit_ids`); a unidade é a da importação, já autorizada
   * pela rota (`requirePermission` com a unidade).
   */
  async find(scope: CatalogScope, accessKey: string): Promise<FiscalImportLedgerRecord | undefined> {
    const unit = this.calls?.getStore()?.businessUnitId;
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
    if (record.businessUnitId) {
      // A unidade da importação (autorizada pela rota) entra no escopo desta transação: sem ela, a política da tabela da
      // importação recusava o registro com unidade.
      await tx.execute(sql`SELECT pg_catalog.set_config('dz23.business_unit_ids',
        pg_catalog.concat_ws(',', NULLIF(pg_catalog.current_setting('dz23.business_unit_ids', true), ''), ${record.businessUnitId}::text), true)`);
    }
    // O registro da importação (chave repetida → 23505 → a importação devolve o gravado).
    await tx.insert(fiscalReceivedProductImports).values({
      id: randomUUID(),
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      accessKey,
      ...(record.businessUnitId ? { businessUnitId: record.businessUnitId } : {}),
      providerId: FISCAL_PRODUCT_IMPORT_CATALOG_ONLY_PROVIDER,
      result: record,
      createdBy: actorId,
      createdAt: new Date(),
    });
  }

  /** Corrida da mesma chave (`uq_fiscal_received_import_scope_key`): a importação relê o registro gravado e devolve. */
  isDuplicate(error: unknown): boolean {
    return databaseErrorCode(error) === '23505';
  }
}
