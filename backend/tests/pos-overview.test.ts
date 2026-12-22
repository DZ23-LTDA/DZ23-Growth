import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { posOverviewRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-visao.js';
import { LONG_OPEN_SHIFT_HOURS, PosOverviewService, PostgresPosOverviewReader } from '../api/src/pos/overview/index.js';
import { ACCESS_TEST_MEMBER_IDS, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { SQL } from 'drizzle-orm';
import type { AccessAction, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { PosOverview, PosOverviewData, PosOverviewQuery, PosOverviewReader, PosOverviewScope } from '../api/src/pos/overview/index.js';

/*
 * F5-H3 (REQ-F5-110): leitura agregada do caixa para o Início e o sino — `GET /api/pos/v2/overview`: turnos abertos, os abertos há mais
 * de 14 h e as vendas offline com pendência, contados no servidor. Acesso decidido ANTES de ler qualquer coisa (403 primeiro), "só os
 * seus" só vê os turnos que abriu, unidade de negócio por lista (vazia = só sem unidade). Dados SINTETICOS.
 */
const NOW = new Date('2026-12-19T20:00:00.000Z');
const SHIFT_A = { id: 'turno-a', terminalId: 'term-1', terminalName: 'Caixa 1 SINTETICO', operator: 'Ana SINTETICO', openedAt: '2026-12-19T04:30:00.000Z' }; // 15 h 30 min
const SHIFT_B = { id: 'turno-b', terminalId: 'term-2', terminalName: 'Caixa 2 SINTETICO', operator: 'Beto SINTETICO', openedAt: '2026-12-19T05:59:59.999Z' }; // 14 h e 1 ms (MAIS de 14 h)

class FakeReader implements PosOverviewReader {
  readonly calls: Array<{ scope: PosOverviewScope; query: PosOverviewQuery }> = [];
  constructor(private readonly data: PosOverviewData) {}
  async read(scope: PosOverviewScope, query: PosOverviewQuery): Promise<PosOverviewData> {
    this.calls.push({ scope, query });
    return this.data;
  }
}

describe('F5-H3: serviço da visão do caixa', () => {
  const data: PosOverviewData = { openCount: 3, longOpenCount: 2, longOpen: [SHIFT_A, SHIFT_B], offlinePendingCount: 4 };

  it('devolve o que o servidor contou, com as horas de cada turno longo (inteiras, arredondadas para baixo) e o limite de 14 h', async () => {
    const reader = new FakeReader(data);
    const overview = await new PosOverviewService({ reader, now: () => NOW }).overview({ tenantId: 't', companyId: 'c', businessUnitIds: [] }, { ownerId: null });
    expect(LONG_OPEN_SHIFT_HOURS).toBe(14);
    expect(overview).toEqual({
      generatedAt: '2026-12-19T20:00:00.000Z',
      openShifts: {
        count: 3,
        longOpen: {
          thresholdHours: 14, count: 2,
          items: [{ ...SHIFT_A, hoursOpen: 15 }, { ...SHIFT_B, hoursOpen: 14 }],
        },
      },
      offlinePending: { count: 4 },
    });
    // A fronteira das 14 h é calculada no servidor (instante = agora − 14 h), nunca no navegador.
    expect(reader.calls[0]!.query).toEqual({ ownerId: null, longOpenBefore: '2026-12-19T06:00:00.000Z', itemLimit: 5 });
  });

  it('sem turno e sem pendência devolve zeros (zero real, não "indisponível")', async () => {
    const overview = await new PosOverviewService({ reader: new FakeReader({ openCount: 0, longOpenCount: 0, longOpen: [], offlinePendingCount: 0 }), now: () => NOW })
      .overview({ tenantId: 't', companyId: 'c', businessUnitIds: [] }, { ownerId: null });
    expect(overview.openShifts).toEqual({ count: 0, longOpen: { thresholdHours: 14, count: 0, items: [] } });
    expect(overview.offlinePending.count).toBe(0);
  });

  it('o recorte "só os seus" vai ao leitor como dono; a unidade vai SEMPRE como lista (vazia = só sem unidade)', async () => {
    const reader = new FakeReader(data);
    await new PosOverviewService({ reader, now: () => NOW }).overview({ tenantId: 't', companyId: 'c', businessUnitIds: [] }, { ownerId: 'u-caixa' });
    expect(reader.calls[0]!.query.ownerId).toBe('u-caixa');
    expect(reader.calls[0]!.scope.businessUnitIds).toEqual([]);
  });
});

describe('F5-H3: SQL da visão do caixa', () => {
  async function run(scope: PosOverviewScope, query: PosOverviewQuery) {
    const seen: SQL[] = [];
    const database = {
      withTenantScope: async (_scope: unknown, work: (tx: { execute: (query: SQL) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => work({
        execute: async (statement: SQL) => {
          seen.push(statement);
          // As três leituras, na ordem: contadores dos turnos, os turnos longos e as vendas offline pendentes.
          const answers = [[{ open_count: '2', long_open_count: '1' }], [{ id: 'turno-a', terminal_id: 'term-1', terminal_name: 'Caixa 1', operator: 'Ana', opened_at: new Date('2026-12-19T04:30:00.000Z') }], [{ offline_pending_count: '3' }]];
          return { rows: answers[seen.length - 1] ?? [] };
        },
      }),
    } as unknown as DatabaseService;
    const data = await new PostgresPosOverviewReader(database).read(scope, query);
    const dialect = new PgDialect();
    return { data, queries: seen.map((statement) => dialect.sqlToQuery(statement)) };
  }
  const base: PosOverviewQuery = { ownerId: null, longOpenBefore: '2026-12-19T06:00:00.000Z', itemLimit: 5 };

  it('conta turno aberto ou em fechamento (não apagado) e a venda offline com pendência de estoque ou recusada ainda sem resolver', async () => {
    const { data, queries } = await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, base);
    expect(data).toEqual({
      openCount: 2, longOpenCount: 1, offlinePendingCount: 3,
      longOpen: [{ id: 'turno-a', terminalId: 'term-1', terminalName: 'Caixa 1', operator: 'Ana', openedAt: '2026-12-19T04:30:00.000Z' }],
    });
    const text = queries.map((query) => query.sql).join('\n');
    expect(text).toContain('public.pos_cash_registers');
    expect(text).toContain("status IN ('aberto', 'fechando')");
    expect(text).toContain('deleted_at IS NULL');
    expect(text).toContain('public.pos_offline_sales');
    expect(text).toContain("state IN ('pendencia_estoque', 'recusada')");
    expect(text).toContain('resolved_at IS NULL');
    expect(text).toMatch(/ORDER BY r\.opened_at, r\.id/u);
  });

  it('unidade: lista vazia vira "só sem unidade" (nunca sem filtro); com unidades, a sem unidade e as da lista', async () => {
    const none = (await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, base)).queries.map((query) => query.sql).join('\n');
    expect(none).toContain('r.business_unit_id IS NULL');
    expect(none).not.toContain('ANY');
    const some = await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: ['d0000000-0000-4000-8000-000000000001'] }, base);
    expect(some.queries.map((query) => query.sql).join('\n')).toMatch(/r\.business_unit_id IS NULL OR r\.business_unit_id = ANY/u);
  });

  it('"só os seus": o turno é da pessoa que o abriu, e a venda offline é a do turno dela', async () => {
    const own = await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, { ...base, ownerId: 'u-caixa' });
    const text = own.queries.map((query) => query.sql).join('\n');
    expect(text).toContain('r.created_by = $');
    expect(own.queries.flatMap((query) => query.params)).toEqual(expect.arrayContaining(['u-caixa']));
    const all = (await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, base)).queries.map((query) => query.sql).join('\n');
    expect(all).not.toContain('r.created_by = $');
  });

  it('FIX-O9 D-02: "MAIS de 14 h" — o turno aberto há exatamente 14 h (opened_at = longOpenBefore) fica fora, na contagem e na lista', async () => {
    const { queries } = await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, base);
    const [counts, items] = queries;
    expect(counts!.sql).toMatch(/FILTER \(WHERE r\.opened_at < \$\d+::timestamptz\)/u);
    expect(items!.sql).toMatch(/AND r\.opened_at < \$\d+::timestamptz/u);
    expect(queries.map((query) => query.sql).join('\n')).not.toContain('opened_at <=');
    expect(counts!.params).toContain('2026-12-19T06:00:00.000Z');
  });

  it('a lista dos turnos longos nasce da mais antiga para a mais nova, com desempate por id', async () => {
    const { queries } = await run({ tenantId: 't1', companyId: 'c1', businessUnitIds: [] }, base);
    expect(queries.map((query) => query.sql).join('\n')).toMatch(/ORDER BY r\.opened_at, r\.id\s+LIMIT/u);
  });
});

describe('F5-H3: fragmento de acesso', () => {
  it('uma rota, decidida pelo perfil: caixa (pos) ver', () => {
    expect(posOverviewRouteAccess.name).toBe('f5-pdv-visao');
    expect(Object.keys(posOverviewRouteAccess.routes)).toEqual(['GET /api/pos/v2/overview']);
    expect(posOverviewRouteAccess.routes['GET /api/pos/v2/overview']).toMatchObject({ kind: 'profile', checks: [['pos', 'view']], probe: 'deny' });
  });
});

function accessFor(grants: Array<{ resource: AccessResource; actions: AccessAction[]; ownOnly: boolean }>, isOwner = false): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await context?.app.close();
  context = undefined;
});

async function appWith(options: { empty?: boolean; data?: PosOverviewData; modules?: boolean; ownerUnits?: string[] } = {}) {
  const reader = new FakeReader(options.data ?? { openCount: 1, longOpenCount: 1, longOpen: [SHIFT_A], offlinePendingCount: 2 });
  const members = accessTestMemberData();
  // Junção O9: a rota é registrada pelo app (opção `posOverview` do app de teste), com o leitor e o módulo deste cenário.
  context = await buildTestApp({}, {
    ...members,
    posOverview: {
      reader, now: () => NOW, requireModule: async () => { if (options.modules === false) throw Object.assign(new Error('Módulo PDV desligado.'), { statusCode: 403, code: 'MODULE_DISABLED' }); },
      ownerBusinessUnitIds: async () => options.ownerUnits ?? [],
    },
  });
  await context.app.ready();
  const profiles: Record<string, EffectiveAccess> = {
    'dono-1': accessFor([], true),
    'admin-1': accessFor([{ resource: 'pos', actions: ['view'], ownOnly: false }]),
    'vendedor-1': accessFor([{ resource: 'pos', actions: ['view', 'create'], ownOnly: true }]),
  };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    return profiles[request.actor?.id ?? ''] ?? EMPTY_ACCESS;
  });
  const send = (actor: string, url = '/api/pos/v2/overview') => sendAs(context!.app, actor, { method: 'GET', url });
  return { reader, send };
}

describe('F5-H3: GET /api/pos/v2/overview', () => {
  it('quem pode ver o caixa recebe os números do servidor, no envelope padrão', async () => {
    const { send } = await appWith();
    const response = await send('admin-1');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({
      generatedAt: '2026-12-19T20:00:00.000Z',
      openShifts: { count: 1, longOpen: { thresholdHours: 14, count: 1, items: [{ ...SHIFT_A, hoursOpen: 15 }] } },
      offlinePending: { count: 2 },
    });
  });

  it('FIX-O9 F-02: o 200 tem forma fechada — campo a mais não sai na resposta; faltar offlinePending (obrigatório) falha na serialização', async () => {
    const { send } = await appWith();
    const real = PosOverviewService.prototype.overview;
    const spy = vi.spyOn(PosOverviewService.prototype, 'overview').mockImplementation(async function (this: PosOverviewService, ...args) {
      const overview = await real.apply(this, args);
      const leaked = { ...overview, extra: 'vazado', openShifts: { ...overview.openShifts, extra: 1, longOpen: { ...overview.openShifts.longOpen, items: overview.openShifts.longOpen.items.map((item) => ({ ...item, extra: true })) } } };
      return leaked;
    });
    const response = await send('admin-1');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({
      generatedAt: '2026-12-19T20:00:00.000Z',
      openShifts: { count: 1, longOpen: { thresholdHours: 14, count: 1, items: [{ ...SHIFT_A, hoursOpen: 15 }] } },
      offlinePending: { count: 2 },
    });
    spy.mockImplementation(async function (this: PosOverviewService, ...args) {
      const { offlinePending: _omitted, ...rest } = await real.apply(this, args);
      return rest as unknown as PosOverview;
    });
    const missing = await send('admin-1');
    expect(missing.statusCode).toBe(500);
    expect(missing.body).not.toContain('Ana SINTETICO');
  });

  it('403 antes de ler a consulta e antes de qualquer leitura: perfil sem caixa, com corpo e consulta inválidos', async () => {
    const { send, reader } = await appWith({ empty: true });
    for (const url of ['/api/pos/v2/overview', '/api/pos/v2/overview?lixo=1']) {
      const response = await send('atendente-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
    expect(reader.calls).toEqual([]);
  });

  it('módulo PDV desligado: 403 antes de ler', async () => {
    const { send, reader } = await appWith({ modules: false });
    const response = await send('admin-1');
    expect(response.statusCode).toBe(403);
    expect(reader.calls).toEqual([]);
  });

  it('consulta com campo desconhecido é 400 (depois do acesso)', async () => {
    const { send } = await appWith();
    expect((await send('admin-1', '/api/pos/v2/overview?lixo=1')).statusCode).toBe(400);
  });

  it('"só os seus" (operador de caixa) lê só os turnos dele; quem vê a empresa inteira, todos', async () => {
    const { send, reader } = await appWith();
    expect((await send('vendedor-1')).statusCode).toBe(200);
    expect(reader.calls.at(-1)!.query.ownerId).toBe('vendedor-1');
    expect((await send('admin-1')).statusCode).toBe(200);
    expect(reader.calls.at(-1)!.query.ownerId).toBeNull();
    expect((await send('dono-1')).statusCode).toBe(200);
    expect(reader.calls.at(-1)!.query.ownerId).toBeNull();
  });

  it('unidade de negócio: a lista vai sempre como lista; o dono soma as unidades da empresa, mesmo sem vínculo', async () => {
    const UNIT = 'd0000000-0000-4000-8000-0000000000aa';
    const { send, reader } = await appWith({ ownerUnits: [UNIT] });
    await send('admin-1');
    expect(Array.isArray(reader.calls.at(-1)!.scope.businessUnitIds)).toBe(true);
    await send('dono-1');
    expect(reader.calls.at(-1)!.scope.businessUnitIds).toEqual([UNIT]);
  });

  it('todos os membros de teste sem concessão recebem 403 (nenhum vaza)', async () => {
    const { send } = await appWith({ empty: true });
    for (const member of ACCESS_TEST_MEMBER_IDS) expect((await send(member)).statusCode, member).toBe(403);
  });
});

