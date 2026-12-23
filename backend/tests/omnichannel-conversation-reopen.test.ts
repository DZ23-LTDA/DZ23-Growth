import { describe, expect, it } from 'vitest';

import { InMemoryInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';

/*
 * F7-A2 (R-F7-20): conversa reaberta nunca volta já atrasada. O prazo recomeça na mensagem nova, no
 * horário da fila; o responsável só fica se ainda for membro ativo e atender a fila. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-SINTETICO', companyId: 'company-SINTETICO' };
const actor = { ...scope, actorId: 'atendente' };
const PHONE = '5511987654321';
const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '18:00' }));
const CREATED = new Date('2027-01-04T13:00:00Z'); // segunda, 10:00 em São Paulo

async function fixture(options: { deadline?: boolean; staff?: Array<{ actorId: string; availability?: 'online' | 'busy' | 'offline' }>; active?: boolean | string[]; holidays?: string[]; receivedAt?: Date } = {}) {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'fila', name: 'SINTETICA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'America/Sao_Paulo', active: true });
  inbox.teams.push({ ...scope, id: 'equipe', queueId: 'fila', name: 'SINTETICA', active: true });
  inbox.members.push({ ...scope, id: 'membro', teamId: 'equipe', queueId: 'fila', actorId: 'ana', capacity: 5, availability: 'online' });
  inbox.businessHours.push(...weekdays.map((window, index) => ({ ...scope, ...window, id: `h${index}`, queueId: 'fila' })));
  inbox.holidays.push(...(options.holidays ?? []).map((holidayDate, index) => ({ ...scope, id: `f${index}`, queueId: 'fila', holidayDate, name: 'SINTETICO' })));
  const repository = new InMemoryOmnichannelRepository(inbox, { ...(options.receivedAt ? { now: () => options.receivedAt! } : { now: () => CREATED }), isActiveMember: (_scope, actorId) => (Array.isArray(options.active) ? options.active.includes(actorId) : options.active ?? true) });
  const service = new InboxService(inbox, () => CREATED, repository);
  const start = () => service.create({
    ...actor, queueId: 'fila', customerName: 'SINTETICO', channel: 'meta_whatsapp', recipient: { externalId: PHONE, displayName: 'SINTETICO' },
    ...(options.deadline === false ? {} : { schedule: { windows: weekdays, holidays: [], firstResponseMinutes: 30, resolutionMinutes: 120 } }),
  });
  const conversation = await start();
  await service.update({ ...actor, id: conversation.id, expectedVersion: 1, assigneeActorId: 'ana' });
  if (options.staff) inbox.members.splice(0, inbox.members.length, ...options.staff.map((person, index) => ({ ...scope, id: `s${index}`, teamId: 'equipe', queueId: 'fila', capacity: 5, availability: 'online' as const, ...person })));
  const resolve = async () => service.update({ ...actor, id: conversation.id, expectedVersion: (await shown()).version, status: 'resolved' });
  const shown = () => service.findConversation(scope, conversation.id);
  const receive = (id: string, occurredAt: Date) => new OmnichannelService(repository).ingest(scope, 'meta_whatsapp', 'fila', {
    providerMessageId: id, idempotencyKey: `meta:${id}`, providerConversationId: PHONE, sender: { externalId: PHONE }, kind: 'text', body: 'SINTETICO', occurredAt,
  });
  await resolve();
  return { inbox, service, start, resolve, shown, receive, audits: () => service.listAudit(scope, { action: 'conversation.reopened' }) };
}

describe('F7-A2 (R-F7-20): prazo da conversa reaberta', () => {
  it('mensagem fora do horário: o prazo recomeça na próxima abertura e o anterior fica na trilha', async () => {
    const f = await fixture();
    await f.receive('m1', new Date('2027-01-08T23:00:00Z')); // sexta, 20:00
    const reopened = await f.shown();
    expect(reopened.firstResponseDueAt?.toISOString()).toBe('2027-01-11T12:30:00.000Z'); // segunda, 09:30
    expect(reopened.resolutionDueAt?.toISOString()).toBe('2027-01-11T14:00:00.000Z'); // segunda, 11:00
    expect((await f.audits())[0]?.metadata).toMatchObject({
      previousFirstResponseDueAt: '2027-01-04T13:30:00.000Z', previousResolutionDueAt: '2027-01-04T15:00:00.000Z',
      firstResponseDueAt: '2027-01-11T12:30:00.000Z', firstResponseMinutes: 30, resolutionMinutes: 120,
    });
  });

  it('dentro do horário conta da mensagem; feriado da fila é pulado; a segunda reabertura mantém os mesmos 30 minutos', async () => {
    const f = await fixture({ holidays: ['2027-01-11'] });
    await f.receive('m1', new Date('2027-01-05T14:00:00Z')); // terça, 11:00
    expect((await f.shown()).firstResponseDueAt?.toISOString()).toBe('2027-01-05T14:30:00.000Z');
    await f.resolve();
    await f.receive('m2', new Date('2027-01-08T23:00:00Z'));
    expect((await f.shown()).firstResponseDueAt?.toISOString()).toBe('2027-01-12T12:30:00.000Z');
  });

  it('aviso entregue com dias de atraso: conta do recebimento, para não voltar já atrasada', async () => {
    const receivedAt = new Date('2027-01-07T14:00:00Z');
    const f = await fixture({ receivedAt });
    await f.receive('m1', new Date('2027-01-05T14:00:00Z'));
    expect((await f.shown()).firstResponseDueAt?.toISOString()).toBe('2027-01-07T14:30:00.000Z');
  });

  it('conversa que nunca teve prazo não ganha prazo inventado', async () => {
    const f = await fixture({ deadline: false });
    await f.receive('m1', new Date('2027-01-08T23:00:00Z'));
    expect(await f.shown()).not.toHaveProperty('firstResponseDueAt');
    expect((await f.audits())[0]?.metadata).not.toHaveProperty('firstResponseMinutes');
  });
});

describe('F7-A2 (R-F7-20): responsável da conversa reaberta', () => {
  it('membro ativo que atende a fila continua responsável', async () => {
    const f = await fixture();
    await f.receive('m1', new Date('2027-01-05T14:00:00Z'));
    expect(await f.shown()).toMatchObject({ status: 'open', assigneeActorId: 'ana' });
    expect((await f.audits())[0]?.metadata).not.toHaveProperty('fromAssigneeActorId');
  });

  // FIX-F7-W2C: a mesma regra do assumir. Fila sem ninguém cadastrado é de quem pode atender na empresa.
  it.each([['fila sem ninguém cadastrado', { staff: [] }], ['fila só com nome digitado', { staff: [{ actorId: 'Nome Digitado' }], active: ['ana'] }], ['cadastrada e ocupada', { staff: [{ actorId: 'ana', availability: 'busy' as const }] }]])('%s: quem ainda pode atender continua responsável', async (_label, options) => {
    const f = await fixture(options);
    await f.receive('m1', new Date('2027-01-05T14:00:00Z'));
    expect(await f.shown()).toMatchObject({ status: 'open', assigneeActorId: 'ana' });
  });

  it.each([['saiu da empresa', { active: false }], ['saiu da empresa, fila sem ninguém cadastrado', { active: false, staff: [] }], ['a fila agora é de outra pessoa', { staff: [{ actorId: 'bia' }] }], ['está ausente na fila', { staff: [{ actorId: 'ana', availability: 'offline' as const }] }]])('%s: volta para a fila sem responsável, com o anterior na trilha', async (_label, options) => {
    const f = await fixture(options);
    await f.receive('m1', new Date('2027-01-05T14:00:00Z'));
    expect(await f.shown()).not.toHaveProperty('assigneeActorId');
    expect((await f.audits())[0]?.metadata).toMatchObject({ fromAssigneeActorId: 'ana', toAssigneeActorId: null });
  });

  it('saída nova que reabre segue a mesma regra', async () => {
    const f = await fixture({ active: false });
    const again = await f.start();
    expect(again).toMatchObject({ status: 'open' });
    expect(again).not.toHaveProperty('assigneeActorId');
  });
});
