/**
 * F4-M6 (REQ-F4-113; adendo DEC-69, Parte M): NFGas (modelo 76) a partir do ciclo de contrato e das leituras do medidor —
 * unidade consumidora e leituras (tabelas fiscais próprias), enriquecedor do ciclo, construtor do corpo do `open_notas_br`
 * e o compositor da D4. Rotas em `plugins/fiscal-gas.ts`; emitir é o `POST /api/fiscal/v2/documents` da D4 com
 * `origin: { kind: 'contrato_ciclo', id: '<contrato>:<ciclo>' }` e `type: 'nfgas'`.
 */
export * from './nfgas.types.js';
export * from './gas-units.repository.js';
export * from './gas-readings.service.js';
export * from './nfgas-origin.enricher.js';
export * from './nfgas-document.builder.js';
export * from './nfgas-composer.js';
