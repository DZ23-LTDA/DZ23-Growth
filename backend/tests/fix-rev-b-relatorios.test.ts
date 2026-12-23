import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { InMemoryDefinitionsRepository } from '../api/src/reports/builder/in-memory-definitions.repository.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { PURCHASES_METRICS } from '../api/src/reports/catalog/metrics/compras.metrics.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { InMemoryViewsRepository, ReportViewsService } from '../api/src/reports/views/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { z } from 'zod';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { AnyLibraryReport, ReportScope } from '../api/src/reports/engine/index.js';
import type { StoredSchedule } from '../api/src/reports/schedules/schedule.repository.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * FIX-REV-B (revisão independente da F6): B1 (visão e envio aceitam o período que a tela aceita), B3 (texto das entradas de mercadoria)
 * e B7 (quantos destinatários ficam sem receber, dito ANTES de autorizar o envio e de editar o relatório compartilhado). Em memória; a
 * mesma conta do B7 com o acesso lido no banco está em `fix-rev-b-construtor-envios.integration.test.ts`. Dados SINTETICOS.
 */
const NOW = new Date('2026-12-21T15:00:00.000Z');
const A = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const lookup = metricLookupOf([]);
const filtros = reportFiltersSchema({});
type Filtros = z.infer<typeof filtros>;
const relatorio = (key: string, extra: Partial<LibraryReport<Filtros, { id: string }>> = {}): AnyLibraryReport => ({
  key, title: `${key} SINTETICO`, module: 'crm', access: (actorId, access) => decideAccess(actorId, access, { resource: 'reports', action: 'view' }), filters: filtros,
  run: async (ctx, f) => buildReportResult(ctx, { reportKey: key, title: key, period: f.period, columns: [], rows: [], page: null, totals: {}, reconciliation: [], metrics: [], limitations: [] }, lookup),
  ...extra,
}) as unknown as AnyLibraryReport;
const RELATORIOS = [relatorio('sintetico_lista', { longPeriod: true }), relatorio('sintetico_soma'),
  relatorio('sintetico_financeiro', { access: (actorId, access) => decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' }) })];

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const escopo = (actorId: string, key: PresetProfileKey): ReportScope => reportScopeOf({ ...A, actorId, access: preset(key), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW });
const sink = { record: async () => undefined };
const ctx = (scope: ReportScope) => ({ scope, audit: { sink, request: { id: 'req-SINTETICO' } } });
const codigo = (promise: Promise<unknown>) => promise.then(() => 'SEM_ERRO', (error: unknown) => (error as { code?: string }).code);

/** Quem é quem na empresa: pessoa → perfil (fora da lista = sem vínculo). */
const PERFIL: Record<string, PresetProfileKey> = {};
const requesterAccess = async (_scope: unknown, userId: string) => (PERFIL[userId] ? { access: preset(PERFIL[userId]!), businessUnitIds: [] } : null);
const pessoas = (perfis: Record<string, PresetProfileKey>, envios: InMemoryReportScheduleBackend) => {
  for (const id of Object.keys(PERFIL)) delete PERFIL[id];
  Object.assign(PERFIL, perfis);
  for (const id of Object.keys(perfis)) envios.setMember(A, id, { name: `${id} SINTETICO`, email: `${id}@empresa.test`, userActive: true });
};

const DEZ_ANOS = { preset: 'personalizado', from: '2016-12-22', to: '2026-12-21' };
const CORPO = { name: 'Envio SINTETICO', source: { kind: 'biblioteca', reportKey: 'sintetico_lista' }, format: 'csv', frequency: 'diaria', localTime: '08:00', recipients: ['ana'] };

describe('B1: envio e visão salva aceitam o período que a tela do relatório aceita', () => {
  const envios = new InMemoryReportScheduleBackend();
  envios.setMember(A, 'ana', { name: 'Ana SINTETICO', email: 'ana@empresa.test', userActive: true });
  const servico = new ReportScheduleService<unknown>({ backend: envios, reports: RELATORIOS, clock: () => NOW });
  const tx = { execute: async () => ({ rows: [] }) } as unknown as DatabaseTransaction;
  const executor = { run: async (_input: unknown, work: (input: { tx: DatabaseTransaction; dataAsOf: Date }) => Promise<unknown>) => work({ tx, dataAsOf: NOW }) } as never;
  const visoes = new ReportViewsService({
    repository: new InMemoryViewsRepository(), definitions: new ReportDefinitionsService({ repository: new InMemoryDefinitionsRepository(), now: () => NOW, run: { executor } }), now: () => NOW,
    library: { reports: RELATORIOS, moduleEnabled: async () => true }, run: { executor, metricLookup: lookup },
  });
  const ator = { scope: escopo('dono-1', 'dono'), audit: async () => undefined };
  const visao = (reportKey: string, filters: Record<string, string>) => visoes.create(ator, { name: 'Visão SINTETICO', target: { kind: 'biblioteca', reportKey }, filters });

  it('envio: 10 anos entram (criar e editar) no relatório de período longo; no que tem limite continua 422', async () => {
    const { schedule } = await servico.create(ctx(ator.scope), { ...CORPO, filters: DEZ_ANOS });
    expect(schedule.filters).toMatchObject(DEZ_ANOS);
    const editado = await servico.edit(ctx(ator.scope), schedule.id, { expectedVersion: 1, filters: { ...DEZ_ANOS, from: '2015-01-01' } });
    expect(editado.schedule.filters).toMatchObject({ from: '2015-01-01', to: '2026-12-21' });
    expect(await codigo(servico.create(ctx(ator.scope), { ...CORPO, source: { kind: 'biblioteca', reportKey: 'sintetico_soma' }, filters: DEZ_ANOS }))).toBe('REPORT_PERIOD_TOO_LONG');
    expect(await codigo(servico.create(ctx(ator.scope), { ...CORPO, filters: { ...DEZ_ANOS, from: '2027-01-01' } }))).toBe('REPORT_PERIOD_INVALID');
  });

  it('visão: 10 anos são guardados e abrem no relatório de período longo; no que tem limite continua 422', async () => {
    const { view } = await visao('sintetico_lista', DEZ_ANOS);
    expect(view.filters).toEqual(DEZ_ANOS);
    expect((await visoes.run(ator.scope, view.id, {})).report.period).toEqual({ from: '2016-12-22', to: '2026-12-21' });
    expect(await codigo(visao('sintetico_soma', DEZ_ANOS))).toBe('REPORT_PERIOD_TOO_LONG');
    expect(await codigo(visao('sintetico_lista', { ...DEZ_ANOS, from: '2027-01-01' }))).toBe('REPORT_PERIOD_INVALID');
  });
});

describe('B3: "Entradas de mercadoria" diz que a entrada por XML desconta os créditos recuperáveis', () => {
  it('a métrica explica o desconto; a líquida herda as limitações das entradas', () => {
    const texto = PURCHASES_METRICS.find((metric) => metric.key === 'compras_recebido')!.limitations.join(' ');
    expect(texto).toMatch(/entrada por XML.*créditos? de impostos? recuper/iu);
    expect(texto).toMatch(/menor que o total da nota/iu);
  });
});

describe('B7: a prévia da autorização diz quantos destinatários não receberiam', () => {
  const DEFINICAO = '11111111-2222-4333-8444-555555555555';
  let envios: InMemoryReportScheduleBackend;
  let compartilhado: boolean;
  const servico = () => new ReportScheduleService<unknown>({
    backend: envios, reports: RELATORIOS, clock: () => NOW, requesterAccess,
    // O relatório personalizado é do dono-1: privado, só ele (e quem edita qualquer um) abre.
    definitions: async (scope) => (compartilhado || scope.actorId === 'dono-1' || scope.access.isOwner ? { report: RELATORIOS[0]!, definitionVersion: 1 } : null),
  } as ConstructorParameters<typeof ReportScheduleService<unknown>>[0]);
  const dono = () => ctx(escopo('dono-1', 'dono'));
  const previa = async (corpo: Record<string, unknown>) => {
    const { schedule } = await servico().create(dono(), { ...CORPO, ...corpo });
    return { id: schedule.id, ...(await servico().authorizationPreview(dono(), schedule.id)) };
  };

  beforeEach(() => {
    envios = new InMemoryReportScheduleBackend();
    compartilhado = false;
    pessoas({ 'dono-1': 'dono', ana: 'somente_leitura', bia: 'financeiro', caio: 'vendedor' }, envios);
  });

  it('relatório personalizado privado: 2 de 3 não receberiam, com o nome de cada um e o que fazer; autorizar continua possível', async () => {
    const { id, previewHash, resumo } = await previa({ source: { kind: 'personalizado', definitionId: DEFINICAO }, recipients: ['ana', 'bia', 'dono-1'] });
    expect(resumo.destinatarios.map((pessoa) => [pessoa.userId, pessoa.semAcesso])).toEqual([['ana', true], ['bia', true], ['dono-1', false]]);
    expect(resumo.semAcesso).toMatchObject({ quantidade: 2 });
    expect(resumo.semAcesso!.mensagem).toMatch(/^2 de 3 destinatários não vão receber/u);
    expect(resumo.semAcesso!.mensagem).toMatch(/compartilhe-o com a empresa antes de autorizar/u);
    expect((await servico().authorize(dono(), id, { previewHash })).schedule.status).toBe('ativo');
  });

  it('compartilhado com a empresa: ninguém fica de fora e o aviso não aparece; o hash não depende do acesso', async () => {
    const { id, previewHash } = await previa({ source: { kind: 'personalizado', definitionId: DEFINICAO }, recipients: ['ana', 'bia'] });
    compartilhado = true;
    const depois = await servico().authorizationPreview(dono(), id);
    expect(depois.resumo.semAcesso).toBeNull();
    expect(depois.resumo.destinatarios.every((pessoa) => pessoa.semAcesso === false)).toBe(true);
    expect(depois.previewHash).toBe(previewHash);
  });

  it('relatório da biblioteca: conta quem não abre a fonte, quem não tem relatórios e quem está com a conta desativada', async () => {
    envios.setMember(A, 'bia', { name: 'Bia SINTETICO', email: 'bia@empresa.test', userActive: false });
    const { resumo } = await previa({ source: { kind: 'biblioteca', reportKey: 'sintetico_financeiro' }, recipients: ['bia', 'caio', 'dono-1'] });
    expect(resumo.destinatarios.filter((pessoa) => pessoa.semAcesso).map((pessoa) => pessoa.userId)).toEqual(['bia', 'caio']);
    expect(resumo.semAcesso).toMatchObject({ quantidade: 2 });
    expect(resumo.semAcesso!.mensagem).not.toMatch(/compartilhe/u);
  });

  it('o dono do ENVIO perdeu o acesso ao relatório: a rotina suspende, então ninguém receberia', async () => {
    compartilhado = true;
    const { schedule } = await servico().create(ctx(escopo('bia', 'financeiro')), { ...CORPO, source: { kind: 'personalizado', definitionId: DEFINICAO }, recipients: ['dono-1', 'ana'] });
    compartilhado = false;
    const { resumo } = await servico().authorizationPreview(dono(), schedule.id);
    expect(resumo.semAcesso).toMatchObject({ quantidade: 2 });
    expect(resumo.semAcesso!.mensagem).toMatch(/quem criou o envio/iu);
  });
});

describe('B7: ao abrir para edição um relatório compartilhado, o servidor diz quantos deixariam de receber', () => {
  let contexto: Awaited<ReturnType<typeof buildTestApp>>;
  const envios = new InMemoryReportScheduleBackend();
  const definicoes = new InMemoryDefinitionsRepository();
  let atual: EffectiveAccess = preset('dono');
  // Compras: o financeiro e a somente leitura abrem; o vendedor não tem relatórios.
  const DEF = { dataset: 'compras_recebimentos', dimensions: ['produto'], measures: ['valor_recebido'], period: { preset: 'mes_atual' } };

  beforeAll(async () => {
    const comum = { now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async () => true };
    contexto = await buildTestApp({ RATE_LIMIT_MAX: '1000000' }, {
      ...accessTestMemberData(), reportsBuilder: { ...comum, definitions: definicoes, views: new InMemoryViewsRepository(), sends: { backend: envios, requesterAccess } }, reportsSchedules: { ...comum, backend: envios },
    } as unknown as Parameters<typeof buildTestApp>[1]);
    await contexto.app.ready();
    vi.spyOn(contexto.app.access, 'forRequest').mockImplementation(async () => atual);
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await contexto.close();
  });
  beforeEach(() => { atual = preset('dono'); pessoas({ 'dono-1': 'dono', ana: 'administrador', bia: 'financeiro', leo: 'somente_leitura', caio: 'vendedor' }, envios); });

  const pede = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const response = await sendAs(contexto.app, 'dono-1', { method, url, ...(payload === undefined ? {} : { payload: payload as never }) });
    expect(response.statusCode, response.body).toBeLessThan(300);
    return JSON.parse(response.body).data;
  };
  async function definicao(compartilhar = true): Promise<string> {
    const { definition } = await pede('POST', '/api/reports/definitions', { name: `Def ${randomUUID().slice(0, 8)} SINTETICO`, definition: DEF });
    if (compartilhar) await pede('POST', `/api/reports/definitions/${definition.id}/share`, { previewHash: (await pede('POST', `/api/reports/definitions/${definition.id}/share/preview`)).previewHash });
    return definition.id;
  }
  async function envio(definitionId: string, recipients: string[], extra: Partial<StoredSchedule> = {}): Promise<void> {
    await envios.transaction(A, (tx) => envios.repository.insert(tx, {
      ...A, id: randomUUID(), ownerId: 'dono-1', name: 'Envio SINTETICO', source: { kind: 'personalizado', definitionId, definitionVersion: 1 }, filters: { preset: 'mes_atual' }, format: 'csv',
      frequency: 'diaria', weekday: null, monthDay: null, localTime: '08:00', timeZone: 'America/Sao_Paulo', status: 'ativo', authorizationHash: null, authorizedBy: 'dono-1', authorizedAt: NOW.toISOString(),
      suspendedReason: null, version: 1, nextOccurrenceAt: null, idempotencyKey: null, requestFingerprint: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), createdBy: 'dono-1', updatedBy: null,
      recipients, ...extra,
    }));
  }
  const impacto = async (id: string) => (await pede('GET', `/api/reports/definitions/${id}`)).definition.sendImpact;

  it('conta cada pessoa uma vez, sem quem continua abrindo (dono e administrador), sem quem já não recebia e sem envio encerrado', async () => {
    const id = await definicao();
    await envio(id, ['ana', 'bia', 'leo', 'dono-1', 'caio']);
    await envio(id, ['bia'], { status: 'aguardando_autorizacao' });
    await envio(id, ['leo'], { status: 'encerrado' });
    await envio(await definicao(), ['leo']);
    const resposta = await impacto(id);
    expect(resposta).toMatchObject({ schedules: 2, recipients: 2, suspended: 0 });
    expect(resposta.message).toMatch(/2 envios agendados/u);
    expect(resposta.message).toMatch(/2 destinatários deixam de receber/u);
  });

  it('envio criado por quem perde o acesso: a rotina suspende e todos os que recebem deixam de receber', async () => {
    const id = await definicao();
    await envio(id, ['ana', 'dono-1'], { ownerId: 'bia' });
    expect(await impacto(id)).toMatchObject({ schedules: 1, recipients: 2, suspended: 1 });
  });

  it('sem envio, relatório privado ou pessoa que não edita → nada a avisar', async () => {
    expect(await impacto(await definicao())).toBeNull();
    const privado = await definicao(false);
    await envio(privado, ['bia']);
    expect(await impacto(privado)).toBeNull();
    const id = await definicao();
    await envio(id, ['bia']);
    atual = preset('somente_leitura');
    expect(await impacto(id)).toBeNull();
  });

  it('a conta bate com o que acontece: depois de salvar, a prévia do envio diz que a mesma pessoa não receberia', async () => {
    const id = await definicao();
    await envio(id, ['bia', 'dono-1']);
    expect((await impacto(id)).recipients).toBe(1);
    await pede('PATCH', `/api/reports/definitions/${id}`, { expectedVersion: 1, name: 'Editado SINTETICO' });
    expect(await impacto(id)).toBeNull();
  });
});
