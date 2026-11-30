import { FiscalFocusError } from './fiscal-focus.errors.js';
import { randomUUID } from 'node:crypto';

import type {
  FiscalImportedProduct,
  FiscalProductImportRepository,
  FiscalProductImportResult,
} from './fiscal-product-import.types.js';
import type { FiscalActorContext } from './fiscal-focus.types.js';

export class InMemoryFiscalProductImportRepository implements FiscalProductImportRepository {
  readonly catalog = new Map<string, Map<string, { id: string; sku: string; name: string; stock: number; price: number }>>();
  private readonly imports = new Map<string, FiscalProductImportResult>();

  async import(
    context: FiscalActorContext,
    accessKey: string,
    products: FiscalImportedProduct[],
    businessUnitId?: string,
  ): Promise<FiscalProductImportResult> {
    const scope = scopeKey(context);
    const importKey = `${scope}:${accessKey}`;
    const replay = this.imports.get(importKey);
    if (replay) {
      if ((replay.businessUnitId ?? undefined) !== (businessUnitId ?? undefined)) {
        throw new FiscalFocusError(
          'FISCAL_RECEIVED_INVOICE_ALREADY_IMPORTED',
          'This received invoice was already imported for this company.',
          409,
        );
      }
      return { ...replay, replayed: true };
    }
    const catalog = this.catalog.get(scope) ?? new Map();
    this.catalog.set(scope, catalog);
    const result: FiscalProductImportResult = {
      accessKey,
      ...(businessUnitId ? { businessUnitId } : {}),
      created: 0,
      updated: 0,
      products: [],
      replayed: false,
    };
    for (const product of products) {
      const key = product.sku.toLocaleLowerCase('pt-BR');
      const current = catalog.get(key);
      if (current) {
        current.name = product.name;
        current.price = product.unitPrice;
        current.stock += product.quantity;
        result.updated += 1;
        result.products.push({ id: current.id, sku: current.sku, name: current.name });
      } else {
        const created = { id: randomUUID(), sku: product.sku, name: product.name, stock: product.quantity, price: product.unitPrice };
        catalog.set(key, created);
        result.created += 1;
        result.products.push({ id: created.id, sku: created.sku, name: created.name });
      }
    }
    this.imports.set(importKey, structuredClone(result));
    return result;
  }
}

function scopeKey(context: FiscalActorContext): string {
  return `${context.tenantId}:${context.companyId}`;
}
