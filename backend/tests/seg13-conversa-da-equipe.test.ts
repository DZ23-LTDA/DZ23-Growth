import { afterEach, describe, expect, it, vi } from 'vitest';

import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

import type { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';

/*
 * SEG-13: a conversa de uma pessoa da equipe com a Sofia é só dela. O que vai para a empresa (caixa de entrada, conversas,
 * tarefas, fila e histórico) não leva o texto dela; as listas, com o banco, estão em seg13-conversa-da-equipe.integration.test.ts. A conversa com cliente continua com a equipe. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const SECRET = 'ZETA-77';

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { vi.unstubAllGlobals(); await close?.(); close = undefined; });

async function office() {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: `Anotado sobre ${SECRET}.` } }] }), { status: 200, headers: { 'content-type': 'application/json' } })));
  const context = await buildTestApp({ SOFIA_LLM_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'placeholder-deepseek-key' }, {
    billing: cobrancaComPlano('business', scope.tenantId, scope.companyId), moduleAccess: new InMemoryWorkspaceModuleAccessService(), ...accessTestMemberData(),
  });
  close = () => context.close();
  const { app } = context;
  const queue = await app.inbox.createQueue({ ...scope, actorId: 'qa', name: 'Atendimento', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const saved: Array<{ resource: string; data: Record<string, unknown> }> = [];
  vi.spyOn(app.workspaceRecords, 'list').mockImplementation(async (input) => ({ items: [], total: 0, page: input.page, pageSize: input.pageSize }));
  vi.spyOn(app.workspaceRecords, 'create').mockImplementation(async (input) => { saved.push(input as never); return { id: 'novo', ...input.data }; });
  const ingest = vi.spyOn(app.omnichannel, 'ingest');
  const enqueue = vi.spyOn(app.sofiaOrchestrator, 'enqueueHuman');
  const chat = async (text: string) => {
    const response = await sendAs(app, 'admin-1', { method: 'POST', url: '/api/sofia/chat', payload: { type: 'text', text, contactName: 'Ana SINTETICO' } });
    expect(response.statusCode, response.body).toBe(200);
    expect((response.json() as { data: { replies: unknown[] } }).data.replies).toHaveLength(1);
  };
  const read = async (url: string) => {
    const response = await sendAs(app, 'dono-1', { method: 'GET', url });
    expect(response.statusCode, `${url} ${response.body}`).toBe(200);
    return response.body;
  };
  return { app, chat, read, queue, saved, ingest, enqueue, trail: context.auditTrail as InMemoryAuditTrailStore };
}

describe('SEG-13: conversa da equipe com a Sofia', () => {
  for (const [kind, text, tasks] of [
    ['pergunta comum', `tenho um problema com o acordo ${SECRET}`, []],
    ['pedido de atendimento humano', `quero falar com um atendente sobre ${SECRET}`, ['sofia_human_handoff']],
    ['interesse em compra', `quero comprar o plano, orçamento ${SECRET}`, ['sofia_sales_follow_up']],
  ] as const) {
    it(`${kind}: responde a quem perguntou; o que vai para a empresa não leva o texto`, async () => {
      const { app, chat, read, saved, ingest, enqueue, trail } = await office();
      await chat(text);
      expect(ingest).not.toHaveBeenCalled();
      expect(saved.map(({ resource, data }) => [resource, data.type, data.requestedBy])).toEqual(tasks.map((type) => ['tasks', type, 'admin-1']));
      expect(JSON.stringify([saved, enqueue.mock.calls, trail.rows])).not.toContain(SECRET);
      expect(enqueue).toHaveBeenCalledTimes(kind === 'pedido de atendimento humano' ? 1 : 0);
      expect(await app.inbox.list(scope)).toEqual([]);
      expect(await read('/api/audit')).not.toContain(SECRET);
    });
  }
  it('a conversa com o visitante do site está na caixa de entrada e segue visível à equipe', async () => {
    const { app, read, queue } = await office();
    const conversation = await app.inbox.create({ ...scope, actorId: 'qa', queueId: queue.id, customerName: 'Visitante SINTETICO', channel: 'web_chat',
      providerConversationId: 'visitante-1', recipient: { externalId: 'visitante-1' } });
    await app.inbox.addMessage({ ...scope, actorId: 'qa', conversationId: conversation.id, body: 'quero saber o prazo', direction: 'internal', idempotencyKey: 'visita-do-site-00000001' });
    expect(await read('/api/inbox/conversations')).toContain('quero saber o prazo');
  });
});

describe('SEG-13: histórico gravado antes', () => {
  it('a tarefa que nasceu no chat da equipe aparece no histórico sem o texto; a do cliente continua inteira', async () => {
    const { read, trail } = await office();
    const event = (id: string, provider: string) => trail.insert({ ...scope, actorId: 'sofia-enterprise', actorKind: 'agent', action: 'record.create', resource: 'tasks', recordId: id,
      summary: 'Tarefa criada', requestId: null, ipHash: null, changes: { provider: [null, provider], title: [null, `Tarefa ${id}`],
        summary: [null, `texto ${SECRET} ${id}`], customerSummary: [null, `texto ${SECRET} ${id}`], sofiaSummary: [null, `texto ${SECRET} ${id}`] } } as never);
    await event('interna', 'web_chat');
    await event('cliente', 'meta_whatsapp');
    const body = await read('/api/audit');
    expect(body).toContain('Tarefa interna');
    expect(body).not.toContain(`${SECRET} interna`);
    expect(body).toContain(`${SECRET} cliente`);
  });
});
