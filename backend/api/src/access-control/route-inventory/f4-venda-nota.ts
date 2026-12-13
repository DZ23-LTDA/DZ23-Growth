import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-H1: emitir nota a partir da venda, do ciclo do contrato e da venda do PDV (um clique, com prévia). Tudo decide pelo
 * perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Recurso `fiscal` (notas fiscais).
 *   - prévia e emissão: fiscal: criar (a prévia devolve o previewHash que a emissão exige, regra 6);
 *   - lista das notas da operação: fiscal: ver.
 * "Só os seus" (R-F4-01): `fiscal` ou `sales` só dos seus → só a operação cujo DONO é quem age (403 ACCESS_OWN_ONLY na
 * prévia e na emissão; a lista vem vazia). Só a empresa da sessão (RLS); operação de outra empresa → 404.
 */
const PREVIEW = 'F4-H1 (regra 6): prévia de quem emite — lê a operação no servidor; impostos por item com a fonte, avisos e previewHash; '
  + 'faltando dado → 422 com a lista (cliente, produto, estabelecimento, regra de operação); nada gravado.';
const ISSUE = 'F4-H1: emissão da D4 com o previewHash da prévia e a chave de idempotência; uma nota viva por operação e modelo; '
  + '"só os seus" pelo dono da operação.';
const LIST = 'F4-H1: notas da operação (todas as tentativas) e as vivas; "só os seus" pelo dono da operação.';

export const salesFiscalRouteAccess: RouteAccessFragment = {
  name: 'f4-venda-nota',
  routes: {
    'POST /api/sales/:saleId/fiscal-documents/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/sales/:saleId/fiscal-documents': deny([['fiscal', 'create']], ISSUE),
    'GET /api/sales/:saleId/fiscal-documents': deny([['fiscal', 'view']], LIST),
    'POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents': deny([['fiscal', 'create']], ISSUE),
    'GET /api/recurring-contracts/:id/cycles/:cycleId/fiscal-documents': deny([['fiscal', 'view']], LIST),
    'POST /api/pos/sales/:id/fiscal-documents/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/pos/sales/:id/fiscal-documents': deny([['fiscal', 'create']], ISSUE),
    'GET /api/pos/sales/:id/fiscal-documents': deny([['fiscal', 'view']], LIST),
  },
};
