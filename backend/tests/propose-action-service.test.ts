import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AgentToolService, InMemoryAgentExecutionRepository, InMemoryAgentToolRepository } from '../api/src/agent-executions/index.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { ProposeActionService } from '../api/src/agent-executions/propose-action.service.js';
import { registerAgentExecutionsPlugin } from '../api/src/plugins/agent-executions.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AgentExecutionService, AgentToolOperation, AgentToolOrigin } from '../api/src/agent-executions/index.js';
import type { AgentReceivableInput } from '../api/src/agent-executions/agent-finance.js';
import type { ConfigService } from '../api/src/config/config.service.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F7-C5 (REQ-F7-024, 025, 026 e 065): quem pode propor o quê, e quem pode aprovar. Aqui sem banco, com as ferramentas de verdade; a
 * execução contra o Postgres está em `f7-acoes-previa.integration.test.ts`. Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-sintetico', companyId: 'empresa-a' };
const agent = { id: '11111111-1111-4111-8111-111111111111', ...scope, name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' };
const everything = { bankAccountIds: 'all', costCenterIds: 'all' } as const;
const OWNER: EffectiveAccess = { profileId: 'dono', profileName: 'SINTETICO', isOwner: true, grants: [], scopes: everything };
const only = (...resources: Array<EffectiveAccess['grants'][number]['resource']>): EffectiveAccess => ({ profileId: 'p', profileName: 'SINTETICO', isOwner: false, scopes: everything, grants: resources.map((resource) => ({ resource, actions: ['view', 'create', 'approve'], ownOnly: false })) });
const receivable = { customerId: 'cliente-1', customerName: 'Cliente SINTETICO', dueDate: '2027-01-20', description: 'Mensalidade SINTETICA' };
const apps: FastifyInstance[] = [];
afterEach(async () => { await Promise.all(apps.splice(0).map((app) => app.close())); });

async function setup() {
  const clock = { now: new Date('2027-01-04T12:00:00.000Z') };
  const created: AgentReceivableInput[] = [];
  const repository = new InMemoryAgentToolRepository();
  const registry = createBuiltinAgentToolRegistry({ billing: { features: { requireFeature: async () => ({}) } } } as unknown as FastifyInstance, {} as DatabaseService, {
    parties: { get: async () => ({ id: 'cliente-1', name: 'Cliente SINTETICO', roles: ['customer'] }) },
    finance: { create: async (_context, input) => { created.push(input); return { documentId: randomUUID(), installmentId: randomUUID(), replayed: false }; } },
  });
  // Módulo ligado: conferência coberta nos testes das ferramentas.
  registry.get('finance.create_receivable').prepare = async () => true;
  const tools = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), registry, 'segredo-SINTETICO-das-acoes-0123456789abcdef', () => clock.now);
  for (const { name } of registry.list()) await tools.setGrant({ ...scope, agentId: agent.id, toolName: name, enabled: true, actorId: 'ana', requestId: 'liga' });
  const service = new ProposeActionService(tools);
  const propose = (actionKey: string, input: unknown, over: { access?: EffectiveAccess; channel?: AgentToolOrigin['channel']; authKind?: string; conversationId?: string } = {}) => service.proposeAction({
    actionKey, input, channel: over.channel ?? 'tela',
    principal: { ...scope, agentId: agent.id, actorId: 'ana', requestId: 'r', idempotencyKey: `idem-${randomUUID()}`, access: over.access ?? OWNER, authKind: over.authKind ?? 'sessao', ...(over.conversationId ? { conversationId: over.conversationId } : {}) },
  });
  const title = async (value: object = { amountCents: 9980 }): Promise<AgentToolOperation> => {
    const proposed = await propose('finance.create_receivable', { ...receivable, ...value });
    if (proposed.tipo !== 'operacao') throw new Error('esperava uma operação');
    return proposed.operacao;
  };
  const statusOf = async (id: string) => (await repository.findOperation(scope, id))!.status;
  return { clock, created, repository, tools, propose, title, statusOf };
}
const failure = (promise: Promise<unknown>) => promise.then(() => 'NENHUM_ERRO', (error: { code?: string; name?: string }) => error.code ?? error.name);

describe('F7-C5: propor', () => {
  it('propor nunca executa: devolve a operação pendente, com a prévia e o prazo de 30 minutos', async () => {
    const { title, created, clock } = await setup();
    const operation = await title();
    expect(operation).toMatchObject({ status: 'pending_approval', preview: { valorCents: 9980, destinatario: 'Cliente SINTETICO', reversivel: false } });
    expect(operation.expiresAt!.getTime() - clock.now.getTime()).toBe(30 * 60_000);
    expect(created).toEqual([]);
  });

  it('sem `sofia.create` ou sem `sales.create`, nem propõe', async () => {
    const { propose, repository } = await setup();
    expect(await failure(propose('opportunities.create', { title: 'x' }, { access: only('sales') }))).toBe('ACCESS_ACTION_DENIED');
    expect(await failure(propose('opportunities.create', { title: 'x' }, { access: only('sofia', 'tasks') }))).toBe('ACCESS_ACTION_DENIED');
    expect(await failure(propose('payments.pay', {}, { access: only('sales') }))).toBe('ACCESS_ACTION_DENIED');
    expect(await repository.listOperations(scope, { limit: 10 })).toEqual([]);
  });

  it.each([
    ['conversa pela Sofia', { channel: 'sofia', conversationId: '22222222-2222-4222-8222-222222222222' }],
    ['Sofia sem conversa', { channel: 'sofia' }],
    ['conector', { channel: 'mcp', authKind: 'delegado' }],
    ['token dizendo que é a tela', { channel: 'tela', authKind: 'delegado' }],
    ['conversa dizendo que é a tela', { channel: 'tela', conversationId: '22222222-2222-4222-8222-222222222222' }],
  ] as const)('%s: cobrança, mensagem, título, desconto e o resto são recusados pelo código', async (_name, over) => {
    const { propose, repository } = await setup();
    for (const [action, input] of [
      ['charges.create', { installmentId: randomUUID(), kind: 'pix' }],
      ['messages.send_template', { partyId: randomUUID(), template: { name: 'm', language: 'pt_BR', params: [] } }],
      ['deals.apply_discount', { dealId: randomUUID(), discountPercent: 10, reason: 'motivo' }],
      ['automations.set_enabled', { automationId: randomUUID(), enabled: true, reason: 'motivo' }],
    ] as const) {
      // Com a conversa, o id dela entra no pedido: as que não o aceitam param já no formato. De um jeito ou de outro, nada é criado.
      expect(['ACTION_ONLY_FROM_SCREEN', 'ZodError'], action).toContain(await failure(propose(action, input, over)));
    }
    if (!('conversationId' in over)) expect(await failure(propose('charges.create', { installmentId: randomUUID(), kind: 'pix' }, over))).toBe('ACTION_ONLY_FROM_SCREEN');
    expect(await repository.listOperations(scope, { limit: 10 })).toEqual([]);
  });

  it('a conversa é a do servidor: pedir outra é recusado', async () => {
    const { propose } = await setup();
    expect(await failure(propose('opportunities.create', { title: 'x', conversationId: randomUUID() }, { channel: 'sofia', conversationId: randomUUID() }))).toBe('ACTION_CONTACT_MISMATCH');
  });

  it('pagar, transferir, emitir nota, mudar acesso e apagar devolvem o link da tela, sem dado nenhum no endereço', async () => {
    const { propose, repository } = await setup();
    for (const action of ['payments.pay', 'payments.transfer', 'fiscal.issue', 'fiscal.cancel', 'access.change', 'records.delete']) {
      const answer = await propose(action, { valorCents: 9980, favorecido: 'SINTETICO' }, { channel: 'sofia' });
      expect(answer).toMatchObject({ tipo: 'tela', dados: { valorCents: 9980, favorecido: 'SINTETICO' } });
      expect((answer as { link: string }).link, action).toMatch(/^\/dashboard\/[a-z/-]+$/u);
    }
    expect(await repository.listOperations(scope, { limit: 10 })).toEqual([]);
    expect(await failure(propose('constructor', {}))).toBe('AGENT_TOOL_UNKNOWN');
  });

  it('dinheiro sem ponto flutuante: 10.1 vira 1010; 10.105 é recusado; um campo só', async () => {
    const { title, propose } = await setup();
    for (const [amount, cents] of [[10.1, 1010], [0.29, 29], [1.15, 115], [8.2, 820], [99999.99, 9999999]] as const) expect((await title({ amount })).preview!.valorCents).toBe(cents);
    await expect(propose('finance.create_receivable', { ...receivable, amount: 10.105 })).rejects.toMatchObject({ code: 'AGENT_TOOL_INPUT_INVALID', statusCode: 422 });
    expect(await failure(propose('finance.create_receivable', { ...receivable, amount: 10, amountCents: 1000 }))).toBe('ZodError');
    expect(await failure(propose('finance.create_receivable', receivable))).toBe('ZodError');
  });
});

describe('F7-C5: aprovar pelas rotas', () => {
  /** As rotas de verdade; quem é a pessoa e o tipo de credencial vêm em cabeçalhos do teste. */
  async function routes() {
    const base = await setup();
    const app = Fastify();
    apps.push(app);
    const people: Record<string, EffectiveAccess> = { ana: OWNER, beto: only('sofia', 'finance_receivables'), caio: only('sofia', 'sales') };
    app.decorateRequest('authKind', 'nenhum');
    app.addHook('onRequest', async (request) => {
      const id = String(request.headers['x-pessoa']);
      const companyId = String(request.headers['x-empresa'] ?? scope.companyId);
      Object.assign(request, {
        authKind: request.headers['x-credencial'] ?? 'sessao', authenticated: true,
        actor: { id, role: 'tenant_owner', tenantId: scope.tenantId, companyId, companyIds: [companyId], businessUnitIds: [] },
        membershipContext: { actorId: id, tenantId: scope.tenantId, companyId, companyRole: 'company_owner', tenantRole: 'tenant_owner', status: 'active', allowedCompanyIds: [companyId], allowedBusinessUnitIds: [], roles: ['company_owner'] },
      });
    });
    app.decorate('access' as never, { forRequest: async (request: { actor: { id: string } }) => people[request.actor.id] } as never);
    await registerErrorHandlerPlugin(app);
    await registerAgentExecutionsPlugin(app, { get: () => 'test' } as unknown as ConfigService, {} as DatabaseService, {} as AgentExecutionService, base.tools);
    const act = async (id: string, action: string, headers: Record<string, string>, payload?: object) => {
      const response = await app.inject({ method: 'POST', url: `/api/agent-tool-operations/${id}/${action}`, headers, ...(payload ? { payload } : {}) });
      const body = response.json() as { data?: AgentToolOperation; error?: { code: string } };
      return { status: response.statusCode, code: body.error?.code, data: body.data };
    };
    return { ...base, act };
  }

  it('token de aplicativo e chave de API não aprovam, não cancelam e não retomam, nem os da própria pessoa', async () => {
    const { title, act, created, statusOf } = await routes();
    const operation = await title();
    for (const credential of ['delegado', 'chave_api']) for (const action of ['approve', 'cancel', 'resume']) {
      expect(await act(operation.id, action, { 'x-pessoa': 'ana', 'x-credencial': credential }, { previewHash: operation.previewHash! })).toMatchObject({ status: 403, code: 'ACTION_REQUIRES_HUMAN' });
    }
    expect(created).toEqual([]);
    expect(await statusOf(operation.id)).toBe('pending_approval');
  });

  it('o serviço também recusa, para quem o chamar sem passar pela rota', async () => {
    const { title, tools, created } = await setup();
    const operation = await title();
    for (const confirmation of [undefined, { authKind: 'delegado', previewHash: operation.previewHash! }, { authKind: 'nenhum', previewHash: operation.previewHash! }]) {
      expect(await failure(tools.approve(scope, operation.id, 'ana', 'r', OWNER, confirmation))).toBe('ACTION_REQUIRES_HUMAN');
    }
    const session = { authKind: 'sessao', previewHash: operation.previewHash! };
    // Só a Sofia, ou só a ação: faltando um dos dois, não aprova. Sem perfil lido, também não.
    for (const access of [only('sofia', 'sales'), only('finance_receivables')]) expect(await failure(tools.approve(scope, operation.id, 'ana', 'r', access, session))).toBe('ACCESS_ACTION_DENIED');
    expect(await failure(tools.approve(scope, operation.id, 'ana', 'r', undefined, session))).toBe('ACCESS_CONTEXT_REQUIRED');
    expect(created).toEqual([]);
  });

  it('quem pediu aprova com a própria sessão (empresa de uma pessoa só); aprovar de novo não repete', async () => {
    const { title, act, created } = await routes();
    const operation = await title({ amount: 10.1 });
    const body = { previewHash: operation.previewHash! };
    expect(await act(operation.id, 'approve', { 'x-pessoa': 'ana' }, body)).toMatchObject({ status: 200, data: { status: 'completed', approvedBy: 'ana' } });
    await act(operation.id, 'approve', { 'x-pessoa': 'ana' }, body);
    expect(created).toEqual([expect.objectContaining({ amountCents: 1010 })]);
  });

  it('sem a prévia, com outra prévia ou com campo a mais: não executa', async () => {
    const { title, act, created } = await routes();
    const operation = await title();
    expect(await act(operation.id, 'approve', { 'x-pessoa': 'ana' })).toMatchObject({ status: 409, code: 'ACTION_PREVIEW_STALE' });
    expect(await act(operation.id, 'approve', { 'x-pessoa': 'ana' }, { previewHash: (await title()).previewHash! })).toMatchObject({ status: 409, code: 'ACTION_PREVIEW_STALE' });
    expect((await act(operation.id, 'approve', { 'x-pessoa': 'ana' }, { previewHash: operation.previewHash!, valorCents: 1 })).status).toBe(400);
    expect(created).toEqual([]);
  });

  it('quem não tem o acesso da ação é negado; quem tem os dois aprova', async () => {
    const { title, act, created } = await routes();
    const operation = await title();
    const body = { previewHash: operation.previewHash! };
    expect(await act(operation.id, 'approve', { 'x-pessoa': 'caio' }, body)).toMatchObject({ status: 403, code: 'ACCESS_ACTION_DENIED' });
    expect(created).toEqual([]);
    expect(await act(operation.id, 'approve', { 'x-pessoa': 'beto' }, body)).toMatchObject({ status: 200 });
  });

  it('outra empresa: 404, igual ao que não existe', async () => {
    const { title, act } = await routes();
    const operation = await title();
    const other = { 'x-pessoa': 'ana', 'x-empresa': 'empresa-b' };
    const missing = await act(randomUUID(), 'approve', other, { previewHash: operation.previewHash! });
    expect(await act(operation.id, 'approve', other, { previewHash: operation.previewHash! })).toEqual(missing);
    expect(missing.status).toBe(404);
  });

  it('vale até 30 minutos: um milésimo antes aprova, na hora certa já venceu', async () => {
    for (const [elapsed, expected] of [[30 * 60_000 - 1, { status: 200, code: undefined }], [30 * 60_000, { status: 409, code: 'AGENT_TOOL_APPROVAL_EXPIRED' }]] as const) {
      const { title, act, clock, created, statusOf } = await routes();
      const operation = await title();
      clock.now = new Date(clock.now.getTime() + elapsed);
      expect(await act(operation.id, 'approve', { 'x-pessoa': 'ana' }, { previewHash: operation.previewHash! })).toMatchObject(expected);
      expect(await statusOf(operation.id)).toBe(expected.status === 200 ? 'completed' : 'expired');
      expect(created).toHaveLength(expected.status === 200 ? 1 : 0);
    }
  });
});
