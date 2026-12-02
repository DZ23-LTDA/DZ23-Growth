import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C7: funil (CRM). Oportunidades no recurso `sales` (o mesmo das vendas): ver, criar, editar e
 * excluir pela ação do perfil ANTES do corpo; depois, o dono da oportunidade (usuário do vendedor,
 * senão quem criou) decide "só os seus": lista e total filtrados pelo dono; ler a de outro dono →
 * 404; mexer na de outro dono → 403 ACCESS_OWN_ONLY. Funis e etapas: ler com `sales.view`, gravar
 * com `settings.edit` (configuração da empresa). Perfil vazio: 403 em toda rota.
 */
const OWN = 'F2-C7: depois da ação, confere o dono da oportunidade ("só os seus": de outro dono → 403 ACCESS_OWN_ONLY; ler → 404).';
const SETTINGS = 'F2-C7: funis e etapas são configuração da empresa (settings.edit).';

export const crmRouteAccess: RouteAccessFragment = {
  name: 'f2-funil',
  routes: {
    'GET /api/crm/pipelines': deny([['sales', 'view']], 'F2-C7: o funil padrão (5 etapas) nasce na primeira leitura da empresa.'),
    'POST /api/crm/pipelines': deny([['settings', 'edit']], SETTINGS),
    'PATCH /api/crm/pipelines/:id': deny([['settings', 'edit']], SETTINGS),
    'DELETE /api/crm/pipelines/:id': deny([['settings', 'edit']], `${SETTINGS} O padrão e o funil com oportunidades não saem (409).`),
    'POST /api/crm/pipelines/:id/reorder-stages': deny([['settings', 'edit']], SETTINGS),
    'POST /api/crm/stages': deny([['settings', 'edit']], SETTINGS),
    'PATCH /api/crm/stages/:id': deny([['settings', 'edit']], SETTINGS),
    'DELETE /api/crm/stages/:id': deny([['settings', 'edit']], `${SETTINGS} Etapa com oportunidades → 409 STAGE_NOT_EMPTY.`),
    'GET /api/crm/opportunities': deny([['sales', 'view']], 'F2-C7: perfil com "só os seus" em vendas vê só as oportunidades dele (lista e total).'),
    'GET /api/crm/opportunities/:id': deny([['sales', 'view']], OWN),
    'POST /api/crm/opportunities': deny([['sales', 'create']], 'F2-C7: com vendedor vinculado a um usuário, o dono passa a ser esse usuário (precisa poder criar para ele).'),
    'PATCH /api/crm/opportunities/:id': deny([['sales', 'edit']], OWN),
    'DELETE /api/crm/opportunities/:id': deny([['sales', 'delete']], OWN),
    'POST /api/crm/opportunities/:id/move': deny([['sales', 'edit']], OWN),
    'POST /api/crm/opportunities/:id/quote': deny([['sales', 'create']], `${OWN} O orçamento sai pela API de vendas (C4), com as mesmas regras de desconto e dono.`),
    'POST /api/crm/opportunities/:id/win': deny([['sales', 'edit']], OWN),
    'POST /api/crm/opportunities/:id/lose': deny([['sales', 'edit']], OWN),
  },
};
