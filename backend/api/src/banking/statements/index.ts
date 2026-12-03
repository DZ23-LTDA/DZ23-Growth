/**
 * F3-D1: extratos bancários — leitor de CSV com mapeamento (o de OFX fica em shared/src/ofx.ts),
 * repositório (Postgres e memória) e o serviço de importação sem duplicar. As rotas ficam em
 * plugins/banking-statements.ts.
 */
export * from './csv-statement.js';
export * from './statements.repository.js';
export * from './statement-import.service.js';
export * from './statement-multipart.js';
