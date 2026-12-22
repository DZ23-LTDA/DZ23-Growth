/**
 * F5-E3: os serviços da execução da OS que a rota chama (cada um na sua transação da OS): agendar, apontar mão de obra,
 * devolver peça e ler as peças (movimentos e reservas). As mudanças de estado e de itens da E1 chamam o estoque pelos
 * ganchos do backend (`execution-hooks.ts`).
 */
import { canonicalServiceOrderJson } from '../acceptance/content-hash.js';
import { fingerprintText } from '../orders/order.service.js';
import { ServiceOrderLaborService } from '../labor/labor.service.js';
import { ServiceOrderParts } from '../parts/parts.service.js';
import { ServiceOrderSchedulingService } from '../scheduling/scheduling.service.js';
import { ServiceOrderError } from '../service-order.errors.js';
import { scopeOf } from './execution.types.js';

import type { ServiceOrderCore, ServiceOrderService } from '../orders/order.service.js';
import type { ServiceOrder, ServiceOrderContext } from '../service-order.types.js';
import type { PartMovementKind, ServiceOrderExecutionDeps } from './execution.types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface PartMovementView {
  id: string;
  itemId: string;
  movementId: string;
  productId: string;
  kind: PartMovementKind;
  qtyMilli: number;
  /** Só para quem pode ver custo (R-F5-08); senão o campo não vem. */
  valueCents?: number;
  reason: string | null;
  createdAt: string;
  createdBy: string;
}

export interface PartReservationView {
  id: string;
  itemId: string;
  productId: string;
  locationId: string;
  lotId: string | null;
  qtyMilli: number;
}

export interface PartsSummary {
  movements: PartMovementView[];
  reservations: PartReservationView[];
}

export interface PartReturnInput {
  itemId: string;
  movementId?: string | undefined;
  qtyMilli: number;
  reason: string;
  idempotencyKey: string;
}

export interface PartReturnResult {
  order: ServiceOrder;
  movement: PartMovementView;
  replayed: boolean;
}

export class ServiceOrderPartsService<Tx> {
  private readonly parts: ServiceOrderParts<Tx>;

  constructor(private readonly core: ServiceOrderCore<Tx>, private readonly deps: ServiceOrderExecutionDeps<Tx>) {
    this.parts = new ServiceOrderParts(deps);
  }

  /** Movimentos (consumo, estorno, devolução) e reservas ativas das peças da OS. Valor só para quem vê custo. */
  async list(ctx: ServiceOrderContext, orderId: string, canViewCost: boolean): Promise<PartsSummary> {
    return this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, false);
      const movements = await this.deps.repository.listPartMovements(tx, scopeOf(ctx), row.id);
      const reservations = await this.deps.reads.activeReservations(tx, scopeOf(ctx), row.id);
      return {
        movements: movements.map((movement) => this.view(movement, canViewCost)),
        reservations: reservations.map((reservation) => ({
          id: reservation.id, itemId: reservation.ownerLineId.split(':')[0]!, productId: reservation.productId, locationId: reservation.locationId,
          lotId: reservation.lotId, qtyMilli: reservation.qtyMilli,
        })),
      };
    });
  }

  /**
   * Devolução parcial de peça (decisão da pessoa, com motivo), com a OS concluída e não faturada: volta ao estoque pelo
   * valor proporcional da saída (o razão calcula). Mesma chave + mesmo corpo → a mesma devolução (`replayed`).
   */
  async returnPart(ctx: ServiceOrderContext, orderId: string, input: PartReturnInput, canViewCost: boolean): Promise<PartReturnResult> {
    const keyHash = this.core.keyHash(input.idempotencyKey);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new ServiceOrderError('SERVICE_ORDER_REASON_REQUIRED');
    if (typeof input.itemId !== 'string' || !UUID.test(input.itemId)) throw new ServiceOrderError('SERVICE_ORDER_PART_NOT_FOUND');
    if (input.movementId !== undefined && (typeof input.movementId !== 'string' || !UUID.test(input.movementId))) throw new ServiceOrderError('SERVICE_ORDER_PART_NOT_FOUND');
    if (!Number.isSafeInteger(input.qtyMilli) || input.qtyMilli <= 0) throw new ServiceOrderError('SERVICE_ORDER_ITEM_INVALID', { field: 'quantidade' });
    const fingerprint = fingerprintText(canonicalServiceOrderJson({
      itemId: input.itemId.toLowerCase(), movementId: input.movementId?.toLowerCase() ?? null, qtyMilli: input.qtyMilli, reason,
    }));
    const attempt = () => this.core.transaction(ctx, async (tx) => {
      const row = await this.core.loadVisible(tx, ctx, orderId, true);
      const existing = await this.core.repository.findRequest(tx, ctx, keyHash);
      if (existing) this.core.matchesRequest(existing, { operation: 'part_return', orderId: row.id, actorId: ctx.actorId, fingerprint });
      if (!existing && row.status !== 'concluida') throw new ServiceOrderError('SERVICE_ORDER_PART_RETURN_NOT_ALLOWED', { status: row.status });
      const items = await this.core.repository.listItems(tx, ctx, [row.id]);
      if (!items.some((item) => item.kind === 'peca' && item.id === input.itemId.toLowerCase())) throw new ServiceOrderError('SERVICE_ORDER_PART_NOT_FOUND');
      // Repetição: o `post` devolve o movimento já gravado (mesma chave de efeito e mesmo corpo), nada de novo.
      const movement = await this.parts.returnPart(tx, ctx, row, {
        itemId: input.itemId.toLowerCase(), movementId: input.movementId?.toLowerCase(), qtyMilli: input.qtyMilli, reason, requestHash: keyHash,
      });
      if (!existing) {
        await this.core.repository.insertRequest(tx, ctx, { keyHash, operation: 'part_return', fingerprint, orderId: row.id, actorId: ctx.actorId, createdAt: this.core.now() });
        await this.core.audit(tx, ctx, 'service_orders.part_returned', row.id, `Devolução de peça na OS ${row.number}.`, {
          // Sem o valor (custo): a trilha da OS é lida por quem não vê custo (R-F5-08); o valor fica no movimento do razão.
          itemId: input.itemId.toLowerCase(), movementId: movement.id, qtyMilli: movement.qtyMilli,
        });
      }
      const link = (await this.deps.repository.listPartMovements(tx, scopeOf(ctx), row.id)).find((candidate) => candidate.movementId === movement.id);
      if (!link) throw new ServiceOrderError('SERVICE_ORDER_CONCURRENT_UPDATE');
      return { order: await this.core.toOrder(tx, ctx, row), movement: this.view(link, canViewCost), replayed: existing !== null };
    });
    try {
      return await attempt();
    } catch (error) {
      if (this.core.isRequestConflict(error)) return attempt();
      throw error;
    }
  }

  private view(movement: { id: string; itemId: string; movementId: string; productId: string; kind: PartMovementKind; qtyMilli: number; valueCents: number; reason: string | null; createdAt: string; createdBy: string }, canViewCost: boolean): PartMovementView {
    return {
      id: movement.id, itemId: movement.itemId, movementId: movement.movementId, productId: movement.productId, kind: movement.kind, qtyMilli: movement.qtyMilli,
      ...(canViewCost ? { valueCents: movement.valueCents } : {}), reason: movement.reason, createdAt: movement.createdAt, createdBy: movement.createdBy,
    };
  }
}

export interface ServiceOrderExecutionModule<Tx> {
  scheduling: ServiceOrderSchedulingService<Tx>;
  labor: ServiceOrderLaborService<Tx>;
  parts: ServiceOrderPartsService<Tx>;
}

export function createServiceOrderExecutionModule<Tx>(module: { core: ServiceOrderCore<Tx>; orders: ServiceOrderService<Tx> }, deps: ServiceOrderExecutionDeps<Tx>): ServiceOrderExecutionModule<Tx> {
  return {
    scheduling: new ServiceOrderSchedulingService(module.core, module.orders, deps.repository, deps.appointments),
    labor: new ServiceOrderLaborService(module.core, deps.repository),
    parts: new ServiceOrderPartsService(module.core, deps),
  };
}
