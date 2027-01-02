import { describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import {
  ACCESS_TEST_COMPANY,
  ACCESS_TEST_MEMBER_IDS,
  ACCESS_TEST_TENANT,
  accessTestMemberData,
  accessTestToken,
  errorCode,
  presetAllows,
  reachedService,
  sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F1-FIX14: as rotas que a F1-FIX13 deixou sem perfil de acesso no servidor.
 *   - /api/automation/*: vendedor, financeiro e contador gravavam regras. Agora: `settings.view`
 *     para ler e `settings.edit` para gravar.
 *   - /api/agents/* e /api/agent-tool-*: configuração do agente (ferramentas, limites, desligar
 *     tudo) é `settings.edit`; ler é `sofia.view`; testar o agente é `sofia.edit`; executar uma
 *     ferramenta exige `sofia.create` E a ação do recurso que a ferramenta toca; aprovar, cancelar
 *     e retomar exigem `sofia.approve` E o recurso da ferramenta.
 *   - /api/sofia/chat: `sofia.view` (o contexto é filtrado pelo perfil; ver o teste próprio).
 *   - /api/knowledge/:id/train: `sofia.edit` (o recurso da base de conhecimento).
 *   - /api/assets/*: pelo uso do arquivo (logo e arquivos de implantação = configurações; anexo de
 *     conversa = atendimento). Baixar o logo não exige perfil (o logo aparece para todo membro).
 *   - Achados do inventário de rotas: empresa e configurações da empresa, marca, unidades,
 *     escritas do monitoramento, avaliação da Sofia e a agenda do Google gravavam/liam sem perfil.
 *     (Convite e vínculo de membro seguem pela regra de papel do DEC-64, sem o perfil.)
 * Cada rota decide pelo perfil ANTES do módulo, da licença, do corpo e do banco: quem não tem a
 * ação recebe 403 ACCESS_ACTION_DENIED e nada é gravado.
 */
type Route = {
  method: HttpMethod;
  url: string;
  payload?: unknown;
  /** Todas as ações exigidas (a rota passa só com todas). */
  targets: ReadonlyArray<readonly [AccessResource, AccessAction]>;
  /** Rota de escrita que o RBAC grosso não barra para o somente leitura. */
  rbacRead?: true;
};

const id = '11111111-1111-4111-8111-111111111111';
const logoAsset = '22222222-2222-4222-8222-222222222222';
const attachmentAsset = '33333333-3333-4333-8333-333333333333';
const sha256 = 'a'.repeat(64);

const automationRoutes: Route[] = [
  { method: 'GET', url: '/api/automation/templates', targets: [['settings', 'view']] },
  { method: 'POST', url: '/api/automation/templates/cobranca/install', targets: [['settings', 'edit']] },
  { method: 'GET', url: '/api/automation/rules', targets: [['settings', 'view']] },
  { method: 'POST', url: '/api/automation/rules', payload: {}, targets: [['settings', 'edit']] },
  { method: 'PATCH', url: `/api/automation/rules/${id}`, payload: {}, targets: [['settings', 'edit']] },
  { method: 'DELETE', url: `/api/automation/rules/${id}`, targets: [['settings', 'edit']] },
  { method: 'POST', url: `/api/automation/rules/${id}/test`, targets: [['settings', 'edit']] },
  { method: 'GET', url: '/api/automation/runs', targets: [['settings', 'view']] },
  { method: 'POST', url: '/api/automation/events', payload: {}, targets: [['settings', 'edit']] },
];

const agentRoutes: Route[] = [
  { method: 'GET', url: '/api/agent-tools/registry', targets: [['sofia', 'view']] },
  { method: 'GET', url: `/api/agents/${id}/tools`, targets: [['sofia', 'view']] },
  { method: 'PUT', url: `/api/agents/${id}/tools/tasks.create`, payload: { enabled: true }, targets: [['settings', 'edit']] },
  {
    method: 'POST', url: `/api/agents/${id}/tools/tasks.create/execute`, payload: { payload: { title: 'Ligar' }, idempotencyKey: 'fix14-execute-1' },
    targets: [['sofia', 'create'], ['tasks', 'create']],
  },
  { method: 'GET', url: '/api/agent-tool-operations', targets: [['sofia', 'view']] },
  { method: 'POST', url: `/api/agent-tool-operations/${id}/approve`, targets: [['sofia', 'approve'], ['tasks', 'create']] },
  { method: 'POST', url: `/api/agent-tool-operations/${id}/cancel`, targets: [['sofia', 'approve'], ['tasks', 'create']] },
  { method: 'POST', url: `/api/agent-tool-operations/${id}/resume`, targets: [['sofia', 'approve'], ['tasks', 'create']] },
  { method: 'GET', url: `/api/agent-tool-limits?agentId=${id}`, targets: [['sofia', 'view']] },
  { method: 'PUT', url: '/api/agent-tool-limits', payload: { executionsPerHour: 10, costUnitsPerHour: 10, concurrentTools: 1 }, targets: [['settings', 'edit']] },
  { method: 'PUT', url: '/api/agent-tool-kill-switch', payload: { disabled: true, reason: 'Parada de teste' }, targets: [['settings', 'edit']] },
  { method: 'POST', url: `/api/agents/${id}/test`, payload: { message: 'Olá' }, targets: [['sofia', 'edit']] },
];

const sofiaRoutes: Route[] = [
  { method: 'POST', url: '/api/sofia/chat', payload: { type: 'text', text: 'Quais clientes compraram hoje?' }, targets: [['sofia', 'view']], rbacRead: true },
  { method: 'POST', url: `/api/knowledge/${id}/train`, targets: [['sofia', 'edit']] },
];

const assetUpload = (purpose: string) => ({ purpose, filename: 'arquivo.png', mimeType: 'image/png', sizeBytes: 10, sha256 });
const assetRoutes: Route[] = [
  { method: 'POST', url: '/api/assets/upload-requests', payload: assetUpload('logo'), targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/assets/upload-requests', payload: assetUpload('onboarding'), targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/assets/upload-requests', payload: assetUpload('attachment'), targets: [['inbox', 'create']] },
  { method: 'POST', url: `/api/assets/${logoAsset}/complete`, targets: [['settings', 'edit']] },
  { method: 'POST', url: `/api/assets/${attachmentAsset}/content`, payload: { contentBase64: 'AAAA' }, targets: [['inbox', 'create']] },
  { method: 'DELETE', url: `/api/assets/${logoAsset}`, targets: [['settings', 'edit']] },
  { method: 'GET', url: `/api/assets/${attachmentAsset}/download-url`, targets: [['inbox', 'view']] },
];

const inventoryFindingRoutes: Route[] = [
  { method: 'PATCH', url: `/api/companies/${ACCESS_TEST_COMPANY}`, payload: { name: 'Empresa' }, targets: [['settings', 'edit']] },
  { method: 'PATCH', url: `/api/companies/${ACCESS_TEST_COMPANY}/settings`, payload: {}, targets: [['settings', 'edit']] },
  { method: 'PUT', url: '/api/branding', payload: { brandName: 'Marca', primaryColor: '#112233' }, targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/business-units', payload: { code: 'F2', name: 'Filial 2' }, targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/observability/incidents', payload: {}, targets: [['settings', 'edit']] },
  { method: 'POST', url: `/api/observability/incidents/${id}/resolve`, targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/observability/integrations', payload: {}, targets: [['settings', 'edit']] },
  { method: 'PATCH', url: `/api/observability/integrations/${id}`, payload: { enabled: true }, targets: [['settings', 'edit']] },
  { method: 'DELETE', url: `/api/observability/integrations/${id}`, targets: [['settings', 'edit']] },
  { method: 'POST', url: '/api/observability/sofia/evaluations', payload: { messageId: 'msg-1', score: 1 }, targets: [['inbox', 'view']] },
  { method: 'GET', url: '/api/integrations/google/calendar/events', targets: [['calendar', 'view']] },
  { method: 'POST', url: '/api/integrations/google/calendar/events', payload: {}, targets: [['calendar', 'create']] },
];

const groups: Array<[string, Route[]]> = [
  ['automações', automationRoutes],
  ['agentes e ferramentas', agentRoutes],
  ['Sofia e base de conhecimento', sofiaRoutes],
  ['arquivos (assets)', assetRoutes],
  ['achados do inventário', inventoryFindingRoutes],
];

const operation = (toolName: string, explanation: string) => ({
  id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, agentId: id, toolName, requestedBy: 'dono-1', requestId: 'r',
  idempotencyKey: 'k', approvalClass: 'human_required', status: 'pending_approval', explanation, payloadHash: 'h', costUnits: 1,
  createdAt: new Date('2026-12-01T10:00:00Z'),
});

async function appWithMembers() {
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['knowledge-base', 'automations', 'inbox', 'calendar', 'agenda'])),
    ...accessTestMemberData(),
  });
  const { app } = context;
  const asset = (purpose: 'logo' | 'attachment') => ({
    id: purpose === 'logo' ? logoAsset : attachmentAsset, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, purpose,
    objectKey: 'k', filename: 'f.png', mimeType: 'image/png', sizeBytes: 10, sha256, status: 'ready', createdBy: 'dono-1', createdAt: new Date(),
  });
  const spies = {
    capabilities: vi.spyOn(app, 'automationCapabilities').mockResolvedValue([]),
    installTemplate: vi.spyOn(app.automation, 'installTemplate').mockRejectedValue(reachedService()),
    listRules: vi.spyOn(app.automation, 'listRules').mockRejectedValue(reachedService()),
    createRule: vi.spyOn(app.automation, 'createRule').mockRejectedValue(reachedService()),
    updateRule: vi.spyOn(app.automation, 'updateRule').mockRejectedValue(reachedService()),
    deleteRule: vi.spyOn(app.automation, 'deleteRule').mockRejectedValue(reachedService()),
    testRule: vi.spyOn(app.automation, 'testRule').mockRejectedValue(reachedService()),
    listRuns: vi.spyOn(app.automation, 'listRuns').mockRejectedValue(reachedService()),
    executeEvent: vi.spyOn(app.automation, 'executeEvent').mockRejectedValue(reachedService()),
    agentExecute: vi.spyOn(app.agentExecutions, 'execute').mockRejectedValue(reachedService()),
    listForAgent: vi.spyOn(app.agentTools, 'listForAgent').mockRejectedValue(reachedService()),
    setGrant: vi.spyOn(app.agentTools, 'setGrant').mockRejectedValue(reachedService()),
    requestTool: vi.spyOn(app.agentTools, 'request').mockRejectedValue(reachedService()),
    // F1-FIX19 item 1: a rota lê uma página (`listPage`); `data` segue sendo a lista.
    listOperations: vi.spyOn(app.agentTools, 'listPage').mockResolvedValue({ items: [
      operation('tasks.create', 'Criar uma tarefa interna'),
      operation('finance.create_receivable', 'Criar cobrança interna de R$ 990.00'),
    ], nextCursor: null } as never),
    operationTool: vi.spyOn(app.agentTools, 'operationToolName').mockResolvedValue('tasks.create'),
    approve: vi.spyOn(app.agentTools, 'approve').mockRejectedValue(reachedService()),
    cancel: vi.spyOn(app.agentTools, 'cancel').mockRejectedValue(reachedService()),
    resume: vi.spyOn(app.agentTools, 'resume').mockRejectedValue(reachedService()),
    limits: vi.spyOn(app.agentTools, 'limits').mockRejectedValue(reachedService()),
    setLimits: vi.spyOn(app.agentTools, 'setLimits').mockRejectedValue(reachedService()),
    setKillSwitch: vi.spyOn(app.agentTools, 'setKillSwitch').mockRejectedValue(reachedService()),
    recordsGet: vi.spyOn(app.workspaceRecords, 'get').mockResolvedValue(undefined),
    assetGet: vi.spyOn(app.assets, 'get').mockImplementation(async (_scope, assetId) => asset(assetId === logoAsset ? 'logo' : 'attachment') as never),
    requestUpload: vi.spyOn(app.assets, 'requestUpload').mockRejectedValue(reachedService()),
    completeAsset: vi.spyOn(app.assets, 'complete').mockRejectedValue(reachedService()),
    uploadContent: vi.spyOn(app.assets, 'uploadContent').mockRejectedValue(reachedService()),
    removeAsset: vi.spyOn(app.assets, 'remove').mockRejectedValue(reachedService()),
    downloadUrl: vi.spyOn(app.assets, 'downloadUrl').mockRejectedValue(reachedService()),
    // Sem banco no app de teste: quem passa pelo perfil e chega a consultar o banco "chegou".
    database: vi.spyOn(app.database, 'withTenantScope').mockRejectedValue(reachedService()),
  };
  return Object.assign(context, { spies });
}

function allows(member: AccessTestMember, route: Route): boolean {
  return route.targets.every(([resource, action]) => presetAllows(member, resource, action));
}

describe('F1-FIX14: automações, agentes, Sofia, arquivos e achados do inventário decidem pelo perfil', () => {
  describe.each(groups)('%s', (_name, routes) => {
    it.each(ACCESS_TEST_MEMBER_IDS)('%s: 403 ACCESS_ACTION_DENIED onde o perfil não tem a ação; passa onde tem', async (member) => {
      const context = await appWithMembers();
      try {
        const problems: string[] = [];
        for (const route of routes) {
          const response = await sendAs(context.app, member, route);
          const code = errorCode(response.body);
          const isWrite = route.method !== 'GET' && route.rbacRead !== true;
          const label = `${route.method} ${route.url} ${JSON.stringify(route.payload ?? '')} → ${response.statusCode} ${code ?? ''}`;
          if (member === 'leitura-1' && isWrite) {
            if (response.statusCode !== 403) problems.push(`${label} (esperado 403)`);
            continue;
          }
          if (allows(member, route)) {
            if (response.statusCode >= 500 || (response.statusCode === 403 && String(code).startsWith('ACCESS_'))) {
              problems.push(`${label} (esperado passar pelo perfil)`);
            }
          } else if (route.url === `/api/assets/${attachmentAsset}/download-url` && !presetAllows(member, 'inbox', 'view')) {
            // Quem não vê as conversas recebe, para o anexo, a resposta do arquivo inexistente.
            if (response.statusCode !== 404 || code !== 'ASSET_NOT_FOUND') problems.push(`${label} (esperado 404 ASSET_NOT_FOUND)`);
          } else if (response.statusCode !== 403 || code !== 'ACCESS_ACTION_DENIED') {
            problems.push(`${label} (esperado 403 ACCESS_ACTION_DENIED)`);
          }
        }
        expect(problems).toEqual([]);
        if (!['dono-1', 'admin-1'].includes(member)) {
          // Negado não grava: nem regra, nem permissão de ferramenta, nem limite, nem arquivo.
          for (const spy of ['installTemplate', 'createRule', 'updateRule', 'deleteRule', 'executeEvent', 'setGrant', 'setLimits', 'setKillSwitch', 'approve', 'requestTool', 'completeAsset', 'removeAsset'] as const) {
            expect(context.spies[spy], spy).not.toHaveBeenCalled();
          }
        }
      } finally {
        await context.close();
      }
    });
  });

  it('operações dos agentes: cada item só aparece para quem vê o recurso da ferramenta', async () => {
    const context = await appWithMembers();
    try {
      const all = await sendAs(context.app, 'admin-1', { method: 'GET', url: '/api/agent-tool-operations' });
      expect(all.statusCode, all.body).toBe(200);
      expect(all.json().data.map((item: { toolName: string }) => item.toolName)).toEqual(['tasks.create', 'finance.create_receivable']);
      // Perfil com Sofia e tarefas, sem o financeiro: a cobrança (e o valor dela) não aparece.
      const limited: EffectiveAccess = {
        profileId: 'p', profileName: 'Sofia e tarefas', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
        grants: [{ resource: 'sofia', actions: ['view'], ownOnly: false }, { resource: 'tasks', actions: ['view'], ownOnly: false }],
      };
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(limited);
      // Junção O4: o pior caso do acaso, fixo — o requestId do envelope com "990" (antes vinha de randomUUID e às vezes continha).
      const filtered = await context.app.inject({
        method: 'GET', url: '/api/agent-tool-operations',
        headers: { authorization: `Bearer ${await accessTestToken('admin-1')}`, 'x-request-id': 'requisicao-990-990-sintetica' },
      });
      expect(filtered.statusCode, filtered.body).toBe(200);
      expect(filtered.json().data.map((item: { toolName: string }) => item.toolName)).toEqual(['tasks.create']);
      // O valor da cobrança não vaza em NENHUM campo da resposta; só o requestId e o carimbo de hora do envelope (que não vêm
      // do dado e podem conter "990" por acaso) ficam fora da conferência.
      const { requestId: _requestId, timestamp: _timestamp, ...envelope } = filtered.json() as Record<string, unknown>;
      expect(envelope).toHaveProperty('data');
      expect(JSON.stringify(envelope)).not.toContain('990');
    } finally {
      await context.close();
    }
  });

  it('aprovar exige o recurso que a ferramenta toca: sem financeiro, não aprova cobrança', async () => {
    const context = await appWithMembers();
    try {
      context.spies.operationTool.mockResolvedValue('finance.create_receivable');
      const sofiaOnly: EffectiveAccess = {
        profileId: 'p', profileName: 'Só Sofia', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
        grants: [{ resource: 'sofia', actions: ['view', 'create', 'edit', 'approve'], ownOnly: false }],
      };
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(sofiaOnly);
      const response = await sendAs(context.app, 'admin-1', { method: 'POST', url: `/api/agent-tool-operations/${id}/approve` });
      expect(response.statusCode, response.body).toBe(403);
      expect(response.json().error.code).toBe('ACCESS_ACTION_DENIED');
      expect(context.spies.approve).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('toda ferramenta nativa da Sofia declara o recurso e a ação que toca', async () => {
    const context = await buildTestApp();
    try {
      const tools = context.app.agentTools.listRegistry();
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.filter((tool) => !tool.accessTarget).map((tool) => tool.name)).toEqual([]);
      expect(Object.fromEntries(tools.map((tool) => [tool.name, `${tool.accessTarget?.resource}.${tool.accessTarget?.action}`]))).toEqual({
        'tasks.create': 'tasks.create',
        'whatsapp.send_text': 'inbox.create',
        'deals.apply_discount': 'sales.edit',
        'finance.create_receivable': 'finance_receivables.create',
        'contracts.create_draft': 'documents.create', // F2-I2: a minuta é documento do cliente
        'documents.create_draft': 'documents.create',
        'automations.set_enabled': 'settings.edit',
      });
    } finally {
      await context.close();
    }
  });

  it('logo: baixar não exige perfil (todo membro vê o logo); anexo de conversa exige atendimento', async () => {
    const context = await appWithMembers();
    try {
      const logo = await sendAs(context.app, 'contador-1', { method: 'GET', url: `/api/assets/${logoAsset}/download-url` });
      expect(logo.statusCode, logo.body).toBe(409);
      expect(errorCode(logo.body)).toBe('TEST_REACHED_SERVICE');
      const attachment = await sendAs(context.app, 'contador-1', { method: 'GET', url: `/api/assets/${attachmentAsset}/download-url` });
      expect(attachment.statusCode).toBe(404);
      expect(errorCode(attachment.body)).toBe('ASSET_NOT_FOUND');
    } finally {
      await context.close();
    }
  });
});
