/**
 * F3-D3: conexões de Open Finance — state assinado, repositório (Postgres e memória), serviço
 * (começar, retorno, ligar contas, sincronizar, revogar, aviso) e a rotina do worker. As rotas ficam
 * em plugins/banking-connections.ts e plugins/open-finance-webhook.ts.
 */
export * from './connect-state.js';
export * from './connections.repository.js';
export * from './connections.service.js';
