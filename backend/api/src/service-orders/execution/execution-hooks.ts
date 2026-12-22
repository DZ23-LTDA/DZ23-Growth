/**
 * F5-E3: o que a OS faz no estoque, na mão de obra e na agenda quando muda de estado ou de itens — na MESMA transação, com a
 * OS já travada (T1). Liga a peça ao razão (ADR-0007 §2.9): reserva em `em_execucao`, consumo em `concluida`, liberação
 * (cancelada antes da conclusão) ou estorno pelo valor exato (cancelada depois). O cronômetro de mão de obra correndo impede
 * mandar a OS para o aceite; o cancelamento da OS encerra o cronômetro e cancela o agendamento ativo da OS.
 */
import { ServiceOrderError } from '../service-order.errors.js';
import { ServiceOrderParts } from '../parts/parts.service.js';
import { scopeOf } from './execution.types.js';

import type { ItemRow, OrderRow, ServiceOrderExecutionHooks, ServiceOrderRepository } from '../orders/order.repository.js';
import type { ServiceOrderContext, ServiceOrderStatus } from '../service-order.types.js';
import type { ServiceOrderExecutionDeps } from './execution.types.js';

/** O item gerado pelo apontamento não muda: mesmo tipo, produto, descrição, quantidade, preço e desconto. */
function sameItem(left: ItemRow, right: ItemRow): boolean {
  return left.kind === right.kind && left.productId === right.productId && left.description === right.description && left.qtyMilli === right.qtyMilli
    && left.unitPriceCents === right.unitPriceCents && left.discountCents === right.discountCents && left.locationId === right.locationId;
}

export function createServiceOrderExecutionHooks<Tx>(deps: ServiceOrderExecutionDeps<Tx>): ServiceOrderExecutionHooks<Tx> & { parts: ServiceOrderParts<Tx> } {
  const parts = new ServiceOrderParts(deps);
  const now = deps.now ?? (() => new Date());

  return {
    parts,

    async beforeTransition(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, to: ServiceOrderStatus): Promise<void> {
      if (row.status === 'em_execucao' && to === 'aguardando_aceite') {
        const running = (await deps.repository.listLabor(tx, scopeOf(ctx), row.id)).filter((entry) => entry.status === 'em_andamento');
        if (running.length > 0) throw new ServiceOrderError('SERVICE_ORDER_LABOR_RUNNING', { entryIds: running.map((entry) => entry.id) });
      }
    },

    async afterTransition(tx: Tx, ctx: ServiceOrderContext, before: OrderRow, after: OrderRow, repository: ServiceOrderRepository<Tx>): Promise<void> {
      if (after.status === 'em_execucao') {
        await parts.reconcile(tx, ctx, after, await repository.listItems(tx, ctx, [after.id]));
        return;
      }
      if (after.status === 'concluida') {
        await parts.consume(tx, ctx, after, await repository.listItems(tx, ctx, [after.id]));
        return;
      }
      if (after.status !== 'cancelada') return;
      // 1. Estoque: depois da conclusão, estorno pelo valor exato; antes, libera as reservas (e qualquer sobra).
      if (before.status === 'concluida') await parts.reverseAll(tx, ctx, after);
      await parts.releaseAll(tx, ctx, after);
      // 2. Cronômetro correndo: encerrado sem lançar (o cancelamento da OS não gera mão de obra).
      const at = now().toISOString();
      for (const entry of await deps.repository.listLabor(tx, scopeOf(ctx), after.id)) {
        if (entry.status !== 'em_andamento') continue;
        const saved = await deps.repository.updateLabor(tx, scopeOf(ctx), {
          ...entry, status: 'cancelado', cancelReason: 'Ordem de serviço cancelada', version: entry.version + 1, updatedAt: at, updatedBy: ctx.actorId,
        }, entry.version);
        if (!saved) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
      }
      // 3. Agenda: o agendamento ativo da OS deixa de ocupar o horário do técnico. Segue a decisão já autorizada sobre a OS
      // (cancelar a OS), por isso sem o recorte "só os seus" da agenda.
      const appointment = await deps.repository.activeAppointment(tx, scopeOf(ctx), after.id);
      if (appointment) await deps.appointments.setStatusWithin(tx, { ...ctx, ownOnly: false, unitIds: null }, appointment.id, 'cancelado');
    },

    async beforeItemsChanged(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, current: readonly ItemRow[], next: readonly ItemRow[]): Promise<void> {
      const generated = new Set((await deps.repository.listLabor(tx, scopeOf(ctx), row.id)).flatMap((entry) => (entry.status === 'lancado' && entry.itemId ? [entry.itemId] : [])));
      if (generated.size === 0) return;
      for (const item of current) {
        if (!generated.has(item.id)) continue;
        const kept = next.find((candidate) => candidate.id === item.id);
        if (!kept || !sameItem(item, kept)) throw new ServiceOrderError('SERVICE_ORDER_LABOR_ITEM_LOCKED', { itemId: item.id });
      }
    },

    async afterItemsChanged(tx: Tx, ctx: ServiceOrderContext, row: OrderRow, items: readonly ItemRow[]): Promise<void> {
      if (row.status === 'em_execucao') await parts.reconcile(tx, ctx, row, items);
    },

    async returnedPartQuantities(tx: Tx, ctx: ServiceOrderContext, orderId: string): Promise<Map<string, number>> {
      const returned = new Map<string, number>();
      for (const movement of await deps.repository.listPartMovements(tx, scopeOf(ctx), orderId)) {
        if (movement.kind !== 'devolucao') continue;
        const itemId = movement.itemId.toLowerCase();
        returned.set(itemId, (returned.get(itemId) ?? 0) + Math.abs(movement.qtyMilli));
      }
      return returned;
    },
  };
}
