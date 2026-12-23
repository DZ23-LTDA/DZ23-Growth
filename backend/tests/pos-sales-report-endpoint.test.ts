import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { F5_OWN_SCOPE } from '../api/src/access-control/route-inventory/f5-own-scope.js';
import { posSalesReportRouteAccess } from '../api/src/access-control/route-inventory/f5-pdv-relatorio.js';
import { ACCESS_TEST_MEMBER_IDS, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { AccessAction, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { PosSalesReportReadQuery, PosSalesReportReadResult, PosSalesReportReader, PosSalesReportScope } from '../api/src/pos/reports/index.js';

/*
 * F5-R1: rotas do relatório de vendas do caixa (`GET /api/pos/v2/reports/sales` e `.csv`). Acesso decidido ANTES de ler a consulta e
 * qualquer dado (403 primeiro, "caixa: ver" + módulo PDV ligado), zod estrito (400), "só os seus" pelo dono do turno (pedir outro
 * vendedor = 404), unidade de negócio por lista e o dono vendo todas. Junção: registrada pelo app real, fragmento e escopo F5. SINTETICO.
 */
const NOW = new Date('2026-12-19T20:00:00.000Z');
const SALES = '/api/pos/v2/reports/sales';
const CSV = '/api/pos/v2/reports/sales.csv';
const PERIOD = 'from=2026-12-01&to=2026-12-19';
const SHIFT = 'a0000000-0000-4000-8000-000000000001';
const TERMINAL = 'b0000000-0000-4000-8000-000000000002';

class FakeReader implements PosSalesReportReader {
  readonly calls: Array<{ scope: PosSalesReportScope; query: PosSalesReportReadQuery }> = [];
  constructor(private readonly result: PosSalesReportReadResult) {}
  async read(scope: PosSalesReportScope, query: PosSalesReportReadQuery): Promise<PosSalesReportReadResult> {
    this.calls.push({ scope, query });
    return this.result;
  }
}

const OK: PosSalesReportReadResult = {
  kind: 'ok',
  sales: [{
    id: 'v1', createdAt: '2026-12-18T13:00:00.000Z', status: 'concluida', ownerId: 'vendedor-1', operator: 'Vera SINTETICO', vendor: null, clientId: null,
    terminalId: TERMINAL, terminalName: 'Caixa 1 SINTETICO', shiftId: SHIFT, totalCents: 1000, discountCents: 0, changeCents: 0,
  }],
  items: [{ saleId: 'v1', productId: 'p1', name: 'Pão SINTETICO', qtyMilli: 1000, unitPriceCents: 1000, discountCents: 0 }],
  payments: [{ saleId: 'v1', method: 'pix', amountCents: 1000 }],
};

function accessFor(grants: Array<{ resource: AccessResource; actions: AccessAction[]; ownOnly: boolean }>, isOwner = false): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await context?.app.close();
  context = undefined;
});

async function appWith(options: { empty?: boolean; result?: PosSalesReportReadResult; modules?: boolean; ownerUnits?: string[] } = {}) {
  const reader = new FakeReader(options.result ?? OK);
  context = await buildTestApp({}, {
    ...accessTestMemberData(),
    posReports: {
      reader, now: () => NOW, ownerBusinessUnitIds: async () => options.ownerUnits ?? [],
      requireModule: async () => { if (options.modules === false) throw Object.assign(new Error('Módulo PDV desligado.'), { statusCode: 403, code: 'MODULE_DISABLED' }); },
    },
  });
  await context.app.ready();
  const profiles: Record<string, EffectiveAccess> = {
    'dono-1': accessFor([], true),
    'admin-1': accessFor([{ resource: 'pos', actions: ['view'], ownOnly: false }]),
    'vendedor-1': accessFor([{ resource: 'pos', actions: ['view', 'create', 'edit'], ownOnly: true }]),
  };
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    return profiles[request.actor?.id ?? ''] ?? EMPTY_ACCESS;
  });
  const send = (actor: string, url: string) => sendAs(context!.app, actor, { method: 'GET', url });
  return { reader, send };
}

describe('F5-R1: GET /api/pos/v2/reports/sales', () => {
  it('quem vê o caixa recebe o relatório calculado no servidor, no envelope padrão', async () => {
    const { send, reader } = await appWith();
    const response = await send('admin-1', `${SALES}?${PERIOD}`);
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      from: '2026-12-01', to: '2026-12-19', timeZone: 'America/Sao_Paulo', generatedAt: '2026-12-19T20:00:00.000Z', ownOnly: false,
      filters: { shiftId: null, terminalId: null, sellerId: null },
      totals: { salesCount: 1, totalCents: 1000, discountCents: 0, averageTicketCents: 1000, canceledCount: 0, canceledTotalCents: 0 },
      byPayment: [{ method: 'pix', salesCount: 1, amountCents: 1000 }],
      bySeller: [{ sellerId: 'vendedor-1', sellerName: 'Vera SINTETICO', salesCount: 1, totalCents: 1000, discountCents: 0 }],
      byProduct: { count: 1, items: [{ productId: 'p1', name: 'Pão SINTETICO', qtyMilli: 1000, totalCents: 1000 }] },
    });
    expect(reader.calls[0]!.query).toMatchObject({ from: '2026-12-01', to: '2026-12-19', ownerId: null, visibleOwnerId: null });
  });

  it('filtros de turno, terminal e vendedor vão ao leitor', async () => {
    const { send, reader } = await appWith();
    const response = await send('admin-1', `${SALES}?${PERIOD}&shiftId=${SHIFT}&terminalId=${TERMINAL}&sellerId=vendedor-1`);
    expect(response.statusCode).toBe(200);
    expect(reader.calls[0]!.query).toMatchObject({ shiftId: SHIFT, terminalId: TERMINAL, ownerId: 'vendedor-1', visibleOwnerId: null });
  });

  it('403 antes de ler a consulta e qualquer dado: perfil sem caixa, mesmo com consulta inválida', async () => {
    const { send, reader } = await appWith({ empty: true });
    for (const url of [`${SALES}?${PERIOD}`, `${SALES}?lixo=1`, SALES, `${CSV}?${PERIOD}`]) {
      const response = await send('atendente-1', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body)).toMatch(/^ACCESS_/u);
    }
    expect(reader.calls).toEqual([]);
  });

  it('módulo PDV desligado: 403 antes de ler', async () => {
    const { send, reader } = await appWith({ modules: false });
    expect((await send('admin-1', `${SALES}?${PERIOD}`)).statusCode).toBe(403);
    expect(reader.calls).toEqual([]);
  });

  it('período obrigatório e consulta estrita: 400 (depois do acesso), sem ler', async () => {
    const { send, reader } = await appWith();
    for (const url of [SALES, `${SALES}?from=2026-12-01`, `${SALES}?${PERIOD}&lixo=1`, `${SALES}?from=19/12/2026&to=2026-12-19`, `${SALES}?${PERIOD}&shiftId=nao-uuid`]) {
      const response = await send('admin-1', url);
      expect(response.statusCode, url).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    }
    expect(reader.calls).toEqual([]);
  });

  it('período invertido: 422 com a mensagem para a pessoa', async () => {
    const { send } = await appWith();
    const response = await send('admin-1', `${SALES}?from=2026-12-19&to=2026-12-01`);
    expect(response.statusCode).toBe(422);
    expect(errorCode(response.body)).toBe('POS_REPORT_PERIOD_INVALID');
  });

  it('"só os seus" (vendedor): lê só as próprias vendas; pedir outro vendedor = 404, sem ler', async () => {
    const { send, reader } = await appWith();
    const mine = await send('vendedor-1', `${SALES}?${PERIOD}`);
    expect(mine.statusCode).toBe(200);
    expect(mine.json().data.ownOnly).toBe(true);
    expect(reader.calls.at(-1)!.query).toMatchObject({ ownerId: 'vendedor-1', visibleOwnerId: 'vendedor-1' });
    const before = reader.calls.length;
    for (const url of [`${SALES}?${PERIOD}&sellerId=admin-1`, `${CSV}?${PERIOD}&sellerId=admin-1`]) {
      const other = await send('vendedor-1', url);
      expect(other.statusCode, url).toBe(404);
      expect(errorCode(other.body)).toBe('POS_REPORT_SELLER_NOT_FOUND');
    }
    expect(reader.calls).toHaveLength(before);
    expect((await send('vendedor-1', `${SALES}?${PERIOD}&sellerId=vendedor-1`)).statusCode).toBe(200);
  });

  it('turno ou terminal fora do alcance: 404', async () => {
    expect((await (await appWith({ result: { kind: 'shift_not_found' } })).send('vendedor-1', `${SALES}?${PERIOD}&shiftId=${SHIFT}`)).statusCode).toBe(404);
    expect((await (await appWith({ result: { kind: 'terminal_not_found' } })).send('admin-1', `${SALES}?${PERIOD}&terminalId=${TERMINAL}`)).statusCode).toBe(404);
  });

  it('unidade de negócio: lista sempre como lista; o dono soma as unidades da empresa, mesmo sem vínculo', async () => {
    const UNIT = 'd0000000-0000-4000-8000-0000000000aa';
    const { send, reader } = await appWith({ ownerUnits: [UNIT] });
    await send('admin-1', `${SALES}?${PERIOD}`);
    expect(reader.calls.at(-1)!.scope.businessUnitIds).toEqual([]);
    await send('dono-1', `${SALES}?${PERIOD}`);
    expect(reader.calls.at(-1)!.scope.businessUnitIds).toEqual([UNIT]);
    expect(reader.calls.at(-1)!.query.ownerId).toBeNull();
  });

  it('todos os membros de teste sem concessão recebem 403 (nenhum vaza)', async () => {
    const { send } = await appWith({ empty: true });
    for (const member of ACCESS_TEST_MEMBER_IDS) expect((await send(member, `${SALES}?${PERIOD}`)).statusCode, member).toBe(403);
  });
});

describe('F5-R1: GET /api/pos/v2/reports/sales.csv', () => {
  it('o servidor gera o CSV venda a venda (text/csv, anexo, sem cache)', async () => {
    const { send } = await appWith();
    const response = await send('admin-1', `${CSV}?${PERIOD}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(response.headers['content-disposition']).toBe('attachment; filename="vendas-caixa-2026-12-01-a-2026-12-19.csv"');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body.split('\r\n')).toEqual([
      '\uFEFFData;Venda;Vendedor;Vendedor informado;Cliente;Terminal;Turno;Total (R$);Desconto (R$);Situação;Itens',
      `18/12/2026 10:00;v1;Vera SINTETICO;;;Caixa 1 SINTETICO;${SHIFT};10,00;0,00;Concluída;1`,
      '',
    ]);
  });

  it('CSV com período obrigatório (400) e o mesmo 403 primeiro', async () => {
    const { send, reader } = await appWith();
    expect((await send('admin-1', CSV)).statusCode).toBe(400);
    expect(reader.calls).toEqual([]);
  });
});

describe('F5-R1: fragmento de acesso e junção', () => {
  it('duas rotas, decididas pelo perfil antes da consulta: caixa (pos) ver; "só os seus" pelo dono do turno', () => {
    expect(posSalesReportRouteAccess.name).toBe('f5-pdv-relatorio');
    expect(Object.keys(posSalesReportRouteAccess.routes)).toEqual([`GET ${SALES}`, `GET ${CSV}`]);
    for (const route of Object.keys(posSalesReportRouteAccess.routes)) {
      expect(posSalesReportRouteAccess.routes[route]).toMatchObject({ kind: 'profile', checks: [['pos', 'view']], probe: 'deny' });
      expect(F5_OWN_SCOPE[route]).toBe('dono');
    }
    // Fecha a lista de fragmentos da F5, logo depois da visão do caixa (H3). FIX-F7-W2: a conta parte do último fragmento da onda 6 da F5,
    // nunca do fim da lista: onda nova só acrescenta depois deste trecho, que continua exato e sem nada no meio.
    const names = ROUTE_ACCESS_FRAGMENTS.map((fragment) => fragment.name);
    const block = ['f5-os-faturamento', 'f5-pdv-visao', 'f5-pdv-relatorio', 'f6-relatorios-biblioteca', 'f6-indicadores', 'f6-relatorios-construtor', 'f6-relatorios-exportacoes', 'f6-relatorios-envios', 'f6-saude-cliente', 'f7-politica-mensagens'];
    const start = names.indexOf(block[0]!);
    expect(names.slice(start, start + block.length)).toEqual(block);
    // Só acréscimos no fim: depois do trecho, nenhum fragmento de fase anterior à F7.
    expect(names.slice(start + block.length).filter((name) => !/^f(?:[7-9]|[1-9]\d+)-/u.test(name))).toEqual([]);
  });

  it('o app de teste (app.ts real) registra GET e HEAD das duas rotas; o leitor padrão do app de teste é neutro (zero)', async () => {
    context = await buildTestApp();
    for (const url of [SALES, CSV]) {
      expect(context.app.hasRoute({ method: 'GET', url })).toBe(true);
      expect(context.app.hasRoute({ method: 'HEAD', url })).toBe(true);
    }
  });

  it('app.ts: posReports é o ÚLTIMO parâmetro da F5 em buildApp e o registro vem logo depois da visão do caixa (H3)', () => {
    const app = readFileSync(new URL('../api/src/app.ts', import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
    const signature = app.slice(app.indexOf('export async function buildApp('), app.indexOf('): Promise<FastifyInstance> {'));
    const params = [...signature.matchAll(/^ {2}(\w+): \w+PluginDependencies = \{\},$/gmu)].map((match) => match[1]);
    // FIX-F7-W2: o trecho é contado a partir do último parâmetro da onda 6 da F5; parâmetro novo entra depois dele, nunca no meio.
    const block = ['serviceOrdersBilling', 'posOverview', 'posReports', 'reportsLibrary', 'reportsOperationalSummary', 'reportsBuilder', 'reportsExports', 'reportsSchedules', 'customerHealth', 'messagingPolicy'];
    const start = params.indexOf(block[0]);
    expect(params.slice(start, start + block.length)).toEqual(block);
    const overview = app.indexOf('await registerPosOverviewRoutes(app, posOverview);');
    const reports = app.indexOf('await registerPosReportsRoutes(app, posReports);');
    expect(overview).toBeGreaterThan(-1);
    expect(reports).toBeGreaterThan(overview);
    expect(reports).toBeLessThan(app.indexOf('await registerCardReconciliationRoutes(app, cardReconciliation);'));
  });

  it('OpenAPI guardado com os dois caminhos novos', () => {
    const openapi = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(openapi.paths[SALES] ?? {})).toContain('get');
    expect(Object.keys(openapi.paths[CSV] ?? {})).toContain('get');
  });

  it('FIX-R1: OpenAPI fiel ao que a rota faz (403 sem código inalcançável, CSV como text/csv, produtos e "só os seus" explicados)', () => {
    type Operation = { description?: string; responses: Record<string, { content: Record<string, { schema: { properties?: { error?: { properties?: { code?: { enum?: string[] } } } } } }> }> };
    const openapi = JSON.parse(readFileSync(new URL('../docs/openapi/dz23-api-1.0.openapi.json', import.meta.url), 'utf8')) as { paths: Record<string, { get: Operation }> };
    for (const path of [SALES, CSV]) {
      const codes = openapi.paths[path]!.get.responses['403']!.content['application/json']!.schema.properties?.error?.properties?.code?.enum ?? [];
      // F-02: sem `record`, requireAccess nunca nega por "só os seus" (o alheio é 404); a empresa da sessão continua podendo negar.
      expect(codes, path).not.toContain('ACCESS_OWN_ONLY');
      expect(codes, path).toEqual(expect.arrayContaining(['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'MODULE_DISABLED']));
    }
    // F-07: o 200 do CSV é text/csv (não JSON).
    expect(Object.keys(openapi.paths[CSV]!.get.responses['200']!.content)).toEqual(['text/csv']);
    // F-06 / F-05: a lista de produtos é um recorte (limit) e "só os seus" vem do perfil, não de parâmetro.
    const description = openapi.paths[SALES]!.get.description ?? '';
    expect(description).toContain('items traz só os limit mais vendidos');
    expect(description).toContain('decidido pelo perfil, não é parâmetro');
  });
});
