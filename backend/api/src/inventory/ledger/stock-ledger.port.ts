/**
 * F5-B2: a porta do razão de estoque (ADR-0007 §2.1). Toda tarefa da F5 que mexe em estoque (B3–B8, C2–C5, D3, D6, E3)
 * consome esta interface; ninguém grava saldo ou custo por fora dela.
 *
 *   post(tx, scope, actorId, requests, options?)  → dentro da transação do chamador, que JÁ travou o documento (T1);
 *       trava T2 (reservas do dono e lotes novos) → T3 (empresa) → T4 (unidade) → T5 (depósito × lote) ANTES de aplicar;
 *       aplica na ordem dos pedidos; nunca abre conexão. Quem trava T6 (pedido de compra, turno do PDV) faz depois.
 *   available(tx, scope, items)                    → disponível por depósito × lote (sem trava).
 *   position(tx, scope, productId)                 → posição da empresa (sem trava).
 */
export type { StockLedgerPort, PostOptions, StockMovementRequest, PostedMovement } from './stock-ledger.types.js';
export type { InventoryAccountingPort } from './inventory-accounting.port.js';
export { NoopInventoryAccountingPort } from './inventory-accounting.port.js';
