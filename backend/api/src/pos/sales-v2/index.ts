/**
 * F5-D3: venda do PDV v2 (centavos, chave derivada e impressão digital, razão de estoque, financeiro da F3, cobrança do cartão
 * da D4, turno travado por último). A rota antiga usa o mesmo núcleo pela `PosRepository`.
 */
export * from './sale-v2.types.js';
export * from './sale-totals.js';
export * from './sale-v2.repository.js';
export * from './sale-v2.service.js';
export * from './legacy-sale.js';
