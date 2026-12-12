import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-M3: manifesto (origem do MDF-e), eventos do MDF-e da M3 (encerramento 110112, inclusão de condutor 110114 e inclusão
 * de DF-e 110115) e
 * frota (veículos e condutores). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403.
 *   - manifesto: fiscal: ver/criar/editar — "só os seus" (vendedor) filtra pelo DONO DO MANIFESTO; de outra pessoa → 404;
 *   - eventos do MDF-e: fiscal: editar, com prévia + previewHash + idempotencyKey (regra 6), só em MDF-e autorizado;
 *   - frota: ler é fiscal: ver (CPF só mascarado); cadastrar e alterar é fiscal_setup: editar.
 * Emitir o MDF-e é a rota da D4 (`POST /api/fiscal/v2/documents`, origem 'manifesto'); cancelar é a da E1.
 * Só a empresa da sessão (RLS); manifesto, nota, veículo ou condutor de outra empresa → 404.
 */
const OWN = 'F4-M3 (R-F4-01): "só os seus" pelo dono do manifesto; manifesto de outra pessoa → 404.';
const EVENT = 'F4-M3 (REQ-F4-109): evento do MDF-e pela porta do provedor; só MDF-e autorizado; prévia + previewHash; idempotencyKey 16–128.';
const FLEET_READ = 'F4-M3: frota para o manifesto; CPF do condutor só mascarado.';
const FLEET_WRITE = 'F4-M3: cadastro da frota (PL MDF-e 3.00b, Anexo I F89/F100); idempotencyKey 16–128.';

export const fiscalManifestRouteAccess: RouteAccessFragment = {
  name: 'f4-manifestos',
  routes: {
    'POST /api/fiscal/v2/manifests': deny([['fiscal', 'create']], 'F4-M3: manifesto validado pelo MOC MDF-e 3.00b; idempotencyKey 16–128.'),
    'GET /api/fiscal/v2/manifests': deny([['fiscal', 'view']], OWN),
    'GET /api/fiscal/v2/manifests/open-alerts': deny([['fiscal', 'view']], 'F4-M3: alertas de manifesto aberto (um por MDF-e por dia).'),
    'GET /api/fiscal/v2/manifests/:id': deny([['fiscal', 'view']], OWN),
    'PATCH /api/fiscal/v2/manifests/:id': deny([['fiscal', 'edit']], 'F4-M3: manifesto com MDF-e vivo não muda (409 FISCAL_ORIGIN_LOCKED).'),
    'POST /api/fiscal/v2/manifests/:id/preview': deny([['fiscal', 'create']], 'F4-M3: prévia da emissão do MDF-e (sem tributo); devolve o previewHash.'),
    'GET /api/fiscal/v2/documents/:id/mdfe': deny([['fiscal', 'view']], 'F4-M3: situação do encerramento e condutores incluídos (CPF mascarado).'),
    'POST /api/fiscal/v2/documents/:id/mdfe/close/preview': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/documents/:id/mdfe/close': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/documents/:id/mdfe/drivers/preview': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/documents/:id/mdfe/drivers': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/documents/:id/mdfe/documents/preview': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/documents/:id/mdfe/documents': deny([['fiscal', 'edit']], EVENT),
    'POST /api/fiscal/v2/fleet/vehicles': deny([['fiscal_setup', 'edit']], FLEET_WRITE),
    'GET /api/fiscal/v2/fleet/vehicles': deny([['fiscal', 'view']], FLEET_READ),
    'GET /api/fiscal/v2/fleet/vehicles/:id': deny([['fiscal', 'view']], FLEET_READ),
    'PATCH /api/fiscal/v2/fleet/vehicles/:id': deny([['fiscal_setup', 'edit']], FLEET_WRITE),
    'POST /api/fiscal/v2/fleet/drivers': deny([['fiscal_setup', 'edit']], FLEET_WRITE),
    'GET /api/fiscal/v2/fleet/drivers': deny([['fiscal', 'view']], FLEET_READ),
    'GET /api/fiscal/v2/fleet/drivers/:id': deny([['fiscal', 'view']], FLEET_READ),
    'PATCH /api/fiscal/v2/fleet/drivers/:id': deny([['fiscal_setup', 'edit']], FLEET_WRITE),
  },
};
