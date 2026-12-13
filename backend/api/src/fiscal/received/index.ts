/**
 * F4-F1: notas recebidas (distribuição DF-e pelo `open_notas_br`) com cursor por estabelecimento. Rotas em
 * `plugins/fiscal-received.ts`; rotina `captura-recebidas` em `received-distribution.job.ts`. Substitui, sem remover
 * ainda, a importação antiga por chave (`plugins/public-fiscal-focus.ts`, sai na L1).
 * F4-F2: manifestação do destinatário no prazo, com alertas (`manifestation.*`; rotina `prazos-manifestacao`).
 */
export * from './received.types.js';
export * from './received.repository.js';
export * from './in-memory-received.repository.js';
export * from './capture.service.js';
export * from './reform-xml.js';
export * from './open-notas-received.client.js';
export * from './received-source.js';
export * from './received-distribution.job.js';
export * from './manifestation-rules.js';
export * from './manifestation.types.js';
export * from './manifestation.repository.js';
export * from './in-memory-manifestation.repository.js';
export * from './manifestation.service.js';
export * from './manifestation-sender.js';
export * from './manifestation-deadlines.job.js';
// F4-F3: nota recebida → conta a pagar sugerida (parcelas do XML; uma conta por nota).
export * from './payable-suggestion.service.js';
export * from './payable-suggestion.repository.js';
// F4-F3 (I4): itens da nota recebida → produtos do catálogo (prévia com sugestão de vínculo; sem estoque).
export * from './product-import.service.js';
export * from './product-import.repository.js';
