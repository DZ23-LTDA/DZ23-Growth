import { byRecord, deny, filter, reason } from './route-inventory/builders.js';
import { ROUTE_ACCESS_FRAGMENTS, mergeRouteAccessFragments } from './route-inventory/index.js';
import { WORKSPACE_ACCESS_RESOURCE_MAP } from './workspace-resource-map.js';
import { workspaceRecordResources } from '../workspace-records/workspace-records.types.js';
import { isF3MovedWorkspaceResource, isMovedWorkspaceResource } from '../workspace-records/moved-resources.js';

import type { RouteAccessCheck, RouteAccessDecision } from './route-inventory/builders.js';
import type { ActiveWorkspaceRecordResource } from './workspace-resource-map.js';
import type { AccessAction } from './access.types.js';

/**
 * F1-FIX14: inventário de TODAS as rotas registradas na API (menos HEAD/OPTIONS) e de como cada uma
 * decide quem pode o quê. `route-access-inventory.test.ts` falha quando:
 *   - uma rota nova é registrada sem entrada aqui (toda rota nasce exigindo uma decisão explícita);
 *   - uma entrada aqui não corresponde a rota registrada (inventário velho);
 *   - uma rota marcada `profile` com `probe: 'deny'` NÃO devolve 403 do perfil a um usuário com
 *     papel de gerente e perfil vazio (sem nenhuma concessão), ou uma `filter` devolve dado.
 *
 * Tipos de decisão:
 *   - `profile`: decide pelo perfil de acesso da empresa da sessão (requireAccess, decideAccess,
 *     filterByAccess…). `checks` documenta recurso e ação (para rota "uma das" / "pelo registro",
 *     o comentário explica). `probe` diz o que um perfil vazio recebe: `deny` = 403 ACCESS_*;
 *     `filter` = lista vazia/sem itens (sem 403 geral); `record` = depende do registro (403/404).
 *   - `public`: sem sessão (saúde, login, convite por token, webhook assinado, página pública).
 *   - `self`: só dados do próprio usuário (perfil, sessões, chaves de acesso, 2FA, push, LGPD).
 *   - `platform`: painel da plataforma (RBAC `platform:*`), não é dado de uma empresa.
 *   - `internal`: rede interna/serviço com token próprio; não é chamada pelo navegador.
 *   - `api-key`: chave de API da empresa (sem usuário; escopo da chave).
 *   - `member`: todo membro ativo da empresa; `reason` diz por que não é dado de negócio.
 *   - `role`: guarda por papel (dono/administrador) ou RBAC de cobrança, não pelo perfil; `reason`.
 */
export type { RouteAccessCheck, RouteAccessDecision } from './route-inventory/builders.js';

const SELF = 'Só a conta do próprio usuário (nada da empresa).';
const PLATFORM = 'Painel da plataforma: RBAC platform:read/admin (sessão forte), fora do perfil de uma empresa.';
const INTERNAL = 'Rota interna (rede interna/token de serviço); o navegador não a alcança.';
const SIGNED_WEBHOOK = 'Webhook do provedor: sem sessão, autenticado por assinatura/segredo do provedor.';
const PUBLIC_AUTH = 'Entrada sem sessão (login, cadastro, recuperação, convite por token): não há perfil ainda.';
const LOOKUP = 'Consulta de dado público (CEP, CNPJ, feriados, código de barras): nada da empresa.';
const INTEGRATION_ADMIN = 'Só dono/administrador (requireIntegrationScope: papel da empresa ou do inquilino) gravam; não lê registro de negócio.';
const WHATSAPP_ADMIN = 'Conexão do canal: só dono/administrador (papel), em whatsapp-connection.handlers; não lê registro de negócio.';
const BILLING = 'Assinatura da empresa: RBAC billing:manage (dono), não o perfil.';
/** F2-I3: rota de recurso que saiu de workspace_records (410 RESOURCE_MOVED para qualquer perfil). */
const MOVED_RESOURCE = 'F2: recurso movido; responde 410 sem dado';
/** F3-C5: o financeiro antigo de workspace_records (títulos, categorias, centros de custo): 410 para qualquer perfil. */
const F3_MOVED_RESOURCE = 'F3: recurso movido; responde 410 sem dado';

/** Rotas de registro de workspace (`/api/<recurso>` e `/api/<recurso>/:id`), geradas do mapa da C2. */
function workspaceRecordRoutes(): Record<string, RouteAccessDecision> {
  const routes: Record<string, RouteAccessDecision> = {};
  for (const resource of workspaceRecordResources) {
    // F2-I3: recurso movido (contacts, products, deals, contracts, pos-quotes, pos-commission-rules,
    // pos-commissions): toda rota genérica responde 410 RESOURCE_MOVED para qualquer perfil, sem dado.
    // F3-C5: o mesmo para o financeiro antigo (finance, finance-categories, finance-cost-centers); as rotas
    // novas (/api/finance/titles, /api/finance/categories…) têm decisão própria nos fragmentos f3-*.
    if (isMovedWorkspaceResource(resource) || isF3MovedWorkspaceResource(resource)) {
      const movedBase = `/api/${resource}`;
      const text = isF3MovedWorkspaceResource(resource) ? F3_MOVED_RESOURCE : MOVED_RESOURCE;
      for (const route of [`GET ${movedBase}`, `GET ${movedBase}/:id`, `POST ${movedBase}`, `PATCH ${movedBase}/:id`, `DELETE ${movedBase}/:id`]) {
        routes[route] = reason('member', text);
      }
      continue;
    }
    if (resource.startsWith('pos-')) continue;
    const base = `/api/${resource}`;
    const detail = `${base}/:id`;
    const checksFor = (action: AccessAction): RouteAccessCheck[] => targetsOf(resource, action);
    if (resource === 'companies') {
      routes[`GET ${base}`] = reason('member', 'Empresas do inquilino que o usuário pode abrir (troca de empresa); só nome e situação.');
      routes[`GET ${detail}`] = reason('member', 'Dados cadastrais da empresa da sessão (nome, situação), lidos pelo cabeçalho de toda tela.');
      routes[`GET ${detail}/settings`] = reason('member', 'Configuração da empresa lida pelas telas para montar formulários (regime, filial); não é registro de negócio.');
      routes[`PATCH ${detail}/settings`] = deny([['settings', 'edit']], 'F1-FIX14');
      routes[`PATCH ${detail}`] = deny([['settings', 'edit']], 'F1-FIX14');
      routes[`POST ${base}`] = deny(checksFor('create'));
      routes[`DELETE ${detail}`] = deny(checksFor('delete'));
      continue;
    }
    if (resource === 'users') {
      routes[`GET ${base}`] = reason('member', 'Diretório de membros da empresa (nome, e-mail, papel) para atribuir responsável em tarefas, agenda e conversas.');
      routes[`GET ${detail}`] = reason('member', 'Ficha de um membro da empresa (mesmo dado do diretório).');
      routes[`POST ${base}/invitations`] = reason('role', 'DEC-64: só dono/administrador convida, nunca para papel acima do próprio (papel do vínculo, não o perfil).');
      routes[`PATCH ${detail}/membership`] = reason('role', 'DEC-64: só dono/administrador troca papel/situação, nunca de igual ou acima; empresa não fica sem administrador.');
      routes[`POST ${base}`] = deny(checksFor('create'));
      routes[`PATCH ${detail}`] = deny(checksFor('edit'));
      routes[`DELETE ${detail}`] = deny(checksFor('delete'));
      continue;
    }
    routes[`GET ${base}`] = resource === 'modules'
      ? reason('member', 'F1-FIX11: estado ligado/desligado de cada módulo (o menu se monta com isso); configurações só com settings.')
      : deny(checksFor('view'), 'lista filtrada por registro (só os seus, escopo)');
    routes[`GET ${detail}`] = byRecord(checksFor('view'), 'requireWorkspaceAccess(view, registro): sem o registro, 404');
    routes[`POST ${base}`] = deny(checksFor('create'));
    routes[`PATCH ${detail}`] = deny(checksFor('edit'));
    routes[`DELETE ${detail}`] = deny(checksFor('delete'));
  }
  return routes;
}

function targetsOf(resource: ActiveWorkspaceRecordResource, action: AccessAction): RouteAccessCheck[] {
  return [[WORKSPACE_ACCESS_RESOURCE_MAP[resource], action]];
}

const INBOX_ROUTES: Record<string, RouteAccessDecision> = {
  'GET /api/inbox/queues': deny([['inbox', 'view']], 'F1-FIX13'),
  'GET /api/inbox/channels/health': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/channels/:channel/ingest': deny([['inbox', 'create']], 'F1-FIX13'),
  'POST /api/inbox/outbox/run': deny([['inbox', 'create']], 'F1-FIX13'),
  'POST /api/inbox/queues': deny([['settings', 'edit']], 'F1-FIX13'),
  'PATCH /api/inbox/queues/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'DELETE /api/inbox/queues/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/inbox/teams': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/teams': deny([['settings', 'edit']], 'F1-FIX13'),
  'PATCH /api/inbox/teams/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'DELETE /api/inbox/teams/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/inbox/members': deny([['inbox', 'view']], 'F1-FIX13'),
  'PUT /api/inbox/members': deny([['settings', 'edit']], 'F1-FIX13'),
  'DELETE /api/inbox/members/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/inbox/queues/:id/business-hours': deny([['inbox', 'view']], 'F1-FIX13'),
  'PUT /api/inbox/queues/:id/business-hours': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/inbox/queues/:id/holidays': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/queues/:id/holidays': deny([['settings', 'edit']], 'F1-FIX13'),
  'PATCH /api/inbox/holidays/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'DELETE /api/inbox/holidays/:id': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/inbox/labels': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/labels': deny([['inbox', 'create']], 'F1-FIX13'),
  'PATCH /api/inbox/labels/:id': deny([['inbox', 'edit']], 'F1-FIX13; "só os seus" muda e apaga as que criou; as outras → 403 ACCESS_OWN_ONLY'),
  'DELETE /api/inbox/labels/:id': deny([['inbox', 'delete']], 'F1-FIX13; "só os seus" muda e apaga as que criou; as outras → 403 ACCESS_OWN_ONLY'),
  'GET /api/inbox/macros': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/macros': deny([['inbox', 'create']], 'F1-FIX13'),
  'PATCH /api/inbox/macros/:id': deny([['inbox', 'edit']], 'F1-FIX13; "só os seus" muda e apaga as que criou; as outras → 403 ACCESS_OWN_ONLY'),
  'DELETE /api/inbox/macros/:id': deny([['inbox', 'delete']], 'F1-FIX13; "só os seus" muda e apaga as que criou; as outras → 403 ACCESS_OWN_ONLY'),
  'GET /api/inbox/audit': deny([['inbox', 'view']], 'F1-FIX13'),
  'GET /api/inbox/conversations': deny([['inbox', 'view']], 'F1-FIX13; conversas atribuídas filtradas por "só os seus"'),
  'POST /api/inbox/conversations': deny([['inbox', 'create']], 'F1-FIX13'),
  'PATCH /api/inbox/conversations/:id': deny([['inbox', 'edit']], 'F1-FIX13'),
  'POST /api/inbox/conversations/:id/intelligence': deny([['inbox', 'view']], 'F1-FIX13'),
  'GET /api/inbox/quality': deny([['inbox', 'view']], 'F1-FIX13'),
  'POST /api/inbox/conversations/:id/surveys': deny([['inbox', 'edit']], 'F1-FIX13'),
  'POST /api/inbox/conversations/:id/messages': deny([['inbox', 'create']], 'F1-FIX13'),
  'POST /api/inbox/conversations/:id/messages/:messageId/resend': deny([['inbox', 'create']], 'F1-FIX13'),
};

const POS_ROUTES: Record<string, RouteAccessDecision> = {
  'GET /api/pos/register/current': deny([['pos', 'view']], 'F1-FIX13; FIX-F5-O0: só os seus → o caixa de outro operador volta como "não há caixa aberto" (null)'),
  'POST /api/pos/registers/open': deny([['pos', 'create']], 'F1-FIX13'),
  'POST /api/pos/registers/:id/close': deny([['pos', 'edit']], 'F1-FIX13; FIX-F5-O0: só os seus → só o próprio turno (403 ACCESS_OWN_ONLY)'),
  'POST /api/pos/registers/:id/reopen': deny([['pos', 'approve']], 'FIX-F5-O0 (ADR-0008 §2.2): reabrir turno = pos.approve'),
  'GET /api/pos/sales': filter([['pos', 'view']], 'canViewAllOf(pos): sem ver todo o PDV, lista vazia (F1-FIX3)'),
  'POST /api/pos/sales/finalize': deny([['pos', 'create']], 'F1-FIX13; FIX-F5-O0: só os seus → só no turno aberto pela pessoa (403 ACCESS_OWN_ONLY)'),
  'POST /api/pos/sales/:id/cancel': deny([['pos', 'delete']], 'FIX-F5-O0 (ADR-0008 §2.2): cancelar venda = pos.delete; só os seus → só vendas do próprio turno'),
  'GET /api/pos/cash-movements': filter([['pos', 'view']], 'canViewAllOf(pos): sem ver todo o PDV, lista vazia (F1-FIX3)'),
  'POST /api/pos/cash-movements': deny([['pos', 'create']], 'F1-FIX13; FIX-F5-O0: só os seus → só no turno aberto pela pessoa (403 ACCESS_OWN_ONLY)'),
  'GET /api/pos/integration-outbox/status': deny([['pos', 'view']], 'F1-FIX13; FIX-F5-O0: diagnóstico da empresa inteira — só os seus → 403 ACCESS_OWN_ONLY'),
  'GET /api/inventory/movements': deny([['inventory', 'view']], 'F1-FIX13'),
  'POST /api/inventory/movements': deny([['inventory', 'create']], 'F1-FIX13'),
  'GET /api/pos/advanced': filter([['pos', 'view'], ['sales', 'view']], 'cada lista (suspensas, orçamentos, devoluções, comissões, operadores) por filterByAccess'),
  'POST /api/pos/advanced/suspended': deny([['pos', 'create']], 'F1-FIX13'),
  'POST /api/pos/advanced/suspended/:id/resume': deny([['pos', 'edit']], 'F1-FIX13'),
  'DELETE /api/pos/advanced/suspended/:id': deny([['pos', 'delete']], 'F1-FIX13'),
  'POST /api/pos/advanced/quotes': deny([['sales', 'create']], 'F1-FIX13'),
  'PATCH /api/pos/advanced/quotes/:id': deny([['sales', 'edit']], 'F1-FIX13'),
  'DELETE /api/pos/advanced/quotes/:id': deny([['sales', 'delete']], 'F1-FIX13'),
  'POST /api/pos/advanced/returns': deny([['pos', 'create']], 'F1-FIX13'),
  'POST /api/pos/advanced/commission-rules': reason('member', MOVED_RESOURCE),
  'DELETE /api/pos/advanced/commission-rules/:id': reason('member', MOVED_RESOURCE),
  'POST /api/pos/advanced/commissions': deny([['pos', 'create']], 'F1-FIX13'),
  'POST /api/pos/advanced/commissions/:id/pay': reason('member', MOVED_RESOURCE),
  'POST /api/pos/advanced/operators': deny([['pos', 'create']], 'F1-FIX13'),
  'POST /api/pos/advanced/operators/verify': deny([['pos', 'view']], 'F1-FIX13'),
  'DELETE /api/pos/advanced/operators/:id': deny([['pos', 'delete']], 'F1-FIX13'),
  'POST /api/pos/advanced/audit': deny([['pos', 'create']], 'F1-FIX13'),
};

const DOCUMENTS_FISCAL_WHATSAPP: Record<string, RouteAccessDecision> = {
  'GET /api/storage/documents': deny([['documents', 'view']], 'F1-FIX13'),
  'POST /api/documents/uploads': deny([['documents', 'create']], 'F1-FIX13'),
  'POST /api/documents/uploads/:uploadSessionId/complete': deny([['documents', 'create']], 'F1-FIX13'),
  'POST /api/documents/uploads/:uploadSessionId/content': deny([['documents', 'create']], 'F1-FIX13'),
  'POST /api/documents/:documentId/download-url': deny([['documents', 'view']], 'F1-FIX13'),
  'DELETE /api/documents/:documentId/file': deny([['documents', 'delete']], 'F1-FIX13'),
  'POST /api/documents/:documentId/share': deny([['documents', 'edit']], 'F1-FIX13'),
  'DELETE /api/documents/shares/:shareId': deny([['documents', 'edit']], 'F1-FIX13'),
  'POST /api/public/documents/share-access': reason('public', 'Link público de compartilhamento: token próprio, criado por quem tem documents.edit.'),
  'GET /api/fiscal/readiness': deny([['fiscal', 'view']], 'F1-FIX13'),
  'POST /api/fiscal/certificate': deny([['settings', 'edit']], 'F1-FIX13'),
  'POST /api/fiscal/imports/received-nfe': deny([['fiscal', 'create']], 'F1-FIX13'),
  'GET /api/fiscal/documents': deny([['fiscal', 'view']], 'F1-FIX13'),
  'POST /api/fiscal/documents': deny([['fiscal', 'create']], 'F1-FIX13'),
  'POST /api/fiscal/documents/reconcile': deny([['fiscal', 'edit']], 'F1-FIX13'),
  'GET /api/fiscal/documents/:id': deny([['fiscal', 'view']], 'F1-FIX13'),
  'GET /api/fiscal/documents/:id/artifacts/:kind': deny([['fiscal', 'view']], 'F1-FIX13'),
  'POST /api/fiscal/documents/:id/refresh': deny([['fiscal', 'edit']], 'F1-FIX13'),
  'POST /api/fiscal/documents/:id/cancel': deny([['fiscal', 'edit']], 'F1-FIX13'),
  'POST /api/whatsapp/test-message': deny([['inbox', 'create']], 'F1-FIX13'),
  'GET /api/whatsapp/channel-preference': reason('member', 'Qual canal de WhatsApp a empresa usa (oficial ou QR); sem mensagem nem contato.'),
  'PUT /api/whatsapp/channel-preference': deny([['settings', 'edit']], 'F1-FIX13'),
  'GET /api/whatsapp/status': reason('member', 'Estado da conexão do WhatsApp (conectado/desconectado) para o aviso de saúde; sem mensagem nem contato.'),
  'POST /api/whatsapp/evolution/connect': reason('role', WHATSAPP_ADMIN),
  'GET /api/whatsapp/evolution/connection-state': reason('role', WHATSAPP_ADMIN),
  'POST /api/whatsapp/evolution/activate': reason('role', WHATSAPP_ADMIN),
  'POST /api/whatsapp/meta/activate': reason('role', WHATSAPP_ADMIN),
  'DELETE /api/whatsapp/meta/connection': reason('role', WHATSAPP_ADMIN),
  'POST /api/whatsapp/evolution/disconnect': reason('role', WHATSAPP_ADMIN),
  'DELETE /api/whatsapp/evolution/instance': reason('role', WHATSAPP_ADMIN),
};

/** F1-FIX14: as rotas que esta correção passou a decidir pelo perfil. */
const FIX14_ROUTES: Record<string, RouteAccessDecision> = {
  'GET /api/automation/templates': deny([['settings', 'view']], 'F1-FIX14'),
  'POST /api/automation/templates/:templateKey/install': deny([['settings', 'edit']], 'F1-FIX14'),
  'GET /api/automation/rules': deny([['settings', 'view']], 'F1-FIX14'),
  'POST /api/automation/rules': deny([['settings', 'edit']], 'F1-FIX14'),
  'PATCH /api/automation/rules/:id': deny([['settings', 'edit']], 'F1-FIX14'),
  'DELETE /api/automation/rules/:id': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/automation/rules/:id/test': deny([['settings', 'edit']], 'F1-FIX14'),
  'GET /api/automation/runs': deny([['settings', 'view']], 'F1-FIX14'),
  'POST /api/automation/events': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/agents/:agentId/test': deny([['sofia', 'edit']], 'F1-FIX14'),
  'GET /api/agent-tools/registry': deny([['sofia', 'view']], 'F1-FIX14'),
  'GET /api/agents/:agentId/tools': deny([['sofia', 'view']], 'F1-FIX14'),
  'PUT /api/agents/:agentId/tools/:toolName': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/agents/:agentId/tools/:toolName/execute': deny([['sofia', 'create']], 'F1-FIX14; e a ação do recurso que a ferramenta toca (accessTarget da ferramenta)'),
  'GET /api/agent-tool-operations': deny([['sofia', 'view']], 'F1-FIX14; cada operação só com view no recurso da ferramenta'),
  'POST /api/agent-tool-operations/:operationId/approve': deny([['sofia', 'approve']], 'F1-FIX14; e o recurso da ferramenta da operação'),
  'POST /api/agent-tool-operations/:operationId/cancel': deny([['sofia', 'approve']], 'F1-FIX14; e o recurso da ferramenta da operação'),
  'POST /api/agent-tool-operations/:operationId/resume': deny([['sofia', 'approve']], 'F1-FIX14; e o recurso da ferramenta da operação'),
  'GET /api/agent-tool-limits': deny([['sofia', 'view']], 'F1-FIX14'),
  'PUT /api/agent-tool-limits': deny([['settings', 'edit']], 'F1-FIX14'),
  'PUT /api/agent-tool-kill-switch': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/sofia/chat': deny([['sofia', 'view']], 'F1-FIX14; contexto = acesso de atendimento da Sofia ∩ perfil'),
  'POST /api/knowledge/:id/train': deny([['sofia', 'edit']], 'F1-FIX14; antes do módulo e do registro'),
  'POST /api/assets/upload-requests': deny([['settings', 'edit'], ['inbox', 'create']], 'F1-FIX14; logo/implantação = settings.edit, anexo = inbox.create'),
  'POST /api/assets/:id/complete': byRecord([['settings', 'edit'], ['inbox', 'create']], 'F1-FIX14; pelo uso do arquivo gravado'),
  'POST /api/assets/:id/content': byRecord([['settings', 'edit'], ['inbox', 'create']], 'F1-FIX14; pelo uso do arquivo gravado'),
  'GET /api/assets/:id/download-url': byRecord([['inbox', 'view'], ['settings', 'view']], 'F1-FIX14; logo: todo membro; anexo: inbox.view; implantação: settings.view'),
  'DELETE /api/assets/:id': byRecord([['settings', 'edit'], ['inbox', 'delete']], 'F1-FIX14; pelo uso do arquivo gravado'),
  'GET /api/operational-intelligence/timeline': filter([], 'F1-FIX14; item a item pelo recurso de cada evento (registro, documento, conversa, ação da Sofia)'),
  'GET /api/operational-intelligence/next-best-actions': filter([], 'F1-FIX14; cada contagem só com o que o perfil vê'),
  'PUT /api/branding': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/business-units': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/observability/incidents': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/observability/incidents/:id/resolve': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/observability/integrations': deny([['settings', 'edit']], 'F1-FIX14'),
  'PATCH /api/observability/integrations/:id': deny([['settings', 'edit']], 'F1-FIX14'),
  'DELETE /api/observability/integrations/:id': deny([['settings', 'edit']], 'F1-FIX14'),
  'POST /api/observability/sofia/evaluations': deny([['inbox', 'view']], 'F1-FIX14; avaliar a resposta da Sofia na conversa'),
  'GET /api/integrations/google/calendar/events': deny([['calendar', 'view']], 'F1-FIX14; agenda do Google da empresa'),
  'POST /api/integrations/google/calendar/events': deny([['calendar', 'create']], 'F1-FIX14; e dono/administrador (requireIntegrationScope)'),
};

const OTHER_PROFILE_ROUTES: Record<string, RouteAccessDecision> = {
  'GET /api/access/profiles': deny([['users', 'edit']], 'F1-C4'),
  'POST /api/access/profiles': deny([['users', 'edit']], 'F1-C4'),
  'PUT /api/access/profiles/:id': deny([['users', 'edit']], 'F1-C4'),
  'DELETE /api/access/profiles/:id': deny([['users', 'edit']], 'F1-C4'),
  'PUT /api/access/members/:userId': deny([['users', 'edit']], 'F1-C4'),
  'GET /api/audit': deny([['audit', 'view']], 'F1-D2'),
  'GET /api/audit/export.csv': deny([['audit', 'view']], 'F1-D2'),
  'GET /api/audit/records/:resource/:recordId': byRecord([['audit', 'view']], 'F1-D3: view no registro OU audit.view'),
  'GET /api/dashboard/summary': filter([['reports', 'view']], 'dashboardAccessForProfile: cada indicador só com o recurso visível'),
  'GET /api/dashboard/insight': filter([['reports', 'view']], 'dashboardAccessForProfile: o texto sai só dos indicadores visíveis'),
  'GET /api/search': filter([['customers', 'view']], 'F1-G1: cada resultado pelo recurso do registro'),
  'GET /api/developer/api-keys': filter([['settings', 'view']], 'canViewAllOf(settings): sem, lista vazia'),
  'POST /api/developer/api-keys': deny([['settings', 'edit']], 'F1-FIX7'),
  'PATCH /api/developer/api-keys/:id': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/api-keys/:id/toggle': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/api-keys/:id/rotate': deny([['settings', 'edit']], 'F1-FIX7'),
  'DELETE /api/developer/api-keys/:id': deny([['settings', 'edit']], 'F1-FIX7'),
  'GET /api/developer/webhooks': filter([['settings', 'view']], 'filterByAccess(modules→settings)'),
  'GET /api/developer/logs': filter([['settings', 'view']], 'filterByAccess(modules→settings)'),
  'DELETE /api/developer/logs': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/webhooks': deny([['settings', 'edit']], 'F1-FIX7'),
  'PATCH /api/developer/webhooks/:id': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/webhooks/:id/toggle': deny([['settings', 'edit']], 'F1-FIX7'),
  'DELETE /api/developer/webhooks/:id': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/webhooks/:id/test': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/developer/events/dispatch': deny([['settings', 'edit']], 'F1-FIX7'),
  'POST /api/onboarding/missions/:id/dismiss': deny([['settings', 'edit']], 'F1-FIX4'),
  'POST /api/onboarding/missions/:id/restore': deny([['settings', 'edit']], 'F1-FIX4'),
  'POST /api/demo-data': deny([['settings', 'edit']], 'F1-F3'),
  'DELETE /api/demo-data': deny([['settings', 'edit']], 'F1-F3'),
  'POST /api/tasks/bulk': deny([['tasks', 'edit']], 'cada tarefa por requireWorkspaceAccess(edit/delete)'),
};

const NOT_PROFILE_ROUTES: Record<string, RouteAccessDecision> = {
  // Sistema e sem sessão.
  'GET /api/health': reason('public', 'Saúde do serviço.'),
  'GET /api/live': reason('public', 'Liveness do serviço.'),
  'GET /api/ready': reason('public', 'Readiness do serviço.'),
  'GET /api/version': reason('public', 'Versão do serviço.'),
  'POST /api/public/web-vitals': reason('public', 'Métrica de desempenho do navegador, sem dado da empresa.'),
  'POST /api/public/marketing/sofia': reason('public', 'Sofia comercial do site: só o texto de venda do DZ23, sem dado de empresa.'),
  'GET /api/billing/plans': reason('public', 'Tabela pública de planos.'),
  'POST /api/billing/checkout/public-session': reason('public', 'Contratação pelo site (antes de existir empresa).'),
  'POST /api/webhooks/stripe': reason('public', SIGNED_WEBHOOK),
  'POST /api/webhooks/stripe/connect': reason('public', SIGNED_WEBHOOK),
  'GET /api/webhooks/meta/whatsapp': reason('public', SIGNED_WEBHOOK),
  'POST /api/webhooks/meta/whatsapp': reason('public', SIGNED_WEBHOOK),
  'GET /api/webhooks/integrations/meta/whatsapp/:connectionId': reason('public', SIGNED_WEBHOOK),
  'POST /api/webhooks/integrations/meta/whatsapp/:connectionId': reason('public', SIGNED_WEBHOOK),
  'POST /api/webhooks/evolution/whatsapp': reason('public', SIGNED_WEBHOOK),
  'POST /api/auth/login': reason('public', PUBLIC_AUTH),
  'POST /api/auth/login/totp': reason('public', PUBLIC_AUTH),
  'POST /api/auth/register': reason('public', PUBLIC_AUTH),
  'POST /api/auth/refresh': reason('public', PUBLIC_AUTH),
  'POST /api/auth/google': reason('public', PUBLIC_AUTH),
  'GET /api/auth/google/config': reason('public', PUBLIC_AUTH),
  'POST /api/auth/password/reset/request': reason('public', PUBLIC_AUTH),
  'POST /api/auth/password/reset/confirm': reason('public', PUBLIC_AUTH),
  'GET /api/auth/invitations/:token/preview': reason('public', PUBLIC_AUTH),
  'POST /api/auth/invitations/:token/accept': reason('public', PUBLIC_AUTH),
  'GET /api/claims/:token/preview': reason('public', PUBLIC_AUTH),
  'POST /api/claims/:token/accept': reason('public', PUBLIC_AUTH),
  'POST /api/auth/passkeys/authentication/options': reason('public', PUBLIC_AUTH),
  'POST /api/auth/passkeys/authentication/verify': reason('public', PUBLIC_AUTH),
  // Conta do próprio usuário.
  'POST /api/auth/logout': reason('self', SELF),
  'GET /api/auth/me': reason('self', 'Sessão e acesso efetivo do próprio usuário (o /me devolve o perfil, não a matriz).'),
  'POST /api/auth/session/company': reason('self', 'Troca a empresa da própria sessão (só empresas do vínculo).'),
  'GET /api/auth/security-events': reason('self', SELF),
  'GET /api/auth/sessions': reason('self', SELF),
  'PATCH /api/auth/sessions/:sessionId': reason('self', SELF),
  'DELETE /api/auth/sessions/:sessionId': reason('self', SELF),
  'POST /api/auth/sessions/revoke-others': reason('self', SELF),
  'POST /api/auth/password/change': reason('self', SELF),
  'GET /api/auth/passkeys': reason('self', SELF),
  'DELETE /api/auth/passkeys/:id': reason('self', SELF),
  'POST /api/auth/passkeys/registration/options': reason('self', SELF),
  'POST /api/auth/passkeys/registration/verify': reason('self', SELF),
  'POST /api/auth/passkeys/step-up/options': reason('self', SELF),
  'POST /api/auth/passkeys/step-up/verify': reason('self', SELF),
  'GET /api/auth/totp/status': reason('self', SELF),
  'POST /api/auth/totp/setup': reason('self', SELF),
  'POST /api/auth/totp/confirm': reason('self', SELF),
  'POST /api/auth/totp/disable': reason('self', SELF),
  'GET /api/profile': reason('self', SELF),
  'PATCH /api/profile': reason('self', SELF),
  'GET /api/push/config': reason('self', 'Chave pública de notificação do navegador.'),
  'POST /api/push/subscriptions': reason('self', 'Inscrição de notificação do próprio aparelho.'),
  'DELETE /api/push/subscriptions': reason('self', 'Inscrição de notificação do próprio aparelho.'),
  'POST /api/push/test': reason('self', 'Notificação de teste para os aparelhos do próprio usuário.'),
  'GET /api/privacy/export': reason('self', 'LGPD: exporta os dados pessoais do próprio usuário.'),
  'GET /api/privacy/retention-policy': reason('self', 'Política de retenção vigente (texto).'),
  'GET /api/privacy/erasure-requests': reason('self', 'LGPD: pedidos de exclusão do próprio usuário.'),
  'POST /api/privacy/erasure-requests': reason('self', 'LGPD: pedido de exclusão do próprio usuário.'),
  'DELETE /api/privacy/erasure-requests/:id': reason('self', 'LGPD: cancela o próprio pedido.'),
  'GET /api/workspace': reason('self', 'Layout, favoritos e recentes do próprio usuário.'),
  'PUT /api/workspace/favorites': reason('self', 'Favoritos do próprio usuário.'),
  'PUT /api/workspace/recents': reason('self', 'Recentes do próprio usuário.'),
  'PUT /api/workspace/preferences': reason('self', 'Preferências do próprio usuário.'),
  // Membro da empresa: dado que não é registro de negócio.
  'GET /api/lookups/cep/:cep': reason('member', LOOKUP),
  'GET /api/lookups/cnpj/:cnpj': reason('member', LOOKUP),
  'GET /api/lookups/holidays/:year': reason('member', LOOKUP),
  'GET /api/public-lookups/barcodes/:code': reason('member', LOOKUP),
  'GET /api/license/status': reason('member', 'Situação da licença (as telas mostram o aviso de plano); sem registro.'),
  'GET /api/license/features': reason('member', 'Funções do plano (o menu se monta com isso).'),
  'GET /api/license/limits': reason('member', 'Limites e uso do plano (contagens).'),
  'POST /api/license/check-feature': reason('member', 'Pergunta se o plano tem uma função.'),
  'GET /api/branding': reason('member', 'Marca e logo da empresa: aparecem no cabeçalho para todo membro.'),
  'GET /api/business-units': reason('member', 'Unidades da empresa para o seletor de unidade (estrutura, não registro).'),
  'GET /api/business-units/:unitId': reason('member', 'Unidade da empresa (estrutura).'),
  'GET /api/onboarding/missions': reason('member', 'Progresso de primeiro uso (contagens), sem registro.'),
  'GET /api/demo-data': reason('member', 'Se a empresa está com dados de demonstração e se quem pede pode gerir.'),
  'GET /api/integration-connections': reason('member', 'Quais integrações estão conectadas (estado, sem segredo): o painel de saúde usa.'),
  'GET /api/integration-oauth': reason('member', 'Quais contas OAuth estão conectadas (estado, sem token).'),
  'GET /api/observability/incidents': reason('member', 'Incidentes de operação (serviço, gravidade, texto técnico); sem registro de negócio.'),
  'GET /api/observability/integrations': reason('member', 'Destinos de monitoramento (rótulo e situação, sem chave).'),
  'GET /api/observability/metrics': reason('member', 'Métricas agregadas de operação (filas, serviços).'),
  'GET /api/observability/sofia': reason('member', 'Métricas agregadas da Sofia (contagens, latência) para o painel de saúde do início.'),
  // Guarda por papel ou RBAC de cobrança.
  'PUT /api/integration-connections/:providerId': reason('role', INTEGRATION_ADMIN),
  'DELETE /api/integration-connections/:providerId': reason('role', INTEGRATION_ADMIN),
  'POST /api/integration-connections/:providerId/emails': reason('role', INTEGRATION_ADMIN),
  'POST /api/integration-connections/:providerId/test': reason('role', INTEGRATION_ADMIN),
  'PUT /api/integration-connections/meta_whatsapp/credentials': reason('role', INTEGRATION_ADMIN),
  'PUT /api/integration-connections/ollama_cloud/credentials': reason('role', INTEGRATION_ADMIN),
  'PUT /api/integration-connections/resend/credentials': reason('role', INTEGRATION_ADMIN),
  'PUT /api/integration-connections/smtp/credentials': reason('role', INTEGRATION_ADMIN),
  'POST /api/integration-oauth/:providerId/start': reason('role', INTEGRATION_ADMIN),
  'POST /api/integration-oauth/callback': reason('role', INTEGRATION_ADMIN),
  'DELETE /api/integration-oauth/:providerId': reason('role', INTEGRATION_ADMIN),
  'POST /api/onboarding/complete': reason('public', 'Conclusão da contratação pelo site: sem sessão, autenticada pelo token do checkout no corpo (define a senha do dono).'),
  'POST /api/onboarding/profile/complete': reason('role', 'Implantação: só dono/administrador (isProfileOnboardingResponsibleRole).'),
  'POST /api/onboarding/operational/plan': reason('role', 'Implantação: só dono/administrador (papel).'),
  'POST /api/onboarding/operational/plan/review': reason('role', 'Implantação: só dono/administrador (papel).'),
  'POST /api/onboarding/operational/complete': reason('role', 'Implantação: só dono/administrador (papel).'),
  'POST /api/billing/checkout/session': reason('role', BILLING),
  'POST /api/billing/portal/session': reason('role', BILLING),
  'POST /api/billing/subscriptions/change-plan': reason('role', BILLING),
  'POST /api/billing/subscriptions/cancel': reason('role', BILLING),
  'POST /api/billing/subscriptions/reactivate': reason('role', BILLING),
  'POST /api/billing/reconcile': reason('role', BILLING),
  // Chave de API.
  'POST /api/sofia/message': reason('api-key', 'API pública da Sofia: chave de API da empresa (modules:read) e rota de canal do escopo da chave.'),
  // Plataforma.
  'POST /api/observability/metrics': reason('platform', 'Ingestão de métricas: RBAC platform:admin.'),
  // Interno.
  'GET /api/internal/ready': reason('internal', INTERNAL),
  'GET /api/internal/rotation-verifier/probe': reason('internal', INTERNAL),
  'POST /api/internal/ai-memory/index': reason('internal', INTERNAL),
  'POST /api/internal/ai-memory/search': reason('internal', INTERNAL),
  'POST /api/internal/auth/refresh': reason('internal', INTERNAL),
  'GET /api/internal/companies/:companyId/context': reason('internal', INTERNAL),
  'POST /api/internal/sofia/forget': reason('internal', INTERNAL),
  'POST /api/internal/sofia/log': reason('internal', INTERNAL),
  'POST /api/internal/sofia/queue': reason('internal', INTERNAL),
  'POST /api/internal/sofia/route': reason('internal', INTERNAL),
  'POST /api/internal/storage/upload': reason('internal', INTERNAL),
  'GET /api/internal/users/me/context': reason('internal', INTERNAL),
};

const PLATFORM_PATHS = [
  'GET /api/platform/overview', 'GET /api/platform/aggregate', 'GET /api/platform/ai-memory', 'GET /api/platform/tenants',
  'GET /api/platform/companies', 'GET /api/platform/users', 'GET /api/platform/integrations', 'GET /api/platform/integrations/evolution/instances',
  'POST /api/platform/integrations/:id/rotate', 'POST /api/platform/integrations/:id/test', 'GET /api/platform/webhooks',
  'POST /api/platform/webhooks/:id/retry', 'GET /api/platform/services', 'GET /api/platform/health', 'GET /api/platform/audit',
  'GET /api/platform/logs', 'GET /api/platform/feature-flags', 'GET /api/platform/billing', 'GET /api/platform/security-alerts',
  'GET /api/platform/security/secret-rotation', 'POST /api/platform/security/secret-rotation/:scope/attest',
  'GET /api/platform/settings', 'POST /api/platform/settings',
];

/** Inventário herdado da F1 (428 rotas, congelado em tests/fixtures/route-access-inventory-f1.json). */
const F1_ROUTE_ACCESS_INVENTORY: Record<string, RouteAccessDecision> = {
  ...workspaceRecordRoutes(),
  ...INBOX_ROUTES,
  ...POS_ROUTES,
  ...DOCUMENTS_FISCAL_WHATSAPP,
  ...FIX14_ROUTES,
  ...OTHER_PROFILE_ROUTES,
  ...NOT_PROFILE_ROUTES,
  ...Object.fromEntries(PLATFORM_PATHS.map((key) => [key, reason('platform', PLATFORM)])),
};

/**
 * F2-A1: rotas novas entram por fragmento (`route-inventory/f2-<area>.ts`, listado em
 * `ROUTE_ACCESS_FRAGMENTS`); rota repetida lança na carga do módulo.
 */
export const ROUTE_ACCESS_INVENTORY: Readonly<Record<string, RouteAccessDecision>> = Object.freeze(
  mergeRouteAccessFragments(F1_ROUTE_ACCESS_INVENTORY, ROUTE_ACCESS_FRAGMENTS),
);

/** Rotas que a F1-FIX14 passou a decidir pelo perfil (método e caminho do Fastify). */
export const FIX14_ACCESS_CHECKED_ROUTES: readonly (readonly [string, string])[] = [
  ...Object.keys(FIX14_ROUTES),
  'PATCH /api/companies/:id',
  'PATCH /api/companies/:id/settings',
  'POST /api/tasks/bulk',
].map((key) => {
  const [method, path] = key.split(' ') as [string, string];
  return [method, path] as const;
});
