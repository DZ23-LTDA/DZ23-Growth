import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryYearEndPending, readYearEndPending, yearEndPhase, yearEndWindow } from '../api/src/fiscal/alerts/year-end-pending.js';
import { createReleaseGates, productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { syntheticProof } from './helpers/r27-prova.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InMemoryYearEndRow, YearEndPendingView } from '../api/src/fiscal/alerts/year-end-pending.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * R27-AVISO (R-27-33): vendas com data de antes da virada que ainda estão sem nota. Aqui: a janela, a virada pelo fuso da
 * empresa, os textos de fase e a rota (perfil, "só os seus", unidade, filtro, páginas). A consulta no Postgres está em
 * r27-aviso-vendas-sem-nota.integration.test.ts. Dados SINTETICOS.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const URL_PATH = '/api/fiscal/v2/alerts/year-end-pending';
const UNIT = '00000000-0000-4000-8000-0000000000f1';
const saleId = (n: number) => `00000000-0000-4000-8000-0000000007${String(n).padStart(2, '0')}`;

function row(n: number, overrides: Partial<InMemoryYearEndRow> = {}): InMemoryYearEndRow {
  return {
    ...SCOPE, saleId: saleId(n), number: String(n), origin: 'manual', factDate: '2026-12-10', totalCents: 10_000, missingCents: 10_000, partyName: `Cliente ${n} SINTETICO`,
    situation: 'sem_nota', missing: ['produto'], ownerId: 'dono-1', businessUnitId: null, ...overrides,
  };
}

const ROWS: InMemoryYearEndRow[] = [
  row(1, { ownerId: 'vendedor-1', factDate: '2026-12-20' }),
  row(2, { situation: 'rejeitada', missingCents: 5_005, factDate: '2026-12-15' }),
  row(3, { situation: 'nota_de_teste', missingCents: 1, factDate: '2026-11-02' }),
  row(4, { situation: 'em_processamento', missingCents: 900 }),
  row(5, { situation: 'sem_configuracao', missingCents: 7_700, factDate: '2026-02-01' }),
  row(6, { ownerId: 'vendedor-1', businessUnitId: UNIT, factDate: '2026-12-01', missingCents: 300 }),
  row(7, { companyId: 'company-2', missingCents: 999_999 }),
  row(8, { tenantId: 'tenant-outro', missingCents: 999_999 }),
];

const query = { owner: null, businessUnitIds: null, situation: 'pendentes', limit: 50, offset: 0 } as const;
const readAt = (instant: string, options: { timeZone?: string; rows?: InMemoryYearEndRow[]; issuesNotes?: boolean; gates?: typeof productionReleaseGates } = {}) =>
  readYearEndPending({
    source: inMemoryYearEndPending(options.rows ?? ROWS, { ...(options.timeZone ? { timeZone: options.timeZone } : {}), ...(options.issuesNotes === undefined ? {} : { issuesNotes: options.issuesNotes }) }),
    gates: options.gates ?? productionReleaseGates, clock: { now: () => new Date(instant) },
  }, SCOPE, query);

describe('R27-AVISO: janela e virada', () => {
  it('a janela sai da data da trava: o ano que termina na véspera dela, com o sino a partir do mês anterior', () => {
    expect(yearEndWindow('2027-01-01')).toEqual({ from: '2026-01-01', startsOn: '2027-01-01', deadline: '2026-12-31', showFrom: '2026-12-01' });
    expect(yearEndWindow('2028-03-01')).toEqual({ from: '2028-01-01', startsOn: '2028-03-01', deadline: '2028-02-29', showFrom: '2028-02-01' });
  });

  it('o código não escreve o ano da virada: ele vem do arquivo da trava', () => {
    const source = readFileSync(new URL('../api/src/fiscal/alerts/year-end-pending.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '').replace(/\/\/.*$/gmu, '');
    expect(source).not.toMatch(/\b20\d{2}\b/u);
  });

  it('São Paulo: às 23h59 de 31/12 ainda é antes da virada; um minuto depois, travada', async () => {
    expect(await readAt('2027-01-01T02:59:59.000Z')).toMatchObject({ today: '2026-12-31', phase: 'antes_da_virada', notify: true });
    expect(await readAt('2027-01-01T03:00:00.000Z')).toMatchObject({ today: '2027-01-01', phase: 'travada', notify: true });
  });

  it('Manaus vira uma hora depois de São Paulo', async () => {
    const zone = { timeZone: 'America/Manaus' };
    expect(await readAt('2027-01-01T03:30:00.000Z', zone)).toMatchObject({ today: '2026-12-31', phase: 'antes_da_virada' });
    expect(await readAt('2027-01-01T03:59:59.000Z', zone)).toMatchObject({ today: '2026-12-31', phase: 'antes_da_virada' });
    expect(await readAt('2027-01-01T04:00:00.000Z', zone)).toMatchObject({ today: '2027-01-01', phase: 'travada' });
  });

  it('o sino começa em 1º de dezembro no fuso da empresa; antes disso a consulta responde, mas não avisa', async () => {
    expect(await readAt('2026-12-01T02:59:59.000Z')).toMatchObject({ today: '2026-11-30', notify: false, pending: { count: 4 } });
    expect(await readAt('2026-12-01T03:00:00.000Z')).toMatchObject({ today: '2026-12-01', notify: true });
  });

  it('depois da virada só sai de "travada" quando a NF-e e a NFC-e têm liberação de nota tardia válida para produção', () => {
    const file = JSON.parse(readFileSync(new URL('../data/liberacao-fiscal/reforma-2027.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    const proofs: Record<string, ReturnType<typeof syntheticProof>> = { nfe: syntheticProof({ model: '55' }), nfce: syntheticProof({ model: '65' }) };
    const line = (modelo: string) => ({ operacao: 'nota_tardia', contribuinte: 'simples_guia_unica', modelo, emissores: ['open_notas_br'], evidencia: 'prova SINTETICA', liberadoEm: '2027-01-12', validaAte: '2027-01-31',
      producao: proofs[modelo]!.producao });
    const gates = (...models: string[]) => createReleaseGates({ ...file, liberacoesOperacaoAnterior: models.map(line) }, '2027-01-15', models.map((modelo) => proofs[modelo]!.retorno));
    expect(yearEndPhase(gates('nfe'), '2027-01-10')).toBe('travada');
    expect(yearEndPhase(gates('nfe', 'nfce'), '2027-01-10')).toBe('liberada');
    expect(yearEndPhase(createReleaseGates({ ...file, liberacoesOperacaoAnterior: ['nfe', 'nfce'].map((modelo) => ({ ...line(modelo), producao: undefined })) }), '2027-01-10')).toBe('travada');
    expect(yearEndPhase(gates('nfe', 'nfce'), '2027-02-01')).toBe('travada');
  });
});

describe('R27-AVISO: o que conta', () => {
  it('pendente = sem nota, rejeitada e nota só de teste; em processamento e sem configuração vêm à parte', async () => {
    const view = await readAt('2026-12-22T15:00:00.000Z');
    expect(view.pending).toEqual({ count: 4, cents: 15_306 });
    expect(view.summary).toEqual({
      sem_nota: { count: 2, cents: 10_300 }, rejeitada: { count: 1, cents: 5_005 }, nota_de_teste: { count: 1, cents: 1 },
      em_processamento: { count: 1, cents: 900 }, sem_configuracao: { count: 1, cents: 7_700 },
    });
    expect(view.items.map((item) => item.number)).toEqual(['1', '2', '6', '3']);
    expect(view.items[0]).toEqual({
      saleId: saleId(1), number: '1', origin: 'manual', factDate: '2026-12-20', totalCents: 10_000, missingCents: 10_000, partyName: 'Cliente 1 SINTETICO', situation: 'sem_nota', missing: ['produto'],
    });
  });

  it('só nota em processamento, nada pendente ou empresa que não emite nota: o sino não avisa', async () => {
    const december = '2026-12-22T15:00:00.000Z';
    expect(await readAt(december, { rows: [row(4, { situation: 'em_processamento' })] })).toMatchObject({ notify: false, pending: { count: 0, cents: 0 }, summary: { em_processamento: { count: 1 } } });
    expect(await readAt(december, { rows: [] })).toMatchObject({ notify: false, total: 0, items: [] });
    const none = await readAt(december, { issuesNotes: false });
    expect(none).toMatchObject({ issuesNotes: false, notify: false, pending: { count: 0, cents: 0 }, total: 0, items: [] });
  });
});

describe('R27-AVISO: rota', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length) await closers.pop()!();
  });

  function preset(actorId: AccessTestMember): EffectiveAccess {
    const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[actorId].preset];
    return {
      profileId: `preset:${actorId}`, profileName: profile.name, isOwner: profile.isOwner,
      grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
  }

  async function fixture(rows: InMemoryYearEndRow[] = ROWS) {
    const yearEnd = inMemoryYearEndPending(rows);
    const context = await buildTestApp({}, { ...accessTestMemberData(), fiscalBell: { yearEnd, clock: { now: () => new Date('2026-12-22T15:00:00.000Z') } } } as Parameters<typeof buildTestApp>[1]);
    await context.app.ready();
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => preset((request.actor?.id ?? '') as AccessTestMember));
    closers.push(() => context.close());
    return { app: context.app, yearEnd, get: (actor: AccessTestMember, search = '') => sendAs(context.app, actor, { method: 'GET', url: `${URL_PATH}${search}` }) };
  }
  const data = (response: { body: string }) => JSON.parse(response.body).data as YearEndPendingView;

  it('o dono vê todas as vendas da empresa dele, e só dela, com resumo, prazo e página', async () => {
    const { get, yearEnd } = await fixture();
    const response = await get('dono-1', '?limit=1&offset=1');
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toMatchObject({
      phase: 'antes_da_virada', today: '2026-12-22', deadline: '2026-12-31', startsOn: '2027-01-01', notify: true, pending: { count: 4, cents: 15_306 }, total: 4, limit: 1, offset: 1,
      items: [{ number: '2', situation: 'rejeitada' }],
    });
    expect(yearEnd.calls.at(-1)).toMatchObject({ owner: null, businessUnitIds: null });
  });

  it('quem só vê as próprias vendas recebe só as dele, e nunca a de uma unidade que não é a dele', async () => {
    const { get, yearEnd } = await fixture();
    const response = await get('vendedor-1');
    expect(response.statusCode, response.body).toBe(200);
    expect(data(response)).toMatchObject({ pending: { count: 1, cents: 10_000 }, total: 1, items: [{ number: '1' }] });
    expect(yearEnd.calls.at(-1)).toMatchObject({ owner: 'vendedor-1', businessUnitIds: [] });
  });

  it('o filtro de situação muda a lista e não muda o resumo', async () => {
    const { get } = await fixture();
    const response = data(await get('dono-1', '?situation=em_processamento'));
    expect(response).toMatchObject({ total: 1, pending: { count: 4 }, items: [{ number: '4', situation: 'em_processamento' }] });
    expect(data(await get('dono-1', '?situation=sem_configuracao'))).toMatchObject({ total: 1, items: [{ number: '5' }] });
  });

  it('o contrato da API declara os filtros e o formato da resposta, e a resposta sai com todos os campos', async () => {
    const { app, get } = await fixture();
    const operation = JSON.parse(JSON.stringify(app.swagger())).paths[URL_PATH].get;
    expect(operation.parameters.map((item: { name: string; in: string; required?: boolean }) => [item.name, item.in, item.required ?? false])).toEqual([['situation', 'query', false], ['limit', 'query', false], ['offset', 'query', false], ['since', 'query', false], ['until', 'query', false]]);
    expect(operation.parameters[0].schema.enum).toEqual(['pendentes', 'sem_nota', 'rejeitada', 'nota_de_teste', 'em_processamento', 'sem_configuracao', 'marcada']); // PEND-226: filtro novo
    expect(operation.parameters[1].schema).toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 50 });
    const schema = operation.responses['200'].content['application/json'].schema.properties.data;
    const body = data(await get('dono-1'));
    expect(Object.keys(body).sort()).toEqual([...schema.required].sort());
    expect(Object.keys(body).sort()).toEqual(Object.keys(schema.properties).sort());
    expect(Object.keys(body.items[0]!).sort()).toEqual([...schema.properties.items.items.required].sort()); // PEND-226: inSales e mark só vêm quando existem
    expect(Object.keys(body.summary).sort()).toEqual(Object.keys(schema.properties.summary.properties).sort());
    expect(body.items.some((item) => typeof item.totalCents === 'number' && item.missing.length > 0)).toBe(true);
  });

  it('R27 (REV2): as marcadas vêm de qualquer data, com filtro De/Até; o filtro fora de data real → 400', async () => {
    const mark = { id: 'm-1', kind: 'outro_sistema', reason: 'Sistema antigo SINTETICO', documentNumber: '1', accessKey: null, createdBy: 'dono-1', createdAt: '2026-12-26T15:00:00.000Z' } as NonNullable<InMemoryYearEndRow['mark']>;
    const { yearEnd, get } = await fixture([...ROWS, row(20, { mark, factDate: '2025-06-01' }), row(21, { mark, factDate: '2027-01-02', situation: 'rejeitada' })]);
    const numbers = async (search: string) => data(await get('dono-1', `?situation=marcada${search}`)).items.map((item) => item.number).sort();
    expect(await numbers('')).toEqual(['20', '21']);
    expect(await numbers('&since=2027-01-01')).toEqual(['21']);
    expect(await numbers('&until=2026-12-31')).toEqual(['20']);
    expect(yearEnd.calls.at(-1)).toMatchObject({ until: '2026-12-31' });
    for (const search of ['?since=2026-02-30', '?until=ontem']) expect((await get('dono-1', search)).statusCode, search).toBe(400);
  });

  it('filtro fora do formato → 400; perfil sem notas fiscais → 403; sem sessão → 401', async () => {
    const { app, get } = await fixture();
    for (const search of ['?limit=0', '?limit=101', '?offset=-1', '?offset=1.5', '?situation=outra', '?companyId=company-2']) {
      expect((await get('dono-1', search)).statusCode, search).toBe(400);
    }
    const denied = await get('atendente-1');
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toMatch(/^ACCESS_/u);
    expect((await app.inject({ method: 'GET', url: URL_PATH })).statusCode).toBe(401);
  });
});