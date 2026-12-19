import { scopeKeyOf, type PosDb } from "./idb";
import { OfflineBlockedError } from "./offline-queue";

/**
 * F5-D6 (ADR-0008 §2.7): catálogo vendável em cache, por empresa: id, nome, GTIN/SKU, preço em centavos, unidade e se controla
 * lote. Vence em 12 h: catálogo vencido (ou ausente) bloqueia venda offline nova ("Catálogo desatualizado: conecte para
 * atualizar"). Apagado no "sair". O preço daqui é o que o caixa mostra; o servidor confere (preço diferente → vale o cobrado e a
 * divergência fica gravada).
 */
export const CATALOG_TTL_MS = 12 * 3_600_000;

export interface CachedProduct {
  id: string;
  name: string;
  sku: string | null;
  gtin: string | null;
  priceCents: number;
  unit: string | null;
  tracksLots: boolean;
}

interface CatalogRecord {
  scopeKey: string;
  savedAt: string;
  products: CachedProduct[];
}

export async function saveCatalog(db: PosDb, scope: { tenantId: string; companyId: string }, products: readonly CachedProduct[], now: Date = new Date()): Promise<void> {
  const record: CatalogRecord = { scopeKey: scopeKeyOf(scope), savedAt: now.toISOString(), products: [...products] };
  await db.put("catalogo", record);
}

export async function loadCatalog(db: PosDb, scope: { tenantId: string; companyId: string }, now: Date = new Date()): Promise<{
  products: CachedProduct[]; savedAt: string; expired: boolean;
} | null> {
  const record = await db.get<CatalogRecord>("catalogo", scopeKeyOf(scope));
  if (!record) return null;
  return { products: record.products, savedAt: record.savedAt, expired: now.getTime() - Date.parse(record.savedAt) > CATALOG_TTL_MS };
}

export async function assertCatalogFresh(db: PosDb, scope: { tenantId: string; companyId: string }, now: Date = new Date()): Promise<CachedProduct[]> {
  const catalog = await loadCatalog(db, scope, now);
  if (!catalog || catalog.expired) throw new OfflineBlockedError("POS_OFFLINE_CATALOG_EXPIRED", "Catálogo desatualizado: conecte para atualizar.");
  return catalog.products;
}
