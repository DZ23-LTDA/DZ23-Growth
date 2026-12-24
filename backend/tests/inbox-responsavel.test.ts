import { describe, expect, it, vi } from 'vitest';

import { CompanyInboxPeople, InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';

import type { AccessAction, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InboxPersonRow } from '../api/src/inbox/index.js';

/*
 * FIX-F7-W2B (defeito 2): quem pode ser responsável por uma conversa. O acesso de cada pessoa sai do decisor real; só as linhas
 * do cadastro e o perfil são montados aqui. Postgres e HTTP: `f7-responsavel-da-conversa.integration.test.ts`. Dados SINTETICO.
 */
const scope = { tenantId: 't-sintetico', companyId: 'empresa-a' };
const actor = { ...scope, actorId: 'ana' };
const access = (actions: AccessAction[], ownOnly = false): EffectiveAccess => ({
  profileId: 'p', profileName: 'Perfil SINTETICO', isOwner: false, grants: actions.length ? [{ resource: 'inbox', actions, ownOnly }] : [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const PROFILES: Record<string, EffectiveAccess> = {
  ana: access(['view', 'create', 'edit']), bia: access(['view', 'edit'], true), caio: access(['view', 'create']), davi: access([]), eva: access(['view', 'edit']),
};
const person = (id: string, over: Partial<InboxPersonRow> = {}): InboxPersonRow => ({ id, name: `${id} SINTETICO`, tenantRole: 'operator', companyRole: 'operator', ...over });

function setup(rows = [person('ana'), person('bia'), person('caio'), person('davi'), person('eva', { companyRole: 'viewer' })]) {
  const repository = new InMemoryInboxRepository();
  repository.queues.push({ ...scope, id: 'fila', name: 'Fila SINTETICO', routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true });
  const effectiveFor = vi.fn(async (_tenant: string, _company: string, id: string) => PROFILES[id]!);
  const service = new InboxService(repository, undefined, undefined, new CompanyInboxPeople(async () => rows, { effectiveFor }));
  const member = (actorId: string, over: { capacity?: number; availability?: 'online' | 'busy' | 'offline' } = {}) => repository.members.push({ ...scope, id: `m-${actorId}`, teamId: 'equipe', queueId: 'fila', actorId, capacity: 5, availability: 'online', ...over });
  const open = () => service.create({ ...actor, queueId: 'fila', customerName: 'Cliente SINTETICO', channel: 'web_chat' });
  const give = async (assigneeActorId: string) => { const { id, version } = await open(); return service.update({ ...actor, id, expectedVersion: version, assigneeActorId }).then((row) => row.assigneeActorId, (error: { code: string; message: string }) => `${error.code}: ${error.message}`); };
  return { repository, service, member, open, give, effectiveFor };
}

describe('quem pode receber a conversa', () => {
  it('fila sem pessoas cadastradas: recebe quem é da empresa e pode atender, inclusive quem só vê as suas', async () => {
    const { give } = setup();
    expect([await give('ana'), await give('bia')]).toEqual(['ana', 'bia']);
  });

  it('sem Editar, sem acesso, papel que só lê, outra empresa e id que não existe: mesma recusa', async () => {
    const { give, repository } = setup();
    const refusals = [];
    for (const id of ['caio', 'davi', 'eva', 'pessoa-de-outra-empresa', 'nao-existe', 'Você']) refusals.push(await give(id));
    expect(new Set(refusals)).toEqual(new Set(['INBOX_ASSIGNEE_UNAVAILABLE: Esta pessoa não pode atender esta conversa.']));
    expect(repository.conversations.every((row) => row.assigneeActorId === undefined)).toBe(true);
  });

  it('fila com pessoas cadastradas: só elas, sem as ausentes e até o limite; nome digitado no cadastro não conta como pessoa', async () => {
    const t = setup();
    t.member('Nome Digitado');
    expect(await t.give('ana')).toBe('ana');
    t.member('bia', { capacity: 1 });
    expect(await t.give('ana')).toMatch(/^INBOX_ASSIGNEE_UNAVAILABLE: .*fila/u);
    expect(await t.give('bia')).toBe('bia');
    expect(await t.give('bia')).toMatch(/^INBOX_ASSIGNEE_AT_CAPACITY/u);
    t.repository.members.at(-1)!.availability = 'offline';
    expect(await t.give('bia')).toMatch(/^INBOX_ASSIGNEE_UNAVAILABLE/u);
  });

  it('sem pessoas cadastradas, vale o limite da fila', async () => {
    const { give } = setup();
    expect([await give('ana'), await give('ana'), await give('ana')]).toEqual(['ana', 'ana', expect.stringMatching(/^INBOX_ASSIGNEE_AT_CAPACITY/u)]);
  });

  it('a lista para transferir traz os mesmos que o servidor aceita', async () => {
    const t = setup();
    expect((await t.service.listAssignees(scope, 'fila')).map((row) => row.id)).toEqual(['ana', 'bia']);
    t.member('bia');
    expect(await t.service.listAssignees(scope, 'fila')).toEqual([{ id: 'bia', name: 'bia SINTETICO' }]);
    t.repository.members[0]!.availability = 'offline';
    expect(await t.service.listAssignees(scope, 'fila')).toEqual([]);
  });

  it('equipe desativada não conta: a fila volta a ser de quem pode atender, e reativar traz as pessoas de volta', async () => {
    const t = setup();
    t.repository.teams.push({ ...scope, id: 'equipe', queueId: 'fila', name: 'Equipe SINTETICO', active: true });
    t.member('bia');
    expect(await t.give('ana')).toMatch(/^INBOX_ASSIGNEE_UNAVAILABLE/u);
    await t.service.deleteTeam({ ...actor, id: 'equipe' });
    expect((await t.service.listAssignees(scope, 'fila')).map((row) => row.id)).toEqual(['ana', 'bia']);
    expect(await t.give('ana')).toBe('ana');
    await t.service.updateTeam({ ...actor, id: 'equipe', active: true });
    expect((await t.service.listAssignees(scope, 'fila')).map((row) => row.id)).toEqual(['bia']);
  });

  it('distribuição automática não entrega a conversa a quem só está em equipe desativada', async () => {
    const t = setup();
    t.repository.queues[0]!.routingMode = 'least_loaded';
    t.repository.teams.push({ ...scope, id: 'equipe', queueId: 'fila', name: 'Equipe SINTETICO', active: false });
    t.member('bia');
    expect((await t.open()).assigneeActorId).toBeUndefined();
  });

  it('distribuição automática não entrega a conversa a um nome digitado', async () => {
    const t = setup();
    t.repository.queues[0]!.routingMode = 'least_loaded';
    t.member('A Nome Digitado');
    expect((await t.open()).assigneeActorId).toBeUndefined();
    t.member('bia');
    expect((await t.open()).assigneeActorId).toBe('bia');
  });
});

describe('FIX-F7-W2C: cadastro de pessoas na fila', () => {
  const register = (t: ReturnType<typeof setup>, actorIdMember: string) => t.service.saveMember({ ...actor, teamId: 'equipe', queueId: 'fila', actorIdMember, capacity: 3, availability: 'online' })
    .then((row) => row.actorId, (error: { code: string; message: string; statusCode: number }) => `${error.statusCode} ${error.code}: ${error.message}`);
  const withTeam = () => { const t = setup(); t.repository.teams.push({ ...scope, id: 'equipe', queueId: 'fila', name: 'Equipe SINTETICO', active: true }); return t; };

  it('só entra quem é da empresa e pode atender; nome digitado, outra empresa, inexistente e sem acesso: mesma recusa, nada gravado', async () => {
    const t = withTeam();
    const refusals = [];
    for (const id of ['Maria Digitada', 'pessoa-de-outra-empresa', 'nao-existe', 'caio', 'davi', 'eva']) refusals.push(await register(t, id));
    expect(new Set(refusals)).toEqual(new Set(['409 INBOX_ASSIGNEE_UNAVAILABLE: Esta pessoa não pode atender pela empresa. Escolha alguém da lista.']));
    expect(t.repository.members).toEqual([]);
    expect([await register(t, 'ana'), await register(t, 'bia')]).toEqual(['ana', 'bia']);
  });

  it('a lista para escolher traz os mesmos que o cadastro aceita, mesmo com gente já na fila', async () => {
    const t = withTeam();
    t.member('bia');
    expect(await t.service.listAttendants(scope)).toEqual([{ id: 'ana', name: 'ana SINTETICO' }, { id: 'bia', name: 'bia SINTETICO' }]);
  });

  it('cadastro antigo com nome digitado continua na lista da fila e pode ser removido', async () => {
    const t = withTeam();
    t.member('Maria Digitada');
    expect((await t.service.listMembers(scope, 'fila')).map((row) => row.actorId)).toEqual(['Maria Digitada']);
    expect(await t.give('ana')).toBe('ana');
    expect(await t.service.deleteMember({ ...actor, id: 'm-Maria Digitada' })).toEqual({ deleted: true, changed: true });
    expect(await t.service.listMembers(scope, 'fila')).toEqual([]);
  });
});

describe('responsável antigo e disputa', () => {
  it('conversa antiga com "Você" ou id desconhecido continua aceitando mudança; trocar o responsável é conferido', async () => {
    const t = setup();
    for (const old of ['Você', '8a1f0000-0000-4000-8000-00000000dead']) {
      const { id } = await t.open();
      t.repository.conversations.find((row) => row.id === id)!.assigneeActorId = old;
      const resolved = await t.service.update({ ...actor, id, expectedVersion: 1, status: 'resolved', assigneeActorId: old });
      expect(resolved).toMatchObject({ status: 'resolved', assigneeActorId: old });
      expect(await t.service.update({ ...actor, id, expectedVersion: 2, assigneeActorId: 'ana' })).toMatchObject({ assigneeActorId: 'ana' });
    }
  });

  it('duas pessoas ao mesmo tempo: uma assume, a outra recebe o aviso de que mudou, mesmo com o limite dela cheio', async () => {
    const t = setup();
    const { id } = await t.open();
    const take = (actorId: string) => t.service.update({ ...scope, actorId, id, expectedVersion: 1, assigneeActorId: actorId, status: 'assigned' }).then(() => 'ok', (error: { code: string }) => error.code);
    expect((await Promise.all([take('ana'), take('bia')])).sort()).toEqual(['INBOX_VERSION_CONFLICT', 'ok']);
    await t.give('ana'); await t.give('ana');
    expect(await take('ana')).toBe('INBOX_VERSION_CONFLICT');
  });

  it('tirar o responsável continua valendo, sem consultar pessoas', async () => {
    const t = setup();
    const { id } = await t.open();
    await t.service.update({ ...actor, id, expectedVersion: 1, assigneeActorId: 'ana' });
    t.effectiveFor.mockClear();
    expect((await t.service.update({ ...actor, id, expectedVersion: 2, assigneeActorId: null })).assigneeActorId).toBeUndefined();
    expect(t.effectiveFor).not.toHaveBeenCalled();
  });
});
