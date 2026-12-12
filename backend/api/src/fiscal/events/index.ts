/**
 * F4-E1: eventos do documento fiscal v2 — cancelamento só com o protocolo do evento e prazo legal por modelo. Rotas em
 * `plugins/fiscal-cancellation.ts`; a reconsulta da nota em `cancelamento_pendente` é do worker `reconsulta-fiscal` (D4).
 * F4-E2: carta de correção (CC-e) com os limites oficiais e a sequência 1–20; rotas em `plugins/fiscal-correction-letter.ts`.
 * (E3 inutilização e E4 devolução entram aqui nas tarefas deles.)
 */
export * from './cancellation-proof.js';
export * from './cancellation.service.js';
export * from './correction-letter-rules.js';
export * from './correction-letter.repository.js';
export * from './correction-letter.service.js';
export * from './event-deadlines.js';
// F4-E3: inutilização de numeração (rotas em `plugins/fiscal-void-numbers.ts`).
export * from './void-numbers.index.js';
