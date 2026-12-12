import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M1: prestação de transporte (origem do CT-e, CT-e OS e CT-e Simplificado) e comprovante de entrega do CT-e.
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ver: fiscal: ver — "só os seus" (vendedor) filtra pelo DONO DA PRESTAÇÃO; prestação de outra pessoa → 404;
 *   - registrar: fiscal: criar, com idempotencyKey (mesma chave + mesmo corpo = a mesma prestação);
 *   - alterar: fiscal: editar; com CT-e vivo → 409 FISCAL_ORIGIN_LOCKED (o banco confere de novo);
 *   - comprovante de entrega (110180) e o seu cancelamento (110181): fiscal: editar, só em CT-e autorizado.
 * Emitir o CT-e é a rota da D4 (`POST /api/fiscal/v2/documents`, fiscal: criar, prévia + previewHash — regra 6).
 * Só a empresa da sessão (RLS); prestação ou nota de outra empresa → 404.
 */
const OWN = 'F4-M1 (R-F4-01): "só os seus" pelo dono da prestação; prestação de outra pessoa → 404.';
const PROOF = 'F4-M1 (REQ-F4-110): evento do CT-e pela porta do provedor; só CT-e/CT-e Simplificado autorizado; idempotencyKey 16–128.';

export const fiscalTransportRouteAccess: RouteAccessFragment = {
  name: 'f4-transporte',
  routes: {
    'POST /api/fiscal/v2/transport-services': deny([['fiscal', 'create']], 'F4-M1: prestação validada pelo MOC CT-e 4.00; idempotencyKey 16–128.'),
    'GET /api/fiscal/v2/transport-services': deny([['fiscal', 'view']], OWN),
    'GET /api/fiscal/v2/transport-services/:id': deny([['fiscal', 'view']], OWN),
    'PATCH /api/fiscal/v2/transport-services/:id': deny([['fiscal', 'edit']], 'F4-M1: prestação com CT-e vivo não muda (409 FISCAL_ORIGIN_LOCKED).'),
    'POST /api/fiscal/v2/documents/:id/delivery-proof': deny([['fiscal', 'edit']], PROOF),
    'POST /api/fiscal/v2/documents/:id/delivery-proof/cancel': deny([['fiscal', 'edit']], PROOF),
  },
};
