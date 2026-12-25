import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { reportsBuilderRouteAccess } from '../api/src/access-control/route-inventory/f6-relatorios-construtor.js';
import { DATASET_WORKSPACE_MODULE, registerReportsBuilderRoutes } from '../api/src/plugins/reports-builder.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { REPORT_DATASETS } from '../api/src/reports/builder/datasets/index.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryViewsRepository } from '../api/src/reports/views/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { knownWorkspaceModuleIds } from '../api/src/workspace-records/workspace-module-catalog.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportsBuilderPluginDependencies } from '../api/src/plugins/reports-builder.js';
import type { AnyLibraryReport, ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F6-D1 (REQ-F6-010, REQ-F6-011, REQ-F6-013, REQ-F6-030, REQ-F6-036, REQ-F6-045): rotas do construtor, das definições e
 * das visões no app de teste (repositórios em memória, executor de leitura de teste). Pipeline (ADR-0009 §2.6): sessão
 * (401) → empresa da sessão (403) → RBAC → perfil (403 ANTES de ler o corpo) → zod/compilador (400/422) → serviço →
 * trilha na mesma transação. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const DEF = '/api/reports/definitions';
const VIEWS = '/api/reports/views';
const DATASETS = '/api/reports/datasets';
const PALAVRAS_EM_INGLES = /\b(the|is|was|not|already|required|invalid)\b/iu;
const TITULOS = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };

const metric: MetricDefinition = {
  key: 'sintetico_vendas', label: 'Vendas SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['sales_documents'], columns: ['total'] },
  formula: 'Σ vendas SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Dados SINTETICOS.'], revealedBy: [{ resource: 'sales', action: 'view' }],
  estimate: false, domain: 'teste',
};
const lookup = metricLookupOf([metric]);
const filtros = reportFiltersSchema({ canal: z.enum(['todos', 'vendas', 'pdv']).default('todos') });
const VENDAS: LibraryReport<z.infer<typeof filtros>, { canal: string }> = {
  key: 'vendas', title: 'Vendas SINTETICO', module: 'crm',
  // Relatório de teste da biblioteca aberto por relatórios: ver (o financeiro e o contador abrem; o vendedor não).
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    return buildReportResult(ctx, {
      reportKey: 'vendas', title: 'Vendas SINTETICO', period: f.period, columns: [{ key: 'canal', label: 'Canal', kind: 'texto' }], rows: [{ canal: f.canal }],
      page: { page: f.page, pageSize: f.pageSize, total: 1 }, totals: { faturamentoCents: 62_000 }, reconciliation: [], metrics: ['sintetico_vendas'],
    }, lookup);
  },
};

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return { profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildFixture(options: { empty?: boolean; profiles?: Partial<Record<AccessTestMember, EffectiveAccess>> } = {}) {
  const definitions = new InMemoryDefinitionsRepository();
  const views = new InMemoryViewsRepository();
  const events: AuditEvent[] = [];
  let transactions = 0;
  const tx = { execute: async () => ({ rows: [{ valor_parcelas: '1000', linhas: '1' }] }) } as unknown as DatabaseTransaction;
  const executor: ReportReadExecutor = { run: async (_input, work) => { transactions += 1; return work({ tx, dataAsOf: NOW }); } };
  const deps: ReportsBuilderPluginDependencies = {
    definitions, views, executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', reports: [VENDAS as unknown as AnyLibraryReport],
    metricCatalog: [metric], audit: { record: async (_request, event) => { events.push(event); } },
  };
  const moduleAccess = new InMemoryWorkspaceModuleAccessService(new Set(['trace', 'fiscal']));
  moduleAccess.disable({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY }, 'contracts');
  const members = accessTestMemberData();
  const context = await buildTestApp({}, {
    // JUNCAO-F6-W4: com a junção o app de teste já registra o construtor; as dependências do teste vão pelo buildTestApp.
    ...members, moduleAccess, reportsBuilder: deps,
    membershipFallbackData: {
      ...members.membershipFallbackData,
      // como na biblioteca (B2): o papel do INQUILINO não decide; vale o papel da empresa de cada membro
      tenantMemberships: members.membershipFallbackData.tenantMemberships.map((membership) => ({ ...membership, role: 'operator' as const })),
    },
  });
  if (!context.app.hasRoute({ method: 'GET', url: DATASETS })) await registerReportsBuilderRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = (request.actor?.id ?? '') as AccessTestMember;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return options.profiles?.[id] ?? preset(id);
  });
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, send, definitions, views, events, transactions: () => transactions };
}

describe('F6-D1: fragmento de acesso', () => {
  it('cobre as 17 rotas, todas por perfil de relatórios (nenhuma pública)', () => {
    expect(reportsBuilderRouteAccess.name).toBe('f6-relatorios-construtor');
    expect(Object.keys(reportsBuilderRouteAccess.routes).sort()).toEqual([
      `DELETE ${DEF}/:id`, `DELETE ${VIEWS}/:id`, `GET ${DATASETS}`, `GET ${DEF}`, `GET ${DEF}/:id`, `GET ${DEF}/:id/run`,
      `GET ${VIEWS}`, `GET ${VIEWS}/:id/run`, `PATCH ${DEF}/:id`, `PATCH ${VIEWS}/:id`, `POST ${DEF}`, `POST ${DEF}/:id/share`,
      `POST ${DEF}/:id/share/preview`, `POST ${DEF}/preview`, `POST ${VIEWS}`, `POST ${VIEWS}/:id/share`,
    ].concat([`POST ${VIEWS}/:id/share/preview`]).sort());
    for (const decision of Object.values(reportsBuilderRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.checks[0]![0]).toBe('reports');
    }
    expect(reportsBuilderRouteAccess.routes[`POST ${DEF}`]).toMatchObject({ checks: [['reports', 'create']], probe: 'deny' });
    expect(reportsBuilderRouteAccess.routes[`POST ${DEF}/:id/share`]).toMatchObject({ checks: [['reports', 'edit']], probe: 'deny' });
  });

  it('todo conjunto do construtor tem um módulo do catálogo de módulos (a lista some quando o módulo está desligado)', () => {
    for (const dataset of REPORT_DATASETS) {
      const moduleId = DATASET_WORKSPACE_MODULE[dataset.module];
      expect(moduleId, dataset.key).toBeDefined();
      expect(knownWorkspaceModuleIds.has(moduleId!), dataset.key).toBe(true);
    }
  });
});

describe('F6-D1: 401 e 403 antes de ler o corpo', () => {
  it('sem sessão → 401 em todas', async () => {
    const { app } = await buildFixture();
    for (const [method, url] of [['GET', DATASETS], ['POST', DEF], ['GET', `${DEF}/x`], ['POST', VIEWS], ['GET', `${VIEWS}/x/run`]] as const) {
      const response = await app.inject({ method, url, ...(method === 'POST' ? { payload: {} } : {}) });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('perfil sem relatórios (vendedor) com corpo inválido → 403 ACCESS_ACTION_DENIED, nunca 400; nada chega ao repositório', async () => {
    const { send, definitions, views } = await buildFixture();
    const lixo = { name: 123, definition: 'DROP TABLE x' };
    for (const [method, url] of [['POST', `${DEF}/preview`], ['POST', DEF], ['GET', DEF], ['GET', DATASETS], ['POST', VIEWS], ['PATCH', `${DEF}/abc`],
      ['DELETE', `${VIEWS}/abc`], ['POST', `${DEF}/abc/share`]] as const) {
      const response = await send('vendedor-1', method, url, method === 'GET' || method === 'DELETE' ? undefined : lixo);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
      expect(errorCode(response.body), `${method} ${url}`).toBe('ACCESS_ACTION_DENIED');
    }
    expect(definitions.count({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY })).toBe(0);
    expect(views.count({ tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY })).toBe(0);
  });

  it('somente leitura não cria definição (403); financeiro e contador não compartilham (403 ACCESS_OWN_ONLY antes do corpo)', async () => {
    const { send } = await buildFixture();
    expect((await send('leitura-1', 'POST', DEF, { lixo: true })).statusCode).toBe(403);
    for (const member of ['financeiro-1', 'contador-1'] as const) {
      for (const url of [`${DEF}/qualquer/share/preview`, `${DEF}/qualquer/share`, `${VIEWS}/qualquer/share/preview`, `${VIEWS}/qualquer/share`]) {
        const response = await send(member, 'POST', url, { lixo: true });
        expect(response.statusCode, `${member} ${url}`).toBe(403);
        expect(errorCode(response.body)).toBe('ACCESS_OWN_ONLY');
      }
    }
  });

  it('companyId de outra empresa → 403 WORKSPACE_RECORD_COMPANY_DENIED', async () => {
    const { send } = await buildFixture();
    for (const url of [`${DATASETS}?companyId=company-2`, `${DEF}?companyId=company-2`, `${VIEWS}?companyId=company-2`]) {
      const response = await send('dono-1', 'GET', url);
      expect(response.statusCode, url).toBe(403);
      expect(errorCode(response.body)).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    }
  });
});

describe('F6-D1: definições pelas rotas', () => {
  it('quem tem acesso e manda definição inválida → 400 REPORT_DEFINITION_INVALID (mensagem em português, sem ecoar o texto)', async () => {
    const { send } = await buildFixture();
    const response = await send('financeiro-1', 'POST', DEF, { name: 'X SINTETICO', definition: { ...TITULOS, dimensions: ['produto; DROP TABLE x'] } });
    expect(response.statusCode).toBe(400);
    expect(errorCode(response.body)).toBe('REPORT_DEFINITION_INVALID');
    expect(response.body).not.toContain('DROP TABLE');
    expect(JSON.parse(response.body).error.message).not.toMatch(PALAVRAS_EM_INGLES);
    // conjunto sem acesso (o financeiro não vê vendas): 403
    const denied = await send('financeiro-1', 'POST', DEF, { name: 'V SINTETICO', definition: { dataset: 'vendas_itens', measures: ['faturamento_liquido'], period: { preset: 'mes_atual' } } });
    expect(denied.statusCode).toBe(403);
    expect(errorCode(denied.body)).toBe('REPORT_DATASET_DENIED');
  });

  it('criar → 201 (versão 1, privada); mesma chave e corpo → 200 replayed; outro corpo → 409; trilha gravada uma vez', async () => {
    const { send, events } = await buildFixture();
    const body = { name: 'Parcelas SINTETICO', definition: TITULOS, idempotencyKey: 'rota-chave-SINTETICO-001' };
    const created = await send('financeiro-1', 'POST', DEF, body);
    expect(created.statusCode).toBe(201);
    const data = JSON.parse(created.body).data;
    expect(data).toMatchObject({ replayed: false, definition: { version: 1, visibility: 'privada', ownerId: 'financeiro-1' } });
    const again = await send('financeiro-1', 'POST', DEF, body);
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body).data).toMatchObject({ replayed: true, definition: { id: data.definition.id } });
    const conflict = await send('financeiro-1', 'POST', DEF, { ...body, name: 'Outro SINTETICO' });
    expect(conflict.statusCode).toBe(409);
    expect(errorCode(conflict.body)).toBe('REPORT_IDEMPOTENCY_CONFLICT');
    expect(events.map((event) => event.action)).toEqual(['reports.definition.created']);
  });

  it('definição de outra empresa → 404 igual ao inexistente; PATCH com versão velha → 409; o contador não edita a do administrador (403)', async () => {
    const { send, definitions } = await buildFixture();
    const other = new ReportDefinitionsService({ repository: definitions, now: () => NOW });
    const ownerOther = { profileId: 'p', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { costCenterIds: 'all' as const, bankAccountIds: 'all' as const } };
    const outraEmpresa = await other.create({ scope: reportScopeOf({ tenantId: ACCESS_TEST_TENANT, companyId: 'company-2', actorId: 'dono-1', access: ownerOther,
      memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }), audit: async () => undefined }, { name: 'Da outra SINTETICO', definition: TITULOS });
    for (const url of [`${DEF}/${outraEmpresa.definition.id}`, `${DEF}/00000000-0000-4000-8000-00000000abcd`]) {
      const response = await send('dono-1', 'GET', url);
      expect(response.statusCode, url).toBe(404);
      expect(errorCode(response.body)).toBe('REPORT_DEFINITION_NOT_FOUND');
    }
    const created = JSON.parse((await send('admin-1', 'POST', DEF, { name: 'Do admin SINTETICO', definition: TITULOS })).body).data.definition;
    const preview = JSON.parse((await send('admin-1', 'POST', `${DEF}/${created.id}/share/preview`, {})).body).data;
    expect((await send('admin-1', 'POST', `${DEF}/${created.id}/share`, { previewHash: preview.previewHash })).statusCode).toBe(200);
    const byContador = await send('contador-1', 'PATCH', `${DEF}/${created.id}`, { expectedVersion: 1, name: 'Do contador SINTETICO' });
    expect(byContador.statusCode).toBe(403);
    expect(errorCode(byContador.body)).toBe('ACCESS_OWN_ONLY');
    expect((await send('admin-1', 'PATCH', `${DEF}/${created.id}`, { expectedVersion: 1, name: 'V2 SINTETICO' })).statusCode).toBe(200);
    const stale = await send('admin-1', 'PATCH', `${DEF}/${created.id}`, { expectedVersion: 1, name: 'V3 SINTETICO' });
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale.body)).toBe('REPORT_CONCURRENT_UPDATE');
    expect((await send('admin-1', 'DELETE', `${DEF}/${created.id}`)).statusCode).toBe(200);
    expect((await send('admin-1', 'GET', `${DEF}/${created.id}`)).statusCode).toBe(404);
  });

  it('executar uma definição: { definition, report } numa transação de leitura', async () => {
    const { send, transactions } = await buildFixture();
    const created = JSON.parse((await send('financeiro-1', 'POST', DEF, { name: 'Parcelas SINTETICO', definition: TITULOS })).body).data.definition;
    const run = await send('financeiro-1', 'GET', `${DEF}/${created.id}/run?pageSize=20`);
    expect(run.statusCode).toBe(200);
    const data = JSON.parse(run.body).data;
    expect(data.definition).toMatchObject({ id: created.id, version: 1 });
    expect(data.report).toMatchObject({ reportKey: 'personalizado', totals: { valor_parcelas: 1000 }, metrics: ['titulos_valor'] });
    expect(transactions()).toBe(1);
  });
});

describe('F6-D1: conjuntos e visões pelas rotas', () => {
  it('conjuntos: só os que o perfil usa e com o módulo ligado (contratos desligado nesta empresa)', async () => {
    const { send } = await buildFixture();
    const dono = JSON.parse((await send('dono-1', 'GET', DATASETS)).body).data.items.map((item: { key: string }) => item.key);
    expect(dono).toEqual(['vendas_itens', 'titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos']);
    const fin = JSON.parse((await send('financeiro-1', 'GET', DATASETS)).body).data.items.map((item: { key: string }) => item.key);
    expect(fin).toEqual(['titulos_financeiros', 'movimentos_estoque', 'compras_recebimentos']);
  });

  it('visão: o financeiro salva a própria (201), abre (200) e não compartilha (403 ACCESS_OWN_ONLY); idempotência pela rota; somente leitura não grava (RBAC)', async () => {
    const { send } = await buildFixture();
    const body = { name: 'Vendas SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { canal: 'pdv' }, idempotencyKey: 'rota-visao-SINTETICO-01' };
    // o papel "somente leitura" não tem escrita na empresa (RBAC): nem visão privada (decisão registrada no README)
    const readOnly = await send('leitura-1', 'POST', VIEWS, body);
    expect(readOnly.statusCode).toBe(403);
    expect(errorCode(readOnly.body)).toBe('AUTH_PERMISSION_DENIED');
    const created = await send('financeiro-1', 'POST', VIEWS, body);
    expect(created.statusCode).toBe(201);
    const view = JSON.parse(created.body).data.view;
    expect((await send('financeiro-1', 'POST', VIEWS, body)).statusCode).toBe(200);
    const run = await send('financeiro-1', 'GET', `${VIEWS}/${view.id}/run`);
    expect(run.statusCode).toBe(200);
    expect(JSON.parse(run.body).data.report).toMatchObject({ reportKey: 'vendas', rows: [{ canal: 'pdv' }] });
    const share = await send('financeiro-1', 'POST', `${VIEWS}/${view.id}/share/preview`, {});
    expect(share.statusCode).toBe(403);
    expect(errorCode(share.body)).toBe('ACCESS_OWN_ONLY');
    // mensagens de erro em português
    const missing = await send('leitura-1', 'GET', `${VIEWS}/00000000-0000-4000-8000-00000000abcd/run`);
    expect(missing.statusCode).toBe(404);
    expect(JSON.parse(missing.body).error.message).not.toMatch(PALAVRAS_EM_INGLES);
  });
});

/*
 * JUNCAO-W6 (F2B, R-F6-26): `capabilities` é a resposta do SERVIDOR para "que botão mostrar". A prova é por equivalência: o que ele
 * diz é comparado com o que a rota faz de verdade (corpo inválido ou versão velha, para não gravar): 403 ⇔ false.
 */
describe('JUNCAO-W6: capabilities por item e por lista batem com o que as rotas aceitam', () => {
  const TUDO_EM_RELATORIOS: EffectiveAccess = { profileId: 'p-custom', profileName: 'Personalizado SINTETICO', isOwner: false,
    grants: [{ resource: 'reports', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }, { resource: 'finance_payables', actions: ['view'], ownOnly: false }],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
  const NADA = { open: false, edit: false, archive: false, share: false };
  /** Só abrir: os dados estão ao alcance, mas nenhuma escrita. */
  const SO_ABRE = { ...NADA, open: true };
  type Caps = { open: boolean; edit: boolean; archive: boolean; share: boolean };
  type Item = { id: string; ownerId: string; version: number; capabilities: Caps };
  const data = (response: { body: string }) => JSON.parse(response.body).data;

  async function seeded(profiles: Partial<Record<AccessTestMember, EffectiveAccess>> = {}) {
    const fixture = await buildFixture({ profiles });
    const { send } = fixture;
    // Do administrador, compartilhados com a empresa; do financeiro, privados e só dele.
    const shared = data(await send('admin-1', 'POST', DEF, { name: 'Da empresa SINTETICO', definition: TITULOS })).definition as Item;
    const hash = data(await send('admin-1', 'POST', `${DEF}/${shared.id}/share/preview`, {})).previewHash as string;
    const afterShare = data(await send('admin-1', 'POST', `${DEF}/${shared.id}/share`, { previewHash: hash })).definition as Item;
    const mine = data(await send('financeiro-1', 'POST', DEF, { name: 'Do financeiro SINTETICO', definition: TITULOS })).definition as Item;
    const view = (name: string) => ({ name, target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { canal: 'pdv' } });
    const sharedView = data(await send('admin-1', 'POST', VIEWS, view('Visão da empresa SINTETICO'))).view as Item;
    const viewHash = data(await send('admin-1', 'POST', `${VIEWS}/${sharedView.id}/share/preview`, {})).previewHash as string;
    await send('admin-1', 'POST', `${VIEWS}/${sharedView.id}/share`, { previewHash: viewHash });
    await send('financeiro-1', 'POST', VIEWS, view('Visão do financeiro SINTETICO'));
    return { ...fixture, afterShare, mine };
  }

  const MEMBERS = ['dono-1', 'admin-1', 'financeiro-1', 'contador-1', 'leitura-1'] as const;
  it.each(MEMBERS)('%s: cada true é aceito e cada false é recusado com 403, em relatórios e visões', async (member) => {
    const { send } = await seeded();
    for (const base of [DEF, VIEWS]) {
      const list = data(await send(member, 'GET', base)) as { items: Item[]; capabilities: { create: boolean; saveView: boolean } };
      expect(list.items.length).toBeGreaterThan(0);
      expect((await send(member, 'POST', DEF, { lixo: true })).statusCode === 403).toBe(!list.capabilities.create);
      expect((await send(member, 'POST', VIEWS, { lixo: true })).statusCode === 403).toBe(!list.capabilities.saveView);
      for (const item of list.items) {
        const label = `${member} ${base} de ${item.ownerId}`;
        // versão impossível: quem pode chega ao 409; quem não pode para no 403. Nada é gravado.
        const edit = await send(member, 'PATCH', `${base}/${item.id}`, { expectedVersion: 99, name: 'Outro SINTETICO' });
        expect(edit.statusCode, `${label} editar`).toBe(item.capabilities.edit ? 409 : 403);
        const share = await send(member, 'POST', `${base}/${item.id}/share/preview`, {});
        expect(share.statusCode, `${label} compartilhar`).toBe(item.capabilities.share ? 200 : 403);
        const archive = await send(member, 'DELETE', `${base}/${item.id}`);
        expect(archive.statusCode, `${label} arquivar`).toBe(item.capabilities.archive ? 200 : 403);
        if (archive.statusCode === 200) expect((data(archive).definition ?? data(archive).view).capabilities).toEqual(NADA);
      }
    }
  });

  it('valores fechados à mão: administrador mexe em tudo; financeiro só no que é dele; somente leitura em nada', async () => {
    const { send, afterShare, mine } = await seeded();
    expect(afterShare.capabilities).toEqual({ open: true, edit: true, archive: true, share: true });
    expect(mine.capabilities).toEqual({ open: true, edit: true, archive: true, share: false });
    const fin = data(await send('financeiro-1', 'GET', DEF));
    expect(fin.capabilities).toEqual({ create: true, saveView: true });
    expect(Object.fromEntries(fin.items.map((item: Item) => [item.ownerId, item.capabilities]))).toEqual({ 'admin-1': SO_ABRE, 'financeiro-1': { open: true, edit: true, archive: true, share: false } });
    const leitura = data(await send('leitura-1', 'GET', VIEWS));
    expect(leitura.capabilities).toEqual({ create: false, saveView: false });
    expect(leitura.items.map((item: Item) => item.capabilities)).toEqual([SO_ABRE]);
    expect(data(await send('financeiro-1', 'GET', `${DEF}/${mine.id}`)).definition.capabilities).toEqual({ open: true, edit: true, archive: true, share: false });
    expect(data(await send('financeiro-1', 'GET', `${DEF}/${mine.id}/run`)).definition.capabilities).toEqual({ open: true, edit: true, archive: true, share: false });
  });

  it('perfil com tudo em relatórios, mas papel da empresa que só lê: nenhuma escrita (o RBAC vem antes do perfil)', async () => {
    const { send } = await seeded({ 'leitura-1': TUDO_EM_RELATORIOS });
    const list = data(await send('leitura-1', 'GET', DEF));
    expect(list.capabilities).toEqual({ create: false, saveView: false });
    expect(list.items.map((item: Item) => item.capabilities)).toEqual([SO_ABRE]);
    expect(errorCode((await send('leitura-1', 'POST', DEF, { lixo: true })).body)).toBe('AUTH_PERMISSION_DENIED');
  });
});
