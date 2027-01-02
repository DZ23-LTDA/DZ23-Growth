/**
 * F4-D4: documentos fiscais v2 — emissão por origem, máquina de estados, idempotência e reconsulta. Rotas em
 * `plugins/fiscal-documents.ts`; rotina `reconsulta-fiscal` em `recheck.job.ts` (worker `scheduler/fiscal.main.ts`).
 */
export * from './fiscal-document.types.js';
export * from './fiscal-document.repository.js';
export * from './in-memory-fiscal-document.repository.js';
export * from './issuance.service.js';
export * from './manual-origin.js';
// F4-E5: cofre do corpo guardado para o reenvio com a mesma referência.
export * from './provider-request-vault.js';
export * from './reference.js';
export * from './sale-mark.js';
export * from './state-machine.js';
// F4-C5: compositor ligado ao motor (prévia da C5).
export * from './tax-composer.js';
