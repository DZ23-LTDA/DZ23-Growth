import { describe, expect, it, vi } from 'vitest';

import { FakeEmbeddingProvider, InMemoryAiMemoryAuditRepository, QdrantMemoryService } from '../api/src/ai/memory/index.js';
import { SofiaEnterpriseActionsService, SofiaEnterpriseService, SofiaMemoryEngine } from '../api/src/ai/sofia/index.js';
import { sofiaChatContextAccess } from '../api/src/ai/sofia/enterprise/sofia-enterprise.actions.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DashboardInsightService } from '../api/src/dashboard/dashboard-insight.service.js';
import { DashboardService } from '../api/src/dashboard/dashboard.service.js';
import { SofiaReading, forSummary } from '../api/src/ai/sofia/enterprise/sofia-reading.js';
import { archivedAddress } from '../api/src/omnichannel/previous-owner.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { validEnv } from './helpers/env.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AiMemoryAuditService } from '../api/src/ai/memory/index.js';
import type { SofiaChannelRoute, SofiaOrchestratorService } from '../api/src/ai/sofia/index.js';
import type { CommercialContextReaders } from '../api/src/commercial-context/commercial-context.js';
import type { NormalizedWhatsAppInboundEvent } from '../api/src/whatsapp/index.js';
import type { WorkspaceRecordData, WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';

/* SEG-13: a Sofia trabalha com o dono de hoje do número, em todo caminho de leitura; desfeita a troca, o que era do número volta para ela. */

const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const number = '5511988776655';
const change = '11111111-1111-4111-8111-111111111111';
const thread = '22222222-2222-4222-8222-222222222222';
const task = '33333333-3333-4333-8333-333333333333';
const MARINA = /Marina|Rua das Flores|98877-?6655/u;
const owner = { profileId: 'd', profileName: 'd', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;

describe('SEG-13: chat da equipe depois que o número mudou de dono', () => {
  it.each([
    ['conversas', 'mostre as conversas do whatsapp'],
    ['tarefas de suporte', 'tenho um problema'],
    ['tarefas de atendimento humano', 'quero falar com um humano'],
  ])('%s: só entra o que é do dono de hoje; desfeita a troca, o anterior volta', async (_path, text) => {
    const office = harness();
    expect((await office.staff(text)).seen).toMatch(MARINA);
    office.changeOwner();
    const after = (await office.staff(text)).seen;
    expect(after).not.toMatch(MARINA);
    office.undo();
    expect((await office.staff(text)).seen).toMatch(MARINA);
  });

  it('a leitura confere o resultado, mesmo que a consulta devolva o que é do dono anterior', async () => {
    const items = [{ id: 'antiga', contactWaId: archivedAddress(change, number) }, { id: 'de-hoje', contactWaId: number }] as unknown as WorkspaceRecordData[];
    const reading = new SofiaReading({ list: async () => ({ items, total: 2, page: 1, pageSize: 20 }), get: async () => items[0] } as unknown as WorkspaceRecordsRepository);
    expect((await reading.list({ ...scope, resource: 'whatsapp', page: 1, pageSize: 20 })).items.map((item) => item.id)).toEqual(['de-hoje']);
  });

  it('a conversa do dono de hoje aparece mesmo quando o histórico separado é maior que uma página', async () => {
    const office = harness();
    office.changeOwner();
    for (let index = 0; index < 5; index += 1) office.rows.whatsapp!.unshift({ ...office.rows.whatsapp![0]!, id: `antiga-${index}` });
    office.rows.whatsapp!.push({ id: 'nova', recordType: 'inbox_thread', provider: 'evolution', customer: 'João Novo', contactWaId: number, messages: [{ id: 'n1', direction: 'in', body: 'bom dia' }] } as WorkspaceRecordData);
    const { seen } = await office.staff('mostre as conversas do whatsapp');
    expect(seen).toContain('João Novo');
    expect(seen).not.toMatch(/Marina|Rua das Flores/u);
  });

  it('o que a pessoa conversou com a Sofia sobre a conversa separada não volta pela memória; desfeita a troca, volta', async () => {
    const office = harness();
    await office.staff('mostre as conversas do whatsapp');
    office.rows.whatsapp = office.rows.whatsapp!.map((row) => ({ ...row, hidden: true }));
    office.rows.tasks = [];
    expect((await office.staff('tenho um problema')).seen).toMatch(MARINA);
    office.changeOwner();
    expect((await office.staff('tenho um problema')).seen).not.toMatch(MARINA);
    office.undo();
    expect((await office.staff('tenho um problema')).seen).toMatch(MARINA);
  });

  it('a resposta à equipe que usou a lembrança de uma mensagem segue o dono da mensagem', async () => {
    const office = harness();
    office.rows.whatsapp = [];
    office.rows.tasks = [];
    await office.customer('tenho um problema na entrega da Rua das Flores');
    expect((await office.staff('tenho um problema')).seen).toMatch(MARINA);
    office.changeOwner();
    expect((await office.staff('tenho um problema')).seen).not.toMatch(MARINA);
    office.undo();
    expect((await office.staff('tenho um problema')).seen).toMatch(MARINA);
  });

  it('o cadastro de quem tinha o número continua achado pelo nome, sem esse número; pelo número, não', async () => {
    const office = harness();
    office.rows.tasks = [];
    const ask = (query: string) => office.actions.collectContext({ route: staffRoute, intent: 'human_handoff', query });
    expect(JSON.stringify(await ask('Marina'))).toContain('98877-6655');
    expect(JSON.stringify(await ask('(11) 98877-6655'))).toContain('Marina');
    office.changeOwner();
    const byName = JSON.stringify(await ask('Marina'));
    expect(byName).toContain('Marina');
    expect(byName).not.toContain('98877-6655');
    expect(await ask('(11) 98877-6655')).toEqual([]);
    office.undo();
    expect(JSON.stringify(await ask('(11) 98877-6655'))).toContain('Marina');
  });
});

describe('SEG-13: o que continua aparecendo depois da troca', () => {
  it('a ficha, o texto escrito à mão e a conversa do site ou da API seguem à vista da equipe, como a tela avisa', async () => {
    const office = harness();
    office.changeOwner();
    office.rows.whatsapp = [{ id: 'do-site', recordType: 'inbox_thread', provider: 'public_api', customer: 'Marina Alves', contactWaId: number, messages: [] } as unknown as WorkspaceRecordData];
    office.rows.tasks = [{ id: 'a-mao', title: 'Cobrar a Marina no 11 98877-6655', status: 'pending' } as unknown as WorkspaceRecordData];
    const ask = async (intent: 'operations' | 'human_handoff', query: string) => JSON.stringify(await office.actions.collectContext({ route: staffRoute, intent, query }));
    const seen = await ask('human_handoff', '') + await ask('operations', '');
    expect(seen).toContain('Cobrar a Marina');
    expect(seen).toContain('Marina Alves');
    expect(await ask('human_handoff', 'Marina')).toContain('Cadastro');
  });
});

describe('SEG-13: atendimento do número depois da troca', () => {
  it('a conversa que a Sofia continua é a do dono de hoje', async () => {
    const office = harness();
    const ask = () => office.actions.collectContext({ route: channelRoute, intent: 'operations', query: '', contactWaId: number });
    expect(JSON.stringify(await ask())).toMatch(MARINA);
    office.changeOwner();
    expect(JSON.stringify(await ask())).not.toMatch(MARINA);
    office.undo();
    expect(JSON.stringify(await ask())).toMatch(MARINA);
  });
});

describe('SEG-13: resumo do painel', () => {
  it('conta o histórico separado como a tela conta, sem levar dele nome, número nem texto ao modelo', async () => {
    const late = (contactWaId: string) => ({ id: task, title: 'Ligar para Marina Alves', status: 'pending', dueDate: '2026-12-01', createdAt: '2026-11-30T12:00:00.000Z', contactName: 'Marina', contactWaId, summary: 'Rua das Flores' }) as unknown as WorkspaceRecordData;
    const summaryOf = (records: WorkspaceRecordData[]) => new DashboardService({ listAll: async ({ resource }) => (resource === 'tasks' ? records : []) } as ConstructorParameters<typeof DashboardService>[0], () => new Date('2026-12-20T12:00:00.000Z'))
      .summary({ ...scope, from: new Date('2026-11-25T00:00:00.000Z'), to: new Date('2026-12-20T12:00:00.000Z'), timezone: 'America/Sao_Paulo', page: 1, pageSize: 25, requestId: 'r' });
    const asked = async (records: WorkspaceRecordData[]) => {
      const sent: string[] = [];
      const service = new DashboardInsightService({ generate: async (input) => { sent.push(JSON.stringify(input.messages)); return { provider: 'deepseek', text: '' }; } });
      await service.generate(await summaryOf(forSummary(records)), scope);
      return sent.join('');
    };
    expect(await asked([late(number)])).toMatch(MARINA);
    const separated = [late(archivedAddress(change, task))];
    const after = await asked(separated);
    expect(after.length).toBeGreaterThan(0);
    expect(after).not.toMatch(MARINA);
    expect(after).toContain('Histórico separado');
    const [screen, sofia] = [await summaryOf(separated), await summaryOf(forSummary(separated))];
    expect(sofia.metrics).toEqual(screen.metrics);
  });
});

const route = (provider: SofiaChannelRoute['provider'], actorId?: string) => ({
  id: 'r', provider, channelKey: 'c', ...scope, project: 'dz23', qdrantCollection: 'c', autoReplyEnabled: true, status: 'active', createdAt: '', updatedAt: '', ...(actorId ? { actorId } : {}),
}) as SofiaChannelRoute;
const staffRoute = route('web_chat', 'ana');
const channelRoute = route('evolution');

/** Os registros como o banco os devolve antes da troca, depois dela (`archiveNumber`) e depois de desfeita. */
function harness() {
  let changed = false;
  const rows: Record<string, Array<WorkspaceRecordData & { hidden?: boolean }>> = {
    whatsapp: [{ id: thread, recordType: 'inbox_thread', provider: 'evolution', customer: 'Marina Alves', contactName: 'Marina', contactWaId: number, tags: [`wa:${number}`], messages: [{ id: 'antiga', direction: 'in', body: 'moro na Rua das Flores' }] } as WorkspaceRecordData],
    tasks: [{ id: task, type: 'sofia_human_handoff', createdByAgent: 'sofia', provider: 'evolution', contactName: 'Marina', contactWaId: number, summary: 'entregar na Rua das Flores', title: 'Atendimento Sofia - Marina' } as WorkspaceRecordData],
  };
  const move = (address: (row: WorkspaceRecordData) => Record<string, unknown> | undefined) => {
    for (const resource of Object.keys(rows)) rows[resource] = rows[resource]!.map((row) => ({ ...row, ...(row.contactWaId === undefined ? {} : address(row)) }) as WorkspaceRecordData);
  };
  const records = {
    list: vi.fn(async (input: { resource: string; page: number; pageSize: number; fields?: Record<string, string>; currentOwnerOnly?: boolean }) => {
      const found = (rows[input.resource] ?? []).filter((row) => !row.hidden && (!input.currentOwnerOnly || !String(row.contactWaId).startsWith('anterior:'))
        && Object.entries(input.fields ?? {}).every(([field, value]) => row[field] === value));
      return { items: found.slice(0, input.pageSize), total: found.length, page: input.page, pageSize: input.pageSize };
    }),
    get: vi.fn(async (input: { resource: string; id: string }) => (rows[input.resource] ?? []).find((row) => row.id === input.id)),
    create: vi.fn(async (input: { data: WorkspaceRecordData }) => ({ id: 'novo', ...input.data })),
    update: vi.fn(async (input: { data: WorkspaceRecordData }) => ({ id: 'x', ...input.data })),
  } as unknown as WorkspaceRecordsRepository;
  const party = { id: 'marina', roles: ['customer'], active: true, name: 'Marina Alves', phone: '(11) 98877-6655', mobile: null, tags: [], ownerId: null };
  const commercial = {
    parties: { list: async (_scope: unknown, query: { search?: string }) => {
      const wanted = query.search ?? '';
      const items = !wanted || party.name.includes(wanted) || party.phone.replace(/\D/gu, '').includes(wanted.replace(/\D/gu, '') || '-') ? [party] : [];
      return { items, total: items.length, page: 1, pageSize: 3 };
    } },
    formerOwners: async (_scope: unknown, contactId: string) => (changed && contactId === number ? ['MARINA'] : []),
  } as unknown as CommercialContextReaders;
  const audit = new InMemoryAiMemoryAuditRepository();
  const memory = new SofiaMemoryEngine(new QdrantMemoryService(ConfigService.fromEnv(validEnv()), new MemoryIndex()), new FakeEmbeddingProvider(8),
    { getRepository: async () => audit, health: async () => ({ status: 'fallback' }) } as unknown as AiMemoryAuditService);
  const build = (withCustomers: boolean) => new SofiaEnterpriseActionsService(records, undefined, async (target) => sofiaChatContextAccess(target.actorId ?? 'canal', owner), undefined, withCustomers ? commercial : undefined, undefined,
    async (_scope, messageId) => changed && messageId.startsWith('antiga'));
  const actions = build(true);
  let count = 0;
  const send = async (target: SofiaChannelRoute, from: string, text: string, messageId: string) => {
    const prompts: unknown[] = [];
    const service = new SofiaEnterpriseService(ConfigService.fromEnv(validEnv()),
      { resolveRoute: async () => target, hasConversationLog: async () => false, logConversation: async () => ({}), enqueueHuman: async () => ({}) } as unknown as SofiaOrchestratorService,
      memory, { generate: async (input) => { prompts.push(input.messages); return { provider: 'deepseek', text: `eco ${input.messages.at(-1)!.content}` }; } },
      undefined, build(false), { allowWithoutBillingInTest: true, maxContextItems: 20 });
    const event = { provider: target.provider, channel: 'x', channelKey: 'c', contactWaId: from, resolvedRoute: target, messages: [{ messageId, from, type: 'text', text }], statuses: [], rawEventHash: 'a' } as unknown as NormalizedWhatsAppInboundEvent;
    const decision = await service.process({ event, message: event.messages[0]! });
    return { seen: JSON.stringify((decision as { context?: unknown }).context ?? []) + JSON.stringify(prompts) };
  };
  return {
    rows, actions,
    staff: (text: string) => send(staffRoute, 'ana', text, `equipe-${count += 1}`),
    customer: (text: string) => send(channelRoute, number, text, `antiga-${count += 1}`),
    changeOwner: () => { changed = true; move((row) => ({ contactWaId: archivedAddress(change, String(row.id)), previousContactWaId: row.contactWaId })); },
    undo: () => { changed = false; move((row) => ({ contactWaId: row.previousContactWaId ?? row.contactWaId, previousContactWaId: undefined })); },
  };
}
