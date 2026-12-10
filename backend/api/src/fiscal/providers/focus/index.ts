/**
 * F4-D2: adaptador da Focus NFe na porta v2. O simulador local fica em
 * `backend/scripts/simuladores/focus-nfe-simulador.ts` (porta 4670); a escolha do provedor, em
 * `fiscal/providers/registry.ts` (junção D2/D3, linha entregue no relatório).
 */
export * from './focus-payload.mapper.js';
export * from './focus-provider.adapter.js';
export * from './focus-simulator-env.js';
export * from './focus-webhook.js';
