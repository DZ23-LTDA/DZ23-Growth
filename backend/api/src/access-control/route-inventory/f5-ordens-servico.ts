import { byRecord, deny, filter } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-E1: ordem de serviço. Tudo decide pelo perfil ANTES do corpo (preValidation): sessão → empresa → RBAC →
 * `service_orders` (A1: ver; criar abre; editar executa — checklist, fotos, aceite; excluir cancela; aprovar fatura, E4).
 * "Só os seus" = OS em que a pessoa é o técnico OU o vendedor (técnico: ver/editar; vendedor: ver/criar). OS alheia, de
 * outra empresa ou inexistente → o MESMO 404, antes de qualquer erro de estado. Mudar a regra de aceite e criar modelo de
 * checklist são da empresa inteira: "só os seus" recebe 403 ACCESS_OWN_ONLY (F5-H2). Ler a regra de aceite e os modelos de checklist
 * é cadastro de trabalho: o técnico "só os seus" sabe se colhe o aceite e responde o checklist da OS dele (sem valor nem dado de pessoa).
 */
const OWN = 'F5-E1: "só os seus" pelo técnico OU vendedor da OS; alheia, de outra empresa ou inexistente → o mesmo 404 (antes de estado/versão).';

export const serviceOrdersRouteAccess: RouteAccessFragment = {
  name: 'f5-ordens-servico',
  routes: {
    'GET /api/service-orders': filter([['service_orders', 'view']], 'F5-E1: lista com contadores por estado; "só os seus" vê só as OS em que é técnico ou vendedor.'),
    'POST /api/service-orders': deny([['service_orders', 'create']], 'F5-E1: abre a OS numerada (OS-000001), idempotente (idempotencyKey 16–128); "só os seus" abre só OS sua.'),
    'GET /api/service-orders/settings': deny([['service_orders', 'view']], 'F5-E1: regra da empresa (exige aceite para concluir); F5-H2: cadastro de trabalho, visível também a quem só vê as suas OS.'),
    'PUT /api/service-orders/settings': deny([['settings', 'edit']], 'F5-E1: muda a regra de aceite da empresa (vale para as OS abertas depois); F5-H2: "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'GET /api/service-orders/checklist-templates': deny([['service_orders', 'view']], 'F5-E1: modelos de checklist da empresa (F5-H2: cadastro de trabalho, visível também a quem só vê as suas OS).'),
    'POST /api/service-orders/checklist-templates': deny([['service_orders', 'edit']], 'F5-E1: cria modelo de checklist (cadastro da empresa: "só os seus" → 403 ACCESS_OWN_ONLY).'),
    'PATCH /api/service-orders/checklist-templates/:id': deny([['service_orders', 'edit']], 'FIX-O11C: edita, reordena itens, desativa ou reativa o modelo de checklist (cadastro da empresa: "só os seus" → 403 ACCESS_OWN_ONLY).'),
    'GET /api/service-orders/technicians': deny([['service_orders', 'view']], 'FIX-O7: técnicos para o formulário da OS — membros ativos da empresa, só id e nome (sem e-mail); cadastro de trabalho, visível também a quem só vê as suas OS.'),
    'GET /api/service-orders/:id': byRecord([['service_orders', 'view']], OWN),
    'PATCH /api/service-orders/:id': byRecord([['service_orders', 'edit']], `${OWN} Edita só até a execução, com expectedVersion.`),
    'GET /api/service-orders/:id/events': byRecord([['service_orders', 'view']], OWN),
    'POST /api/service-orders/:id/transition': byRecord([['service_orders', 'edit']], `${OWN} Agendar, executar, aguardar aceite, concluir, voltar para execução (motivo); cancelar e faturar não.`),
    'POST /api/service-orders/:id/cancel': byRecord([['service_orders', 'delete']], `${OWN} Cancela com motivo.`),
    'PUT /api/service-orders/:id/checklist': byRecord([['service_orders', 'edit']], `${OWN} Respostas do checklist só até a execução.`),
    'POST /api/service-orders/:id/photos': byRecord([['service_orders', 'edit']], `${OWN} Foto JPEG/PNG/WebP até 10 MiB conferida pelo conteúdo; classe de guarda ordem_servico.`),
    'DELETE /api/service-orders/:id/photos/:attachmentId': byRecord([['service_orders', 'edit']], `${OWN} Foto sob guarda → 409 DOCUMENT_UNDER_LEGAL_RETENTION.`),
    'GET /api/service-orders/:id/attachments/:attachmentId/download': byRecord([['service_orders', 'view']], `${OWN} Link assinado curto (até 900 s).`),
    'GET /api/service-orders/:id/acceptance-preview': byRecord([['service_orders', 'view']], `${OWN} Resumo e SHA-256 do conteúdo para o aceite.`),
    'POST /api/service-orders/:id/acceptance': byRecord([['service_orders', 'edit']], `${OWN} Aceite com o hash do resumo; mudou → 409 SERVICE_ORDER_CONTENT_CHANGED.`),
  },
};
