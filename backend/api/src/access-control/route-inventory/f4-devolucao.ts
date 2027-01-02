import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-E4: devolução e nota complementar (NF-e finalidade 4 e 2) referenciando a nota original. Tudo decide pelo perfil ANTES do
 * corpo (preValidation): devolver e complementar EMITEM nota (`fiscal: criar`, regra 6: prévia + previewHash + chave); ver as
 * devoluções e o saldo é `fiscal: ver`; a devolução de nota recebida também exige `notas recebidas: ver`. "Só os seus" pelo
 * dono da operação de origem da nota original (nota de outra pessoa → 404). Só a empresa da sessão (RLS).
 */
const ISSUE = 'F4-E4 (regra 6): devolver/complementar emite NF-e nova só com prévia + previewHash + idempotencyKey, pela emissão da D4.';
const PREVIEW = 'F4-E4: prévia (impostos da C5, saldo por item, regra de operação, capacidade do emissor e previewHash).';

export const fiscalReturnRouteAccess: RouteAccessFragment = {
  name: 'f4-devolucao',
  routes: {
    'GET /api/fiscal/v2/documents/:id/returns': deny([['fiscal', 'view']], 'F4-E4: devoluções e complementares da nota e o saldo por item.'),
    'POST /api/fiscal/v2/documents/:id/returns/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/fiscal/v2/documents/:id/returns': deny([['fiscal', 'create']], ISSUE),
    'POST /api/fiscal/v2/documents/:id/complementary/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/fiscal/v2/documents/:id/complementary': deny([['fiscal', 'create']], ISSUE),
    'POST /api/fiscal/v2/returns/:id/preview': deny([['fiscal', 'create']], PREVIEW),
    'POST /api/fiscal/v2/returns/:id/issue': deny([['fiscal', 'create']], ISSUE),
    'POST /api/fiscal/v2/returns/:id/cancel': deny([['fiscal', 'delete']], 'R27: desfazer a devolução guardada estorna dinheiro e mercadoria, como cancelar a nota dela.'),
    'POST /api/fiscal/v2/received/:id/returns/preview': deny([['fiscal', 'create'], ['fiscal_received', 'view']], PREVIEW),
    'POST /api/fiscal/v2/received/:id/returns': deny([['fiscal', 'create'], ['fiscal_received', 'view']], ISSUE),
  },
};
