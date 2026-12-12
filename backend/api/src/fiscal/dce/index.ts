/**
 * F4-M4 (DEC-69, REQ-F4-111): DC-e (Declaração de Conteúdo eletrônica, modelo 99) pelo emissor próprio. Declaração como
 * operação de origem (`declaracao_conteudo`), leitor de origem e compositor para a emissão da D4, corpo do `open_notas_br`,
 * regras com fonte e papel credenciado pelo provedor. Rotas em `plugins/fiscal-dce.ts`.
 */
export * from './dce.types.js';
export * from './dce-rules.js';
export * from './dce-document.builder.js';
export * from './dce-capabilities.js';
export * from './dce-data.js';
export * from './dce-resolver.js';
export * from './dce-origin-reader.js';
export * from './dce-composer.js';
export * from './dce-declaration.service.js';
