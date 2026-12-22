import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { canViewInventoryCost } from '../../inventory/ledger/index.js';
import { averageUnitCostDisplay } from '../../../../shared/src/inventory-math.js';
import { purchaseViewIsOwnOnly } from '../purchase-access.js';
import { purchaseBlindScope } from '../purchase-blind-count.js';
import { PurchasePayableError } from './payable.errors.js';
import { costAlertMessage } from './cost-update.service.js';

import type { StockLedgerPort } from '../../inventory/ledger/index.js';
import type { PurchaseBlindCountsReader } from '../purchase-blind-count.js';
import type { PurchaseReadContext, PurchaseScope } from '../purchases.types.js';
import type { PurchasePayableRepository } from './payable.repository.js';

/**
 * F5-C4: leituras de custo para a tela de compras (F1) e o sino (H3):
 * - `productCosts`: por produto, o último custo de compra (catálogo, só exibição, com a data) e o custo médio da EMPRESA lido
 *   do razão (`StockLedgerPort.position`, 4 casas, só exibição) — o custo médio não é gravado no catálogo;
 * - `costAlerts`: os alertas "o custo de compra subiu mais de 10 %" mais novos primeiro (created_at, id) e o total `count`; unidade de negócio:
 *   o dono vê todas; os outros, os alertas sem unidade e os das unidades que alcançam (lista vazia = só os sem unidade).
 * Acesso: `purchases.view`; custo só para quem pode ver custo (R-F5-08) — quem não pode recebe os produtos sem os valores e
 * nenhum alerta.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const MAX_PRODUCTS = 100;

export interface ProductPurchaseCostView {
  productId: string;
  lastPurchaseCostCents?: number | null;
  lastPurchaseAt?: string | null;
  /**
   * Custo médio da empresa (valor ÷ quantidade do razão), 4 casas, só exibição. FIX-O14A (R3-M-02): ausente quando o produto está
   * em contagem cega e quem pede não aprova inventário (`blindCount: true`).
   */
  averageUnitCost?: string | null;
  blindCount?: true;
}

export interface CostAlertView {
  id: string;
  productId: string;
  productName: string;
  /** O recebimento que deu o alerta; null para quem vê só os seus (o recebimento pode ser de outra pessoa). */
  receiptId: string | null;
  previousCostCents: number;
  newCostCents: number;
  increaseBp: number;
  message: string;
  createdAt: string;
}

export interface PurchaseCostQueryBackend<Tx> {
  readonly repository: PurchasePayableRepository<Tx>;
  readonly ledger: StockLedgerPort<Tx>;
  /**
   * FIX-O14A (R3-M-02): as contagens cegas ativas da empresa. O plugin SEMPRE liga (a do recebimento); `null` = ligada sem leitor
   * → falha fechada (quem não aprova não recebe o custo médio). Ausente (composição direta antiga, sem o plugin): sem recorte.
   */
  readonly blindCounts?: PurchaseBlindCountsReader<Tx> | null;
  transaction<T>(scope: PurchaseScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export class PurchaseCostQueryService<Tx = unknown> {
  constructor(private readonly deps: { backend: PurchaseCostQueryBackend<Tx> }) {}

  private assertView(ctx: PurchaseReadContext): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view' });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action: 'view' }));
  }

  async productCosts(ctx: PurchaseReadContext, productIds: readonly string[]): Promise<{ items: ProductPurchaseCostView[]; costVisible: boolean }> {
    this.assertView(ctx);
    if (!Array.isArray(productIds) || productIds.length === 0 || productIds.length > MAX_PRODUCTS || productIds.some((id) => typeof id !== 'string' || !UUID.test(id))) {
      throw new PurchasePayableError('PURCHASE_PAYABLE_INVALID', `Produtos: de 1 a ${MAX_PRODUCTS} identificadores (UUID).`);
    }
    const ids = [...new Set(productIds.map((id) => id.toLowerCase()))].sort();
    const costVisible = canViewInventoryCost(ctx.access);
    if (!costVisible) return { items: ids.map((productId) => ({ productId })), costVisible };
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const items = await this.deps.backend.transaction(scope, async (tx) => {
      const last = await this.deps.backend.repository.lastPurchases(tx, scope, ids);
      // FIX-O14A (R3-M-02): V/Q da empresa com o estimado (V + c)/(Q + q) deixaria achar Q durante a contagem cega.
      const blind = this.deps.backend.blindCounts === undefined ? null : await purchaseBlindScope(tx, ctx, this.deps.backend.blindCounts);
      const result: ProductPurchaseCostView[] = [];
      for (const productId of ids) {
        if (!last.has(productId)) continue; // produto de outra empresa ou inexistente: fica de fora (igual ao inexistente)
        const purchase = last.get(productId) ?? null;
        if (blind?.hidesCompany(productId)) {
          result.push({ productId, lastPurchaseCostCents: purchase?.costCents ?? null, lastPurchaseAt: purchase?.at ?? null, blindCount: true });
          continue;
        }
        const position = await this.deps.backend.ledger.position(tx, scope, productId);
        result.push({
          productId, lastPurchaseCostCents: purchase?.costCents ?? null, lastPurchaseAt: purchase?.at ?? null,
          averageUnitCost: position.qtyMilli > 0 ? averageUnitCostDisplay({ qtyMilli: position.qtyMilli, valueCents: position.valueCents }) : null,
        });
      }
      return result;
    });
    return { items, costVisible };
  }

  /**
   * G-12 (triagem O9): `count` é o total dos alertas que a pessoa vê (mesmo recorte de unidade e de custo de `items`), contado
   * aqui e independente de `limit`; o sino mostra esse número, nunca o tamanho da página.
   */
  async costAlerts(ctx: PurchaseReadContext, query: { limit?: number } = {}): Promise<{ items: CostAlertView[]; count: number; costVisible: boolean }> {
    this.assertView(ctx);
    const costVisible = canViewInventoryCost(ctx.access);
    if (!costVisible) return { items: [], count: 0, costVisible };
    const limit = Number.isSafeInteger(query.limit) ? Math.min(Math.max(query.limit!, 1), 100) : 50;
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const visibleBusinessUnitIds = ctx.access.isOwner === true ? 'all' as const : [...ctx.businessUnitIds];
    const { rows, count } = await this.deps.backend.transaction(scope, async (tx) => ({
      rows: await this.deps.backend.repository.listCostAlerts(tx, scope, { visibleBusinessUnitIds, limit }),
      count: await this.deps.backend.repository.countCostAlerts(tx, scope, { visibleBusinessUnitIds }),
    }));
    const ownOnly = purchaseViewIsOwnOnly(ctx);
    return {
      costVisible,
      count,
      items: rows.map((row) => ({
        id: row.id, productId: row.productId, productName: row.productName, receiptId: ownOnly ? null : row.receiptId, previousCostCents: row.previousCostCents,
        newCostCents: row.newCostCents, increaseBp: row.increaseBp, message: costAlertMessage(row.productName, row.increaseBp), createdAt: row.createdAt,
      })),
    };
  }
}
