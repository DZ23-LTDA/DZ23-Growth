import { createHash } from 'node:crypto';

import { businessDateOf } from '../../../shared/src/business-date.js';
import { deterministicUuid } from '../../../shared/src/deterministic-id.js';
import { buildAccountingEvent, competenceOf } from './accounting-event.builder.js';
import { AccountingEventError } from './accounting-event.js';

import type { StockMovementKind } from '../inventory/ledger/stock-ledger.types.js';
import type { AccountingActorKind, AccountingEventLine, AccountingEventPayload, AccountingEventType, AccountingScope, InventoryAccountingEventType } from './accounting-event.js';

/**
 * F5-H1 (ADR-0007 §2.13; ADR-0003): funções puras movimento do razão de estoque → `AccountingEvent` do domínio `inventory`.
 *
 * - Um evento por operação (`origin.kind/id`) e tipo, uma linha por movimento com valor (papel `valor_estoque`, `amountCents` =
 *   `value_cents` com sinal, produto, depósito, lote e o movimento), sem conta contábil (F8). Total = Σ valores dos movimentos.
 * - Tipo pelo movimento (tabela do §2.13): compra → `receipt.posted`; venda e PDV → `cogs.posted`; entrada, saída, ajuste e
 *   contagem → `adjustment.posted`; consumo + acabado da produção → `production.posted` (total = custo adicional); consumo da OS →
 *   `service_order.consumed`; devolução de compra → `purchase_return.posted` (diferença de custo FORA das linhas). Estorno total
 *   (`reverses_movement_id`) → `movement.reversed` com `reversalOf` = evento da operação original (um evento por original);
 *   devolução parcial (`returned_movement_id`) de venda, PDV ou OS → o MESMO tipo da saída original, valor positivo e
 *   `refs.returnOf`. Transferência e abertura → nenhum.
 * - Estorno ou devolução cujo original não tem evento (gravado antes da H1, ou legado sem depósito) não grava evento: os dois
 *   lados ficam fora, como a abertura (a F8 confere pelo razão).
 * - Id do fato: `<tipo>:<uuid>` com o uuid derivado (HKDF) de tipo, origem e os ids dos movimentos (ordenados). A mesma operação
 *   repetida gera o mesmo id (o log confere que é o mesmo fato); outra operação da MESMA origem (a OS que consome peças em dias
 *   diferentes, a segunda devolução da venda) tem outros movimentos e outro id.
 * - Operação com mais de `INVENTORY_EVENT_LINES` movimentos vira mais de um evento (cada um com os seus movimentos).
 */

export const INVENTORY_ACCOUNTING_FACT_INFO = 'dz23:acc-fact-inventory:v1';
/** `source.entity` de todo evento do estoque (a tabela do razão); `source.entityId` = a referência da origem. */
export const INVENTORY_ACCOUNTING_ENTITY = 'inventory_stock_movements';
/** Linhas por evento do estoque (o contrato aceita até 2000; a operação maior vira mais de um evento). */
export const INVENTORY_EVENT_LINES = 1000;
/** Ação da trilha do evento. */
export const INVENTORY_ACCOUNTING_AUDIT_ACTION = 'inventory.ledger.post';
/** Autor quando o movimento não traz quem gravou (razão em memória, movimento de rotina sem autor). */
export const INVENTORY_ACCOUNTING_SYSTEM_ACTOR = 'sistema:estoque';

/** Tipo do evento pelo tipo do movimento (sem estorno nem devolução). Transferência e abertura não têm. */
export const INVENTORY_EVENT_TYPE_OF_KIND: Readonly<Partial<Record<StockMovementKind, InventoryAccountingEventType>>> = Object.freeze({
  purchase_receipt: 'inventory.receipt.posted',
  sale_output: 'inventory.cogs.posted',
  pos_sale: 'inventory.cogs.posted',
  entry: 'inventory.adjustment.posted',
  output: 'inventory.adjustment.posted',
  adjustment: 'inventory.adjustment.posted',
  count_adjustment: 'inventory.adjustment.posted',
  production_consume: 'inventory.production.posted',
  production_output: 'inventory.production.posted',
  service_order_consume: 'inventory.service_order.consumed',
  purchase_return: 'inventory.purchase_return.posted',
});

/** O movimento como o razão gravou (valor COM sinal) + a diferença de custo da devolução de compra (fora do razão). */
export interface InventoryMovementFact {
  id: string;
  kind: StockMovementKind;
  productId: string;
  locationId: string | null;
  lotId: string | null;
  /** Com sinal (entrada +, saída −), exatamente o `value_cents` do razão. */
  valueCents: number;
  reversesMovementId: string | null;
  returnedMovementId: string | null;
  originKind: string | null;
  originId: string | null;
  /** Instante UTC (ISO) em que o razão gravou. */
  createdAt: string;
  createdBy: string | null;
  /** Só na devolução de compra (PostedMovement.costDifferenceCents); 0 nos demais. */
  costDifferenceCents: number;
}

/** Original de um estorno/devolução: o tipo do movimento e o evento em que ele entrou (nulo = sem evento). */
export interface InventoryOriginal {
  kind: StockMovementKind;
  event: { id: string; type: AccountingEventType } | null;
}

export interface InventoryEventGroup {
  type: InventoryAccountingEventType;
  reversalOf: string | null;
  returnOf: string | null;
  movements: InventoryMovementFact[];
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,200}$/u;
const sha32 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32);

/**
 * Referência da origem no evento (`source.entityId`): `<tipo>:<id>` em minúsculas; id fora do formato seguro do contrato (espaço,
 * barra, acento) ou longo demais vira `<tipo>:sha256:<32 hex>` — o evento nunca quebra a operação por causa do id do documento.
 */
export function inventoryOriginRef(kind: string, id: string): string {
  const plain = `${kind}:${id}`.toLowerCase();
  return SAFE_ID.test(plain) ? plain : `${kind.toLowerCase()}:sha256:${sha32(id)}`;
}

/** Agrupa os movimentos da operação em eventos (tipo + original). Movimento sem evento (transferência, abertura, original sem evento) fica fora. */
export function groupInventoryMovements(movements: readonly InventoryMovementFact[], originals: ReadonlyMap<string, InventoryOriginal>): InventoryEventGroup[] {
  const groups = new Map<string, InventoryEventGroup>();
  const add = (key: string, base: Omit<InventoryEventGroup, 'movements'>, movement: InventoryMovementFact) => {
    const group = groups.get(key) ?? { ...base, movements: [] };
    group.movements.push(movement);
    groups.set(key, group);
  };
  for (const movement of movements) {
    if (movement.locationId === null) continue;
    if (movement.reversesMovementId !== null) {
      const original = originals.get(movement.reversesMovementId);
      if (!original?.event) continue;
      add(`reversed|${original.event.id}`, { type: 'inventory.movement.reversed', reversalOf: original.event.id, returnOf: null }, movement);
      continue;
    }
    if (movement.returnedMovementId !== null) {
      const original = originals.get(movement.returnedMovementId);
      if (!original?.event) continue;
      const type = movement.kind === 'purchase_return' ? 'inventory.purchase_return.posted' : INVENTORY_EVENT_TYPE_OF_KIND[original.kind];
      if (!type) continue;
      add(`${type}|returnOf|${original.event.id}`, { type, reversalOf: null, returnOf: original.event.id }, movement);
      continue;
    }
    const type = INVENTORY_EVENT_TYPE_OF_KIND[movement.kind];
    // Devolução de compra sempre aponta a entrada (o razão exige); sem ela não há evento.
    if (!type || type === 'inventory.purchase_return.posted') continue;
    add(type, { type, reversalOf: null, returnOf: null }, movement);
  }
  return [...groups.values()];
}

function actorOf(movements: readonly InventoryMovementFact[]): { actorId: string; actorKind: AccountingActorKind } {
  const actorId = movements.map((movement) => movement.createdBy).find((value): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= 200)
    ?? INVENTORY_ACCOUNTING_SYSTEM_ACTOR;
  return { actorId, actorKind: /^(sistema|system|job|rotina)[:_-]/iu.test(actorId) ? 'system' : 'user' };
}

function lineOf(movement: InventoryMovementFact): AccountingEventLine {
  if (!Number.isSafeInteger(movement.valueCents)) throw new AccountingEventError('ACCOUNTING_EVENT_INVALID', 'Valor do movimento de estoque fora dos centavos inteiros.');
  return {
    role: 'valor_estoque', amountCents: movement.valueCents, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null,
    productId: movement.productId, locationId: movement.locationId!, ...(movement.lotId ? { lotId: movement.lotId } : {}), movementId: movement.id,
  };
}

/**
 * Os eventos de uma operação do razão (já sem os movimentos que tinham evento). `occurredOn` = data de negócio, no fuso da empresa,
 * do instante em que o razão gravou (o mesmo para toda a transação); evento sem nenhuma linha com valor não é gravado.
 */
export function inventoryAccountingEvents(scope: AccountingScope, input: {
  origin: { kind: string; id: string };
  movements: readonly InventoryMovementFact[];
  originals: ReadonlyMap<string, InventoryOriginal>;
  timeZone: string;
}): AccountingEventPayload[] {
  const originRef = inventoryOriginRef(input.origin.kind, input.origin.id);
  const events: AccountingEventPayload[] = [];
  for (const group of groupInventoryMovements(input.movements, input.originals)) {
    const sorted = [...group.movements].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    for (let start = 0; start < sorted.length; start += INVENTORY_EVENT_LINES) {
      const chunk = sorted.slice(start, start + INVENTORY_EVENT_LINES);
      const lines = chunk.filter((movement) => movement.valueCents !== 0).map(lineOf);
      if (lines.length === 0) continue;
      const recordedAt = chunk.map((movement) => movement.createdAt).sort().at(-1)!;
      const occurredOn = businessDateOf(new Date(recordedAt), input.timeZone);
      const factId = deterministicUuid(INVENTORY_ACCOUNTING_FACT_INFO, ['inventory', group.type, originRef, ...chunk.map((movement) => movement.id)]);
      const costDifference = chunk.reduce((sum, movement) => sum + movement.costDifferenceCents, 0);
      events.push(buildAccountingEvent(scope, {
        type: group.type, occurredOn, competence: competenceOf(occurredOn),
        source: { domain: 'inventory', entity: INVENTORY_ACCOUNTING_ENTITY, entityId: originRef, eventId: `${group.type}:${factId}` },
        direction: null, lines,
        refs: {
          origin: input.origin.kind.toLowerCase(), movementIds: chunk.map((movement) => movement.id),
          ...(group.returnOf ? { returnOf: group.returnOf } : {}),
          ...(group.type === 'inventory.purchase_return.posted' ? { costDifferenceCents: costDifference } : {}),
        },
        reversalOf: group.reversalOf, actor: actorOf(chunk), auditAction: INVENTORY_ACCOUNTING_AUDIT_ACTION, timeZone: input.timeZone,
      }));
    }
  }
  return events;
}
