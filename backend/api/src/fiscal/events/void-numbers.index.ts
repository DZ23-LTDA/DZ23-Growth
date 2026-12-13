/**
 * F4-E3: inutilização de numeração (NF-e 55 e NFC-e 65), só onde o serviço existe (REQ-F4-008, REQ-F4-118). Rotas em
 * `plugins/fiscal-void-numbers.ts`. Índice PRÓPRIO da E3: a junção pode reexportar daqui no `events/index.ts`.
 */
export * from './void-numbers-rules.js';
export * from './void-numbers.repository.js';
export * from './void-numbers.service.js';
