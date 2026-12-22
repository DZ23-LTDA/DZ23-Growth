import { randomUUID } from 'node:crypto';

import { PurchasePayableError } from './payable.errors.js';
import { costRoseMoreThanTenPercent, increaseBp, percentText, unitCostsByProduct } from './payable-terms.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseActorContext } from '../purchases.types.js';
import type { ConfirmedReceipt } from '../receipts/receipt.types.js';
import type { PurchasePayableRepository } from './payable.repository.js';

/**
 * F5-C4: atualização do último custo de compra, na MESMA transação do confirm (depois do `post` de entrada e da conta).
 *
 * - Por produto do recebimento: custo unitário = Σ custo de aquisição das linhas ÷ Σ quantidade do estoque (meio-par, em
 *   centavos; só exibição). Produto com custo zero (bonificação) não muda o último custo.
 * - Grava `catalog_items.last_purchase_cost_cents/at/receipt_id` SÓ por recebimento confirmado e só se ele é MAIS NOVO (data de
 *   criação do recebimento) que o gravado: um recebimento mais antigo confirmado depois não regride o custo (o gatilho do banco
 *   confere o mesmo).
 * - Subiu mais de 10 % sobre o anterior → alerta no sino "Custo de <produto> subiu X%" (`purchase_cost_alerts`, um por
 *   recebimento e produto).
 * - O custo MÉDIO não é gravado no catálogo: a tela lê do razão (`StockLedgerPort.position`).
 * Travas: as linhas do catálogo dos produtos, em ordem de id, DEPOIS do razão (que já travou a empresa × produto, T3): duas
 * confirmações com o mesmo produto já se enfileiraram no razão, então não há ciclo.
 */
export interface CostUpdateResult {
  updated: Array<{ productId: string; unitCostCents: number; previousCostCents: number | null }>;
  alerts: Array<{ productId: string; previousCostCents: number; newCostCents: number; increaseBp: number }>;
}

export class PurchaseCostUpdateService<Tx = unknown> {
  private readonly newId: () => string;

  constructor(private readonly deps: { repository: PurchasePayableRepository<Tx>; auditTransaction(tx: Tx): DatabaseTransaction | undefined; newId?: () => string }) {
    this.newId = deps.newId ?? (() => randomUUID());
  }

  async apply(tx: Tx, ctx: PurchaseActorContext, receipt: ConfirmedReceipt): Promise<CostUpdateResult> {
    if (receipt.status !== 'confirmado') throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', undefined, { status: receipt.status });
    const scope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    const costs = unitCostsByProduct(receipt.lines);
    const result: CostUpdateResult = { updated: [], alerts: [] };
    if (costs.length === 0) return result;
    const repository = this.deps.repository;
    const current = await repository.lockLastPurchases(tx, scope, costs.map((item) => item.productId));
    for (const item of costs) {
      const previous = current.get(item.productId) ?? null;
      if (previous && Date.parse(previous.at) >= Date.parse(receipt.createdAt)) continue; // recebimento mais antigo: não regride
      if (!(await repository.setLastPurchase(tx, scope, { productId: item.productId, receiptId: receipt.id, receiptCreatedAt: receipt.createdAt, costCents: item.unitCostCents }))) continue;
      result.updated.push({ productId: item.productId, unitCostCents: item.unitCostCents, previousCostCents: previous?.costCents ?? null });
      if (previous && costRoseMoreThanTenPercent(previous.costCents, item.unitCostCents)) {
        const alert = { productId: item.productId, previousCostCents: previous.costCents, newCostCents: item.unitCostCents, increaseBp: increaseBp(previous.costCents, item.unitCostCents) };
        if (await repository.insertCostAlert(tx, scope, { id: this.newId(), receiptId: receipt.id, createdBy: ctx.actorId, ...alert })) result.alerts.push(alert);
      }
    }
    if (result.updated.length > 0) {
      await ctx.audit({ scope, action: 'purchases.cost.update', resource: 'purchase_receipts', recordId: receipt.id,
        summary: `Último custo de compra atualizado em ${result.updated.length} produto(s)${result.alerts.length > 0 ? `; ${result.alerts.length} alerta(s) de alta acima de 10%` : ''}`,
        after: { updated: result.updated, alerts: result.alerts.map((alert) => ({ ...alert, percent: percentText(alert.increaseBp) })) } }, this.deps.auditTransaction(tx));
    }
    return result;
  }
}

/** Texto do aviso do sino. */
export function costAlertMessage(productName: string, increase: number): string {
  return `Custo de ${productName} subiu ${percentText(increase)}`;
}
