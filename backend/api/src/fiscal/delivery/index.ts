/**
 * F4-G2: envio da nota ao cliente e ao contador (links curtos pelo canal de e-mail da régua, registro só-inserção, envio
 * automático opcional) e exportação em lote por competência (ZIP + manifesto.csv gerado pelo worker). Rotas em
 * `plugins/fiscal-delivery.ts`; rotinas `envio-fiscal` e `exportacao-fiscal-lote` em `delivery.job.ts`.
 */
export * from './delivery.types.js';
export * from './delivery.repository.js';
export * from './in-memory-delivery.repository.js';
export * from './delivery.service.js';
export * from './batch-export.service.js';
export * from './selection-download.service.js';
export * from './delivery-link.js';
export * from './delivery-message.js';
export * from './manifest.js';
export * from './marked-sales.js';
export * from './zip.js';
