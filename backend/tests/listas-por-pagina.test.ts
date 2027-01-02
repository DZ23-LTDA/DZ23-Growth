import { describe, expect, it, vi } from 'vitest';

import { InMemoryAuthSessionAuditRepository } from '../api/src/auth/session-audit/in-memory-auth-session-audit.repository.js';
import { listPageQuerySchema, pageOf, rowWindow } from '../api/src/core/list-page.js';
import { InMemoryDocumentRepository } from '../api/src/documents/index.js';
import { InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryObservabilityRepository } from '../api/src/observability/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

/* Lista que cresce com a empresa sai em páginas; juntar as páginas dá a lista inteira, na mesma ordem. */
const scope = { tenantId: 't', companyId: 'e' };

describe('listas por página', () => {
  it('página e tamanho: 200 por padrão e no máximo; fora disso é recusado', () => {
    expect(listPageQuerySchema.parse({ companyId: 'e' })).toEqual({ page: 1, pageSize: 200 });
    for (const query of [{ pageSize: '201' }, { pageSize: '0' }, { page: '0' }, { page: 'x' }]) expect(listPageQuerySchema.safeParse(query).success).toBe(false);
  });

  it('para qualquer quantidade e tamanho de página, as páginas juntas são a lista', () => {
    for (let total = 0; total <= 9; total += 1) {
      for (let pageSize = 1; pageSize <= 10; pageSize += 1) {
        const all = Array.from({ length: total }, (_, i) => i);
        const read: number[] = [];
        for (let page = 1; ; page += 1) {
          const { limit, offset } = rowWindow({ page, pageSize });
          const { items, meta } = pageOf(all.slice(offset, offset + limit), { page, pageSize });
          read.push(...items);
          expect(items.length).toBeLessThanOrEqual(pageSize);
          if (!meta.hasMore) break;
        }
        expect(read, `${total} de ${pageSize} em ${pageSize}`).toEqual(all);
      }
    }
  });

  it('conversas, documentos e incidentes respeitam a janela; conversa de outra pessoa não entra na lista de quem vê só as suas', async () => {
    const inbox = new InMemoryInboxRepository();
    inbox.conversations = Array.from({ length: 5 }, (_, i) => ({ ...scope, id: `c${i}`, updatedAt: new Date(1_000 - i), assigneeActorId: i % 2 === 0 ? 'ana' : 'bia' })) as never;
    expect((await inbox.listConversations(scope, { window: { limit: 2, offset: 1 } })).map(({ id }) => id)).toEqual(['c1', 'c2']);
    expect((await inbox.listConversations(scope, { assigneeActorId: 'ana', window: { limit: 2, offset: 1 } })).map(({ id }) => id)).toEqual(['c2', 'c4']);
    expect(await inbox.listConversations(scope, { assigneeActorId: '' })).toEqual([]);
    const documents = new InMemoryDocumentRepository();
    documents.documents.push(...Array.from({ length: 4 }, (_, i) => ({ ...scope, id: `d${i}`, status: 'ready' })) as never[]);
    expect((await documents.listDocuments(scope, { window: { limit: 2, offset: 2 } })).map(({ id }) => id)).toEqual(['d2', 'd3']);
    const observability = new InMemoryObservabilityRepository();
    observability.incidents.push(...Array.from({ length: 4 }, (_, i) => ({ ...scope, id: `i${i}` })) as never[]);
    expect((await observability.listIncidents(scope, { limit: 3, offset: 3 })).map(({ id }) => id)).toEqual(['i3']);
  });

  it('eventos de segurança da conta: só as ações pedidas, do inquilino ou sem inquilino, os mais novos até o limite', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    for (let i = 0; i < 8; i += 1) {
      await audit.record({ userId: 'ana', action: i % 2 === 0 ? 'session_created' : 'refresh_requested', status: 'success', createdAt: `2026-12-0${i + 1}T00:00:00.000Z`, ...(i === 0 ? {} : { tenantId: i === 6 ? 'outro' : 't' }) } as never);
    }
    const recent = { tenantId: 't', actions: ['session_created'] as const, limit: 2 };
    expect((await audit.listByUser('ana', recent)).map(({ createdAt }) => createdAt.slice(8, 10))).toEqual(['05', '03']);
    expect((await audit.listByUser('ana', { ...recent, limit: 9 })).map(({ createdAt }) => createdAt.slice(8, 10))).toEqual(['05', '03', '01']);
  });

  it('pela rota, quem vê só as suas conversas recebe só as suas, em qualquer página, e a qualidade conta só elas', async () => {
    const { app, close } = await buildTestApp({}, { ...accessTestMemberData(), billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY) });
    try {
      const empresa = `companyId=${ACCESS_TEST_COMPANY}`;
      const fila = await sendAs(app, 'dono-1', { method: 'POST', url: `/api/inbox/queues?${empresa}`, payload: { name: 'Atendimento', routingMode: 'manual', maxConcurrentPerAgent: 10, timezone: 'America/Sao_Paulo' } });
      const equipe = await sendAs(app, 'dono-1', { method: 'POST', url: `/api/inbox/teams?${empresa}`, payload: { queueId: fila.json().data.id, name: 'Equipe' } });
      for (const actorId of ['atendente-1', 'vendedor-1']) {
        const posto = await sendAs(app, 'dono-1', { method: 'PUT', url: `/api/inbox/members?${empresa}`, payload: { queueId: fila.json().data.id, teamId: equipe.json().data.id, actorId, capacity: 10, availability: 'online' } });
        expect(posto.statusCode, posto.body).toBe(200);
      }
      const daPessoa = new Map<string | null, string[]>();
      for (const pessoa of ['atendente-1', 'vendedor-1', null, 'atendente-1', 'vendedor-1']) {
        const nova = await sendAs(app, 'dono-1', { method: 'POST', url: `/api/inbox/conversations?${empresa}`, payload: { queueId: fila.json().data.id, customerName: 'Cliente SINTETICO', channel: 'web_chat' } });
        const { id } = nova.json().data as { id: string };
        if (pessoa) expect((await sendAs(app, 'dono-1', { method: 'PATCH', url: `/api/inbox/conversations/${id}?${empresa}`, payload: { expectedVersion: 1, assigneeActorId: pessoa } })).statusCode).toBe(200);
        daPessoa.set(pessoa, [...daPessoa.get(pessoa) ?? [], id]);
      }
      const ler = async (quem: string, pageSize: number) => {
        const ids: string[] = [];
        for (let page = 1, mais = true; mais; page += 1) {
          const { data, meta } = (await sendAs(app, quem, { method: 'GET', url: `/api/inbox/conversations?${empresa}&page=${page}&pageSize=${pageSize}` })).json() as { data: Array<{ id: string }>; meta: { hasMore: boolean } };
          ids.push(...data.map(({ id }) => id));
          mais = meta.hasMore;
        }
        return ids.sort();
      };
      const todas = [...daPessoa.values()].flat().sort();
      expect(await ler('atendente-1', 2)).toEqual(todas);
      // O mesmo perfil, com "só as suas" nas conversas.
      const real = app.access.forRequest.bind(app.access);
      vi.spyOn(app.access, 'forRequest').mockImplementation(async (request) => {
        const access = await real(request);
        return { ...access, grants: access.grants.map((grant) => (grant.resource === 'inbox' ? { ...grant, ownOnly: true } : grant)) };
      });
      for (const pageSize of [1, 2, 200]) expect(await ler('atendente-1', pageSize)).toEqual(daPessoa.get('atendente-1')!.sort());
      expect((await sendAs(app, 'atendente-1', { method: 'GET', url: `/api/inbox/quality?${empresa}` })).json().data).toMatchObject({ volume: 2 });
      expect(await ler('dono-1', 2)).toEqual(todas);
    } finally {
      await close();
    }
  }, 60_000);
});
