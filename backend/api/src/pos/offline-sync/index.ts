/**
 * F5-D6: venda offline do PDV — aparelho, heartbeat, sincronização idempotente (mesma chave da venda online), conflitos por domínio
 * (ADR-0008 §2.8), pendências do caixa e a guarda real do fechamento (ADR-0008 §2.9).
 */
export * from './offline-sync.types.js';
export * from './offline-sale-unusual.js';
export * from './offline-sync.repository.js';
export * from './offline-sync.service.js';
export * from './shift-close-guard.js';
export * from './offline-sync.backend.js';
