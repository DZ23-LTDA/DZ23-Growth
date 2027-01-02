import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryYearEndPending, readYearEndPending } from '../api/src/fiscal/alerts/year-end-pending.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { syntheticAccessKey } from './helpers/fiscal-issuance-fakes.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { SaleNoteMark, SaleNoteMarkStore } from '../api/src/fiscal/alerts/sale-note-marks.js';
import type { InMemoryYearEndRow } from '../api/src/fiscal/alerts/year-end-pending.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * PEND-226: a venda que não vai ter nota pelo DZ23 (nota por outro sistema ou dispensada). Aqui: rota, permissão própria (Notas fiscais:
 * aprovar), validação, trilha, histórico, desfazer e a migração. A consulta no Postgres está em r27-venda-sem-nota-aqui.integration.test.ts.
 * Dados SINTETICOS.
 */
const URL_PATH = '/api/fiscal/v2/sale-note-marks';
const SALE = '00000000-0000-4000-8000-000000000a01';
const POS = '00000000-0000-4000-8000-000000000a02';
const NOW = new Date('2027-01-04T15:00:00.000Z');
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };

function store(): SaleNoteMarkStore<undefined> & { rows: SaleNoteMark[]; units: Array<readonly string[] | null> } {
  const rows: SaleNoteMark[] = [];
  const units: Array<readonly string[] | null> = [];
  const known = new Map([[`vendas:${SALE}`, { salesDocumentId: SALE, posSaleId: null, label: '128' }], [`caixa:${POS}`, { salesDocumentId: null, posSaleId: POS, label: 'do caixa às 14:32' }]]);
  return {
    rows, units,
    transaction: async (_scope, seen, work) => { units.push(seen); return work(undefined); },
    findSale: async (_tx, _scope, _units, target) => known.get(`${target.source}:${target.saleId}`) ?? null,
    async insert(_tx, _scope, sale, input) {
      if (rows.some((row) => row.undoneAt === null && row.salesDocumentId === sale.salesDocumentId && row.posSaleId === sale.posSaleId)) return null;
      const row: SaleNoteMark = { id: `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, '0')}`, salesDocumentId: sale.salesDocumentId, posSaleId: sale.posSaleId, ...input, undoneBy: null, undoneAt: null, undoneReason: null };
      rows.push(row);
      return row;
    },
    find: async (_tx, _scope, id) => rows.find((row) => row.id === id) ?? null,
    async undo(_tx, _scope, id, undo) {
      const row = rows.find((item) => item.id === id && item.undoneAt === null);
      return row ? Object.assign(row, undo) : null;
    },
    list: async (_tx, _scope, sale) => rows.filter((row) => row.salesDocumentId === sale.salesDocumentId && row.posSaleId === sale.posSaleId).reverse(),
  };
}

function preset(actorId: AccessTestMember, change: (access: EffectiveAccess) => EffectiveAccess): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[actorId].preset];
  return change({
    profileId: `preset:${actorId}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  });
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

async function fixture(change: (access: EffectiveAccess) => EffectiveAccess = (access) => access) {
  const marks = store();
  const audits: Array<Record<string, unknown>> = [];
  const audit = { record: async (_request: unknown, event: Record<string, unknown>) => { audits.push(event); } };
  const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalBell: { marks, clock: { now: () => NOW }, audit } } as unknown as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember, change));
  closers.push(() => context.close());
  const post = (actor: AccessTestMember, payload: unknown, path = '') => sendAs(context.app, actor, { method: 'POST', url: `${URL_PATH}${path}`, payload: payload as object });
  return { app: context.app, marks, audits, post, get: (actor: AccessTestMember, search: string) => sendAs(context.app, actor, { method: 'GET', url: `${URL_PATH}${search}` }) };
}
const data = (response: { body: string }) => JSON.parse(response.body).data;
const outside = { source: 'vendas', saleId: SALE, kind: 'outro_sistema', reason: 'Nota emitida no sistema antigo da loja', documentNumber: '4512' };

describe('PEND-226: marcar que a venda não vai ter nota pelo DZ23', () => {
  it('o dono marca com motivo e número; a trilha guarda quem, a venda e o motivo; a resposta diz quem marcou', async () => {
    const { post, audits } = await fixture();
    const response = await post('dono-1', outside);
    expect(response.statusCode, response.body).toBe(201);
    expect(data(response).mark).toMatchObject({ kind: 'outro_sistema', reason: outside.reason, documentNumber: '4512', accessKey: null, createdBy: 'dono-1', createdAt: NOW.toISOString(), undoneAt: null });
    expect(audits).toEqual([expect.objectContaining({ action: 'fiscal.sale_note_mark.create', resource: 'fiscal_sale_note_marks', summary: 'Venda 128: nota emitida por outro sistema.' })]);
  });

  it('a venda do caixa que ainda não chegou em Vendas também pode ser marcada', async () => {
    const { post } = await fixture();
    const response = await post('dono-1', { source: 'caixa', saleId: POS, kind: 'dispensada', reason: 'Dispensada, conferido com o contador' });
    expect(response.statusCode, response.body).toBe(201);
    expect(data(response).mark).toMatchObject({ posSaleId: POS, salesDocumentId: null, kind: 'dispensada' });
  });

  it('chave só com o dígito certo; número e chave só na nota de outro sistema; motivo obrigatório; nada gravado quando recusa', async () => {
    const { post, marks, audits } = await fixture();
    const key = syntheticAccessKey('55', 7);
    for (const body of [
      { ...outside, reason: 'oi' }, { ...outside, reason: undefined }, { ...outside, accessKey: `${key.slice(0, 43)}${key.endsWith('0') ? '1' : '0'}` }, { ...outside, kind: 'dispensada' },
      { ...outside, kind: 'qualquer' }, { ...outside, extra: 1 }, { ...outside, saleId: 'x' }, { ...outside, source: 'pdv' },
    ]) expect((await post('dono-1', body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(marks.rows).toEqual([]);
    expect(audits).toEqual([]);
    const accepted = await post('dono-1', { ...outside, accessKey: key.replace(/(.{4})/gu, '$1 ') });
    expect(accepted.statusCode, accepted.body).toBe(201);
    expect(data(accepted).mark.accessKey).toBe(key);
  });

  it('venda que não existe (ou de outra empresa ou unidade) dá 404; marcar de novo dá 409 e não duplica', async () => {
    const { post, marks } = await fixture();
    const missing = await post('dono-1', { ...outside, saleId: POS });
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([404, 'SALE_NOTE_MARK_SALE_NOT_FOUND']);
    await post('dono-1', outside);
    const again = await post('dono-1', outside);
    expect([again.statusCode, errorCode(again.body)]).toEqual([409, 'SALE_NOTE_MARK_ALREADY_MARKED']);
    expect(marks.rows).toHaveLength(1);
  });

  it('desfazer pede motivo, vale uma vez e fica no histórico; depois a venda pode ser marcada de novo', async () => {
    const { post, get, audits } = await fixture();
    const id = data(await post('dono-1', outside)).mark.id as string;
    expect((await post('dono-1', {}, `/${id}/undo`)).statusCode).toBe(400);
    const undone = await post('dono-1', { reason: 'Marquei a venda errada' }, `/${id}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(data(undone).mark).toMatchObject({ id, undoneBy: 'dono-1', undoneReason: 'Marquei a venda errada', undoneAt: NOW.toISOString() });
    const twice = await post('dono-1', { reason: 'De novo, sem querer' }, `/${id}/undo`);
    expect([twice.statusCode, errorCode(twice.body)]).toEqual([409, 'SALE_NOTE_MARK_ALREADY_UNDONE']);
    const unknown = await post('dono-1', { reason: 'Não existe esta marcação' }, `/${POS}/undo`);
    expect([unknown.statusCode, errorCode(unknown.body)]).toEqual([404, 'SALE_NOTE_MARK_NOT_FOUND']);
    expect((await post('dono-1', outside)).statusCode).toBe(201);
    const history = data(await get('dono-1', `?source=vendas&saleId=${SALE}`)).marks as SaleNoteMark[];
    expect(history.map((mark) => mark.undoneAt === null)).toEqual([true, false]);
    expect(audits.map((event) => event.action)).toEqual(['fiscal.sale_note_mark.create', 'fiscal.sale_note_mark.undo', 'fiscal.sale_note_mark.create']);
  });

  it('permissão própria: emitir, corrigir ou ver notas não basta; com Aprovar em Notas fiscais, sim; "só os seus" não marca', async () => {
    const { post, get } = await fixture();
    for (const actor of ['vendedor-1', 'atendente-1'] as const) {
      const denied = await post(actor, outside);
      expect(denied.statusCode, actor).toBe(403);
      expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
    }
    expect((await get('vendedor-1', `?source=vendas&saleId=${SALE}`)).statusCode).toBe(403);
    const grant = (actions: Array<'view' | 'create' | 'edit' | 'approve'>, ownOnly = false) => (access: EffectiveAccess): EffectiveAccess => ({ ...access, isOwner: false, grants: [{ resource: 'fiscal', actions, ownOnly }, { resource: 'sales', actions: ['view'], ownOnly: false }] });
    const without = await fixture(grant(['view', 'create', 'edit']));
    expect((await without.post('vendedor-1', outside)).statusCode).toBe(403);
    const own = await fixture(grant(['view', 'approve'], true));
    expect((await own.post('vendedor-1', outside)).statusCode).toBe(403);
    const allowed = await fixture(grant(['view', 'approve']));
    expect((await allowed.post('vendedor-1', outside)).statusCode).toBe(201);
    // Quem não é dono só alcança as unidades dele; o dono, todas.
    expect(allowed.marks.units.at(-1)).toEqual([]);
    expect(await (async () => { const owner = await fixture(); await owner.post('dono-1', outside); return owner.marks.units.at(-1); })()).toBeNull();
  });

  it('sem sessão, 401', async () => {
    const { app } = await fixture();
    expect((await app.inject({ method: 'POST', url: URL_PATH, payload: outside })).statusCode).toBe(401);
  });
});

describe('PEND-226: a venda marcada no aviso de fim de ano', () => {
  const row = (n: number, overrides: Partial<InMemoryYearEndRow> = {}): InMemoryYearEndRow => ({
    ...SCOPE, saleId: `00000000-0000-4000-8000-0000000007${String(n).padStart(2, '0')}`, number: String(n), origin: 'manual', factDate: '2026-12-10', totalCents: 10_000, missingCents: 10_000, partyName: null,
    situation: 'sem_nota', missing: ['produto'], ownerId: 'dono-1', businessUnitId: null, ...overrides,
  });
  const mark = { id: 'm1', kind: 'dispensada' as const, reason: 'Dispensada de nota', documentNumber: null, accessKey: null, createdBy: 'dono-1', createdAt: NOW.toISOString() };
  const read = (situation: 'pendentes' | 'marcada', rows: InMemoryYearEndRow[]) => readYearEndPending({ source: inMemoryYearEndPending(rows), gates: productionReleaseGates, clock: { now: () => new Date('2026-12-26T15:00:00.000Z') } },
    SCOPE, { owner: null, businessUnitIds: null, situation, limit: 50, offset: 0 });

  it('sai da conta e do aviso, aparece à parte e o filtro mostra quem marcou', async () => {
    const rows = [row(1), row(2, { mark, missingCents: 4_000 })];
    expect(await read('pendentes', rows)).toMatchObject({ pending: { count: 1, cents: 10_000 }, summary: { sem_nota: { count: 1 } }, marked: { count: 1, cents: 4_000 }, total: 1, items: [{ number: '1' }] });
    expect(await read('marcada', rows)).toMatchObject({ total: 1, items: [{ number: '2', mark }] });
    expect(await read('pendentes', [row(2, { mark })])).toMatchObject({ notify: false, pending: { count: 0 } });
  });
});

describe('PEND-226: migração 20261228000340', () => {
  const read = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20261228000340_r27_venda_sem_nota_aqui.sql`, import.meta.url), 'utf8')
    .replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

  it('só cria: tabela com isolamento por empresa, sem apagar e com UPDATE só no desfazer', () => {
    const up = read('');
    expect(up.match(/^CREATE TABLE .+$/gmu)).toEqual(['CREATE TABLE public.fiscal_sale_note_marks (']);
    expect(up).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE|DROP)\b/imu);
    expect(up.match(/^ALTER TABLE .+$/gmu)!.every((line) => line.includes('public.fiscal_sale_note_marks'))).toBe(true);
    for (const piece of ['ENABLE ROW LEVEL SECURITY', 'FORCE ROW LEVEL SECURITY', 'GRANT SELECT, INSERT ON TABLE public.fiscal_sale_note_marks TO dz23_app;', 'GRANT UPDATE (undone_by, undone_at, undone_reason)']) expect(up).toContain(piece);
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('down: confere o papel, a transação e os dados antes de apagar', () => {
    const down = read('down/');
    const order = ['MIGRATION_ROLE', 'DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS', 'DROP TABLE'].map((piece) => down.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});