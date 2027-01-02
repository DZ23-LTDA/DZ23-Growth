/**
 * F4-E4: devolução e nota complementar (NF-e finalidade 4 e 2) referenciando a nota original, pela emissão da D4. Rotas em
 * `plugins/fiscal-returns.ts`; inventário `route-inventory/f4-devolucao.ts`; pedidos em `fiscal_return_requests`
 * (migração 20261210001310).
 */
export * from './return.types.js';
export * from './return-rules.js';
export * from './received-return-xml.js';
export * from './return-originals.js';
export * from './received-return-source.js';
export * from './return.repository.js';
export * from './return-origin.js';
export * from './return.service.js';
export { returnMoneyReference } from './held-return.js';
export * from './complementary.service.js';
