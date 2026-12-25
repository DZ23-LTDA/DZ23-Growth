import { afterEach, describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { DATASET_WORKSPACE_MODULE } from '../api/src/plugins/reports-builder.js';
import { definitionExportResolver } from '../api/src/reports/builder/definition-export.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { InMemoryViewsRepository } from '../api/src/reports/views/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { z } from 'zod';
import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F6-FIX-EXPORTA (J2-D25, J2-D26): a tela só oferece o que a pessoa consegue usar. `capabilities.open` é comparada com o que a rota faz de
 * verdade (`/run`), item a item, em cada perfil; quem não abre os dados não recebe `edit` nem `share`, mas continua arquivando; e as listas
 * só oferecem "criar" a quem tem ao menos uma fonte, dizendo o motivo quando não têm. As recusas das rotas não mudam. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const DEFS = '/api/reports/definitions';
const VIEWS = '/api/reports/views';
const SENDS = '/api/reports/schedules';
const lookup = metricLookupOf([]);
const filters = reportFiltersSchema({});
const libraryReport = (key: string, resource: AccessResource, module: string) => ({
  key, title: `${key} SINTETICO`, module, access: (actorId, access) => decideAccess(actorId, access, { resource, action: 'view' }), filters,
  run: async (ctx, f) => buildReportResult(ctx, { reportKey: key, title: key, period: f.period, columns: [], rows: [], page: null, totals: {}, reconciliation: [], metrics: [], limitations: [] }, lookup),
} satisfies LibraryReport<z.infer<typeof filters>, { id: string }>) as unknown as AnyLibraryReport;
const LIBRARY = [libraryReport('sintetico_vendas', 'sales', 'crm'), libraryReport('sintetico_estoque', 'inventory', 'inventory')];

const ALL: AccessAction[] = ['view', 'create', 'edit', 'delete', 'approve'];
const grant = (resource: AccessResource, actions: AccessAction[] = ['view']): AccessGrant => ({ resource, actions, ownOnly: false });
const profile = (name: string, grants: AccessGrant[], isOwner = false): EffectiveAccess => ({ profileId: `exporta:${name}`, profileName: name, isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const OWNER = profile('dono', [], true);
/** Vê relatórios (e mexe neles), mas não vê vendas: o caso do J2-D25. */
const WITHOUT_SALES = profile('sem vendas', [grant('reports', ALL), grant('finance_receivables'), grant('finance_payables')]);
const WITHOUT_COST = profile('sem custo', [grant('reports', ALL), grant('inventory'), grant('products')]);
const WITHOUT_ANY_SOURCE = profile('sem fonte', [grant('reports', ALL)]);
const ONLY_LIBRARY = profile('so arquivar', [grant('reports', ['view', 'delete'])]);

const body = (dataset: string, measures: string[], extra: object = {}) => ({ dataset, measures, period: { preset: 'mes_atual' }, ...extra });
const DEFINITIONS = {
  vendas: body('vendas_itens', ['faturamento_liquido']),
  titulos: body('titulos_financeiros', ['valor_parcelas'], { filters: [{ key: 'direcao', op: 'igual', value: 'receber' }] }),
  estoque: body('movimentos_estoque', ['quantidade_movimentada']),
  custo: body('movimentos_estoque', ['valor_estoque']),
} as const;

type Caps = { open: boolean; edit: boolean; archive: boolean; share: boolean };
type Item = { id: string; name: string; version: number; capabilities: Caps };
type List = { items: Item[]; capabilities: { create: boolean; saveView?: boolean }; createBlocked?: string };
const contexts: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (contexts.length) await contexts.pop()!.close();
});

async function fixture() {
  let current: EffectiveAccess = OWNER;
  const repository = new InMemoryDefinitionsRepository();
  const tx = { execute: async () => ({ rows: [{ faturamento_liquido: '1000', valor_parcelas: '1000', quantidade_movimentada: '1000', valor_estoque: '1000', linhas: '1' }] }) } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => work({ tx, dataAsOf: NOW }) };
  const moduleAccess = new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal']));
  const common = { reports: LIBRARY, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo' };
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000' }, {
    ...accessTestMemberData(), moduleAccess, reportsBuilder: { ...common, definitions: repository, views: new InMemoryViewsRepository(), executor, audit: { record: async () => undefined } },
    reportsSchedules: { ...common, definitions: definitionExportResolver({ repository, workspaceModuleOf: (dataset) => DATASET_WORKSPACE_MODULE[dataset.module] }) },
  } as Parameters<typeof buildTestApp>[1]);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => current);
  contexts.push({ close: () => context.close() });
  const send = (method: HttpMethod, url: string, payload?: unknown, actor: AccessTestMember = 'admin-1') => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  const data = (response: { body: string }) => JSON.parse(response.body).data;
  const created = async (url: string, payload: unknown): Promise<Item> => {
    const response = await send('POST', url, payload);
    expect(response.statusCode, response.body).toBe(201);
    return data(response).definition ?? data(response).view;
  };
  const list = async (url: string, actor?: AccessTestMember): Promise<List> => data(await send('GET', url, undefined, actor));
  return { send, data, created, list, as: (access: EffectiveAccess) => { current = access; }, disable: (moduleId: string) => moduleAccess.disable({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, moduleId) };
}

/** Relatórios e visões criados pelo dono do item enquanto ele podia tudo; depois o acesso muda. */
async function seeded() {
  const fix = await fixture();
  const ids: Record<string, string> = {};
  for (const [name, definition] of Object.entries(DEFINITIONS)) {
    ids[name] = (await fix.created(DEFS, { name: `${name} SINTETICO`, definition })).id;
    await fix.created(VIEWS, { name: `visão de ${name}`, target: { kind: 'personalizado', definitionId: ids[name] }, filters: {} });
  }
  for (const report of LIBRARY) await fix.created(VIEWS, { name: `visão de ${report.key}`, target: { kind: 'biblioteca', reportKey: report.key }, filters: {} });
  return { ...fix, ids };
}

describe('J2-D25: `open` diz se a pessoa abre os dados, pela resposta da própria rota', () => {
  it.each([
    ['dono', OWNER, null], ['vê relatórios e não vê vendas', WITHOUT_SALES, null], ['vê estoque sem o custo', WITHOUT_COST, null], ['nenhuma fonte', WITHOUT_ANY_SOURCE, null], ['módulo de estoque desligado', OWNER, 'inventory'],
  ] as const)('%s: `open` = a rota abre; sem abrir, nem Editar nem Compartilhar; Arquivar continua', async (_name, access, moduleOff) => {
    const { send, list, as, disable } = await seeded();
    as(access);
    if (moduleOff) disable(moduleOff);
    for (const base of [DEFS, VIEWS]) {
      const { items } = await list(base);
      expect(items).toHaveLength(base === DEFS ? 4 : 6);
      for (const item of items) {
        const opened = (await send('GET', `${base}/${item.id}/run`)).statusCode;
        expect(item.capabilities, `${item.name}: ${opened}`).toEqual({ open: opened === 200, edit: opened === 200, share: opened === 200, archive: true });
        if (opened !== 200) expect([403, 404]).toContain(opened);
      }
    }
  });

  it('valores fechados à mão: sem vendas e sem o custo', async () => {
    const { list, as } = await seeded();
    const opens = async (base: string) => Object.fromEntries((await list(base)).items.map((item) => [item.name, item.capabilities.open]));
    as(WITHOUT_SALES);
    expect(await opens(DEFS)).toEqual({ 'vendas SINTETICO': false, 'titulos SINTETICO': true, 'estoque SINTETICO': false, 'custo SINTETICO': false });
    expect(await opens(VIEWS)).toEqual({
      'visão de vendas': false, 'visão de titulos': true, 'visão de estoque': false, 'visão de custo': false, 'visão de sintetico_vendas': false, 'visão de sintetico_estoque': false,
    });
    as(WITHOUT_COST);
    expect(await opens(DEFS)).toEqual({ 'vendas SINTETICO': false, 'titulos SINTETICO': false, 'estoque SINTETICO': true, 'custo SINTETICO': false });
  });

  it('a recusa das rotas não muda: a leitura continua, abrir continua 403, renomear pela API continua valendo e arquivar funciona', async () => {
    const { send, data, ids, as } = await seeded();
    as(WITHOUT_SALES);
    const url = `${DEFS}/${ids.vendas}`;
    const read = await send('GET', url);
    expect(read.statusCode).toBe(200);
    expect(data(read).definition).toMatchObject({ capabilities: { open: false, edit: false, share: false, archive: true }, sendImpact: null });
    expect((await send('GET', `${url}/run`)).statusCode).toBe(403);
    expect((await send('PATCH', url, { expectedVersion: 1, name: 'Renomeado SINTETICO' })).statusCode).toBe(200);
    const archived = await send('DELETE', url);
    expect(archived.statusCode).toBe(200);
    expect(data(archived).definition.capabilities).toEqual({ open: false, edit: false, share: false, archive: false });
  });
});

describe('J2-D26: a lista só oferece "criar" a quem tem ao menos uma fonte, e diz o motivo', () => {
  it('sem nenhuma fonte: não cria relatório nem envio, e o motivo vem do servidor', async () => {
    const { list, as } = await fixture();
    as(WITHOUT_ANY_SOURCE);
    expect(await list(DEFS)).toMatchObject({ capabilities: { create: false }, createBlocked: 'sem_fonte' });
    expect(await list(VIEWS)).toMatchObject({ capabilities: { create: false } });
    expect(await list(SENDS)).toMatchObject({ capabilities: { create: false }, createBlocked: 'sem_fonte' });
  });

  it('com uma fonte só: cria os dois, sem motivo', async () => {
    const { list, as } = await fixture();
    as(WITHOUT_COST);
    for (const url of [DEFS, SENDS]) {
      const found = await list(url);
      expect(found.capabilities.create, url).toBe(true);
      expect(found, url).not.toHaveProperty('createBlocked');
    }
  });

  it('só dados do construtor (nenhum relatório da biblioteca): ainda pode agendar, a partir do relatório personalizado', async () => {
    const { send, created, list, as } = await fixture();
    as(profile('financeiro', [grant('reports', ALL), grant('finance_receivables'), grant('finance_payables')]));
    expect((await list(SENDS)).capabilities).toEqual({ create: true });
    const { id } = await created(DEFS, { name: 'Títulos SINTETICO', definition: DEFINITIONS.titulos });
    const sent = await send('POST', SENDS, { name: 'Envio SINTETICO', source: { kind: 'personalizado', definitionId: id }, format: 'csv', frequency: 'diaria', localTime: '08:00', recipients: ['admin-1'] });
    // A empresa de teste não tem pessoas cadastradas no envio: chegar aos destinatários (422) prova que a fonte foi aceita.
    expect(sent.statusCode, sent.body).toBe(422);
    expect(JSON.parse(sent.body).error.code).toBe('REPORT_SCHEDULE_RECIPIENT_INVALID');
  });

  it('quem não cria por outro motivo (perfil ou papel que só lê) não recebe o motivo da fonte', async () => {
    const { list, as } = await fixture();
    as(ONLY_LIBRARY);
    for (const url of [DEFS, SENDS]) expect(await list(url), url).not.toHaveProperty('createBlocked');
    as(WITHOUT_ANY_SOURCE);
    for (const url of [DEFS, SENDS]) expect(await list(url, 'leitura-1'), url).not.toHaveProperty('createBlocked');
  });

  it('módulo desligado conta: a única fonte da pessoa está nele, então não há fonte', async () => {
    const { list, as, disable } = await fixture();
    as(WITHOUT_COST);
    disable('inventory');
    for (const url of [DEFS, SENDS]) expect(await list(url), url).toMatchObject({ capabilities: { create: false }, createBlocked: 'sem_fonte' });
  });
});
