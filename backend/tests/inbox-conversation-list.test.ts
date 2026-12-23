import { describe, expect, it } from 'vitest';

import { PostgresConversationListRepository, decodeListCursor, encodeListCursor, firstResponseDueAt, isLate } from '../api/src/inbox/links/conversation-list.repository.js';

import type { ConversationListFilter } from '../api/src/inbox/links/conversation-list.repository.js';

/* F7-B2: cursor da lista e prazo da primeira resposta (R-F7-22). As páginas no banco estão em f7-conversa-negocio.integration.test.ts. */
const ID = '7f1c0000-0000-4000-8000-0000000000c1';
const POSITION = { asOf: '2026-12-14 12:00:00.123456+00', at: '2026-12-14 11:59:59.000001+00', id: ID };
const errorOf = (work: () => unknown) => { try { work(); return 'sem erro'; } catch (error) { return `${(error as { statusCode: number }).statusCode} ${(error as { code: string }).code}`; } };

describe('F7-B2: cursor da lista de conversas', () => {
  it('vai e volta com os microssegundos do banco', () => {
    const filter: ConversationListFilter = { status: 'open', assigneeActorId: null };
    expect(decodeListCursor(encodeListCursor(POSITION, filter), filter)).toEqual(POSITION);
  });

  it('filtro trocado, cursor cortado ou inventado → 400', () => {
    const cursor = encodeListCursor(POSITION, { status: 'open' });
    const forged = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const [value, filter] of [[cursor, { status: 'pending' }], [cursor, {}], [cursor.slice(0, -5), { status: 'open' }], ['x', {}], [forged(null), {}],
      [forged({ v: 1, ...POSITION, at: "agora'); DROP" }), {}]] as Array<[string, ConversationListFilter]>) {
      expect(errorOf(() => decodeListCursor(value, filter))).toBe('400 INBOX_CURSOR_INVALID');
    }
  });
});

describe('F7-B2 (R-F7-22): tempo de primeira resposta da fila', () => {
  // 14/12/2026 é segunda-feira. Horário do banco vem com segundos.
  const weekdays = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '08:00:00', closesAt: '18:00:00' }));
  const due = (startsAt: string, over: Partial<Parameters<typeof firstResponseDueAt>[0]> = {}) => firstResponseDueAt({
    minutes: 60, timezone: 'America/Sao_Paulo', windows: weekdays, holidays: [], startsAt: new Date(startsAt), receivedAt: new Date(startsAt), ...over,
  })?.toISOString() ?? null;

  it('conta só o horário de atendimento, no fuso da empresa', () => {
    expect(due('2026-12-14T13:00:00.000Z')).toBe('2026-12-14T14:00:00.000Z');
    // 17h30 em São Paulo: 30 minutos hoje e 30 amanhã. Em Manaus ainda são 16h30.
    expect(due('2026-12-14T20:30:00.000Z')).toBe('2026-12-15T11:30:00.000Z');
    expect(due('2026-12-14T20:30:00.000Z', { timezone: 'America/Manaus' })).toBe('2026-12-14T21:30:00.000Z');
  });

  it('pula fim de semana e feriado; fila sem horário atende sempre', () => {
    expect(due('2026-12-18T20:30:00.000Z')).toBe('2026-12-21T11:30:00.000Z');
    expect(due('2026-12-18T20:30:00.000Z', { holidays: ['2026-12-21'] })).toBe('2026-12-22T11:30:00.000Z');
    expect(due('2026-12-19T20:30:00.000Z', { windows: [] })).toBe('2026-12-19T21:30:00.000Z');
  });

  it('sem tempo configurado, ou fila que nunca abre: sem prazo', () => {
    expect(due('2026-12-14T13:00:00.000Z', { minutes: null })).toBeNull();
    expect(due('2026-12-14T13:00:00.000Z', { windows: [{ weekday: 1, opensAt: '08:00', closesAt: '08:00' }] })).toBeNull();
  });

  it('aviso que chegou atrasado não nasce vencido', () => {
    expect(due('2026-12-14T13:00:00.000Z', { receivedAt: new Date('2026-12-14T16:00:00.000Z') })).toBe('2026-12-14T17:00:00.000Z');
  });

  it('atraso: vazio sem prazo; conta até a resposta, ou até agora', () => {
    const [before, limit, after] = ['2026-12-14T13:59:00.000Z', '2026-12-14T14:00:00.000Z', '2026-12-14T14:01:00.000Z'].map((value) => new Date(value)) as [Date, Date, Date];
    expect([isLate(null, null, after), isLate(limit, null, before), isLate(limit, null, after), isLate(limit, before, after), isLate(limit, after, after)]).toEqual([null, false, true, false, true]);
  });
});

describe('FIX-F7-W2: relógio da lista', () => {
  it('o atraso é medido no relógio recebido, não no do processo', async () => {
    const row = {
      id: 'c-1', customer_name: 'Cliente SINTETICO', channel: 'web_chat', status: 'open', priority: 'normal', queue_id: 'q-1', assignee_actor_id: null, version: 1, unread_count: 0,
      created_at: '2020-01-01T10:00:00.000Z', first_response_due_at: '2020-01-01T12:00:00.000Z', first_responded_at: null, resolution_due_at: null, resolved_at: null, as_of: '', at: '2020-01-01 10:00:00+00',
    };
    const database = { withTenantScope: async (_scope: unknown, work: (tx: unknown) => Promise<unknown>) => work({ execute: async () => ({ rows: [row] }) }) } as never;
    const late = async (now: string) => (await new PostgresConversationListRepository(database, () => new Date(now)).page({ tenantId: 't', companyId: 'c' }, { filter: {}, limit: 10 })).items[0]!.firstResponseLate;
    expect(await late('2020-01-01T11:59:59.000Z')).toBe(false);
    expect(await late('2020-01-01T12:00:01.000Z')).toBe(true);
  });
});
