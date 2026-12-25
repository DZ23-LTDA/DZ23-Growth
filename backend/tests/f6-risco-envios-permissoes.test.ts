import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../api/src/access-control/access.types.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { registerReportsExportsRoutes } from '../api/src/plugins/reports-exports.js';
import { registerReportsSchedulesRoutes } from '../api/src/plugins/reports-schedules.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { scheduleAuthorizationHash } from '../api/src/reports/schedules/schedule.service.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { z } from 'zod';
import type { AccessAction, AccessGrant, AccessResource, EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportsExportsPluginDependencies } from '../api/src/plugins/reports-exports.js';
import type { ReportsSchedulesPluginDependencies } from '../api/src/plugins/reports-schedules.js';
import type { ExportAccessScope } from '../api/src/reports/export/access-scope.js';
import type { ReportExportRow } from '../api/src/reports/export/export.repository.js';
import type { StoredSchedule } from '../api/src/reports/schedules/schedule.repository.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * FIX-F6-RISCO, item c: envios agendados e exportações dizem em `capabilities` o que a pessoa pode fazer, e o que está escrito ali é o
 * que a rota aceita — em todo perfil da matriz da H3, com o papel da empresa que grava e com o que só lê. O teste não repete a regra:
 * chama a rota de verdade para cada ação e compara. Dados SINTETICOS, em memória.
 */
const COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const AGORA = '2026-12-21T15:00:00.000Z';
const ENVIOS = '/api/reports/schedules';
const EXPORTACOES = '/api/reports/exports';
const lookup = metricLookupOf([]);
const filtros = reportFiltersSchema({});
const relatorio = (key: string, resource: AccessResource): LibraryReport<z.infer<typeof filtros>, { id: string }> => ({
  key, title: `${key} SINTETICO`, module: resource === 'reports' ? 'crm' : 'finance', access: (actorId, access) => decideAccess(actorId, access, { resource, action: 'view' }), filters: filtros,
  run: async (ctx, f) => buildReportResult(ctx, { reportKey: key, title: key, period: f.period, columns: [], rows: [], page: null, totals: {}, reconciliation: [], metrics: [], limitations: [] }, lookup),
});
const RELATORIOS = [relatorio('sintetico_aberto', 'reports'), relatorio('sintetico_financeiro', 'finance_receivables')];

const acesso = (nome: string, grants: readonly AccessGrant[], isOwner = false): EffectiveAccess => ({
  profileId: `risco:${nome}`, profileName: nome, isOwner, grants: grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const com = (resource: AccessResource, actions: AccessAction[], ownOnly = false): AccessGrant => ({ resource, actions, ownOnly });
const TODAS: AccessAction[] = ['view', 'create', 'edit', 'delete', 'approve'];
/** Os perfis da matriz da H3 (`f6-matriz-acesso.test.ts`) e os que separam as ações dos envios. */
const PERFIS: ReadonlyArray<readonly [string, EffectiveAccess]> = [
  ...PRESET_PROFILE_KEYS.map((key) => [key, acesso(key, PRESET_PROFILES[key].grants, PRESET_PROFILES[key].isOwner)] as const),
  ['vazio', EMPTY_ACCESS],
  ['só ver relatórios', acesso('ver', [com('reports', ['view'])])],
  ['só criar, sem ver', acesso('criar', [com('reports', ['create'])])],
  ['só autorizar', acesso('autorizar', [com('reports', ['view', 'approve'])])],
  ['autorizar só os seus', acesso('autorizar-seus', [com('reports', TODAS, true)])],
  ['tudo menos relatórios', acesso('sem-relatorios', ACCESS_RESOURCES.filter((resource) => resource !== 'reports').map((resource) => com(resource, [...TODAS])))],
  ['tudo só os seus', acesso('so-os-seus', ACCESS_RESOURCES.map((resource) => com(resource, [...TODAS], true)))],
  ['tudo sem ser dono', acesso('tudo', ACCESS_RESOURCES.map((resource) => com(resource, [...TODAS])))],
  ['edita de todos, não autoriza', acesso('edita-todos', [com('reports', ['view', 'create', 'edit', 'delete'])])],
  ['ver e editar, sem encerrar', acesso('sem-encerrar', [com('reports', ['view', 'edit'], true), com('finance_receivables', ['view'])])],
];
/** Mesmo perfil com o papel da empresa que grava e com o que só lê (o RBAC vem antes do perfil em toda escrita). */
const PAPEIS = [['papel que grava', 'admin-1'], ['papel que só lê', 'leitura-1']] as const satisfies ReadonlyArray<readonly [string, AccessTestMember]>;
const CASOS = PERFIS.flatMap(([nome, perfil]) => PAPEIS.map(([papel, ator]) => [`${nome} · ${papel}`, perfil, ator] as const));
const OUTRA: AccessTestMember = 'dono-1';

describe('FIX-F6-RISCO c: `capabilities` = o que a rota aceita', () => {
  let contexto: Awaited<ReturnType<typeof buildTestApp>>;
  let atual: EffectiveAccess = EMPTY_ACCESS;
  let moduloLigado = true;
  const envios = new InMemoryReportScheduleBackend();
  const exportacoes = new InMemoryReportExportBackend();

  beforeAll(async () => {
    for (const id of Object.keys(ACCESS_TEST_MEMBERS)) envios.setMember(COMPANY, id, { name: id, email: `${id}@exemplo.test`, userActive: true });
    const comum = { reports: RELATORIOS, now: () => new Date(AGORA), timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async (_scope: unknown, modulo: string) => moduloLigado || modulo !== 'finance' };
    const reportsSchedules: ReportsSchedulesPluginDependencies = { ...comum, backend: envios };
    const reportsExports: ReportsExportsPluginDependencies = {
      ...comum, backend: exportacoes, metricCatalog: [],
      storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async ({ key }) => `https://armazenamento.sintetico.test/${key}` },
    };
    contexto = await buildTestApp({ RATE_LIMIT_MAX: '1000000' }, { ...accessTestMemberData(), reportsSchedules, reportsExports } as Parameters<typeof buildTestApp>[1]);
    if (!contexto.app.hasRoute({ method: 'POST', url: ENVIOS })) await registerReportsSchedulesRoutes(contexto.app, reportsSchedules);
    if (!contexto.app.hasRoute({ method: 'POST', url: EXPORTACOES })) await registerReportsExportsRoutes(contexto.app, reportsExports);
    await contexto.app.ready();
    vi.spyOn(contexto.app.access, 'forRequest').mockImplementation(async () => atual);
  }, 120_000);
  afterAll(async () => {
    vi.restoreAllMocks();
    await contexto.close();
  });

  const pede = (ator: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(contexto.app, ator, { method, url, ...(payload === undefined ? {} : { payload }) });
  const dados = (response: { body: string }) => JSON.parse(response.body).data;

  async function semear(ator: AccessTestMember, reportKey: string): Promise<StoredSchedule[]> {
    // A lista do servidor corta em 200: os envios dos casos anteriores saem da empresa.
    for (const antigo of envios.schedules) if (antigo.companyId === COMPANY.companyId) envios.tamper(antigo.id, { companyId: 'outra-empresa' });
    const linhas: StoredSchedule[] = [];
    for (const ownerId of [ator, OUTRA]) {
      for (const [status, updatedBy] of [['aguardando_autorizacao', ownerId], ['ativo', OUTRA], ['pausado', ator], ['pausado', OUTRA], ['suspenso', 'sistema:rotina'], ['encerrado', ownerId]] as const) {
        const base: StoredSchedule = {
          ...COMPANY, id: randomUUID(), ownerId, name: `${status} SINTETICO`, source: { kind: 'biblioteca', reportKey }, filters: { preset: 'mes_atual', granularity: 'dia' }, format: 'csv',
          frequency: 'diaria', weekday: null, monthDay: null, localTime: '08:00', timeZone: 'America/Sao_Paulo', status, authorizationHash: null, authorizedBy: null, authorizedAt: null,
          suspendedReason: status === 'suspenso' ? 'dono_sem_permissao' : null, version: 1, nextOccurrenceAt: status === 'ativo' ? '2026-12-22T11:00:00.000Z' : null, idempotencyKey: null,
          requestFingerprint: null, createdAt: AGORA, updatedAt: AGORA, createdBy: ownerId, updatedBy, recipients: [ator, OUTRA],
        };
        const linha = status === 'ativo' || status === 'pausado' ? { ...base, authorizationHash: scheduleAuthorizationHash(base), authorizedBy: OUTRA, authorizedAt: AGORA } : base;
        await envios.transaction(COMPANY, (tx) => envios.repository.insert(tx, linha));
        linhas.push(linha);
      }
    }
    return linhas;
  }
  /** Cada ação pela rota real; a linha volta ao que era depois. */
  async function aceita(ator: AccessTestMember, linha: StoredSchedule): Promise<Record<string, boolean>> {
    const url = `${ENVIOS}/${linha.id}`;
    const ok = async (work: () => Promise<{ statusCode: number; body: string }>) => {
      const response = await work();
      envios.tamper(linha.id, linha);
      expect(response.statusCode, response.body).toBeLessThan(500);
      return response.statusCode < 400;
    };
    return {
      edit: await ok(() => pede(ator, 'PATCH', url, { expectedVersion: 1, localTime: '09:00' })),
      authorize: await ok(async () => {
        const previa = await pede(ator, 'POST', `${url}/authorization/preview`, {});
        return pede(ator, 'POST', `${url}/authorize`, { previewHash: previa.statusCode === 200 ? dados(previa).previewHash : 'a'.repeat(64) });
      }),
      pause: linha.status !== 'pausado' && await ok(() => pede(ator, 'POST', `${url}/pause`, {})),
      resume: linha.status !== 'ativo' && await ok(() => pede(ator, 'POST', `${url}/resume`, {})),
      close: linha.status !== 'encerrado' && await ok(() => pede(ator, 'DELETE', url)),
    };
  }

  it.each(CASOS)('envios agendados — %s', async (_nome, perfil, ator) => {
    atual = perfil;
    for (const reportKey of ['sintetico_aberto', 'sintetico_financeiro']) {
      const linhas = await semear(ator, reportKey);
      const lista = await pede(ator, 'GET', ENVIOS);
      const criou = await pede(ator, 'POST', ENVIOS, { name: 'Novo SINTETICO', source: { kind: 'biblioteca', reportKey: 'sintetico_aberto' }, format: 'csv', frequency: 'diaria', localTime: '08:00', recipients: [OUTRA] });
      if (lista.statusCode === 403) {
        expect(criou.statusCode).toBeGreaterThanOrEqual(400);
        for (const linha of linhas) expect(Object.values(await aceita(ator, linha)).some(Boolean), `${linha.status} de ${linha.ownerId}`).toBe(false);
        continue;
      }
      expect(lista.statusCode, lista.body).toBe(200);
      expect(dados(lista).capabilities).toEqual({ create: criou.statusCode === 201 });
      const vistos = new Map((dados(lista).items as Array<{ id: string; capabilities: Record<string, boolean> }>).map((item) => [item.id, item]));
      for (const linha of linhas) {
        const rotulo = `${reportKey} · ${linha.status} de ${linha.ownerId}, por último ${linha.updatedBy}`;
        expect(vistos.get(linha.id)?.capabilities, rotulo).toEqual(await aceita(ator, linha));
        expect(dados(await pede(ator, 'GET', `${ENVIOS}/${linha.id}`)).schedule.capabilities, rotulo).toEqual(vistos.get(linha.id)!.capabilities);
      }
    }
  }, 60_000);

  it('módulo do relatório desligado na empresa: não oferece editar nem autorizar; encerrar e pausar continuam', async () => {
    atual = PERFIS[0]![1];
    moduloLigado = false;
    try {
      const linhas = await semear('admin-1', 'sintetico_financeiro');
      const itens = dados(await pede('admin-1', 'GET', ENVIOS)).items as Array<{ id: string; capabilities: Record<string, boolean> }>;
      for (const linha of linhas) expect(itens.find((item) => item.id === linha.id)?.capabilities, linha.status).toEqual(await aceita('admin-1', linha));
    } finally {
      moduloLigado = true;
    }
  });

  const RECORTE = (isOwner: boolean, actions: string[], ownOnly: string[] = []): ExportAccessScope => ({ version: 1, isOwner, actions, ownOnly, businessUnitIds: [], costCenterIds: 'all', bankAccountIds: 'all' });
  async function semearExportacoes(ator: AccessTestMember): Promise<ReportExportRow[]> {
    (Reflect.get(exportacoes, 'store') as Map<string, ReportExportRow>).clear(); // a lista corta em 200: cada caso começa vazio
    const linhas: ReportExportRow[] = [];
    for (const requestedBy of [ator, OUTRA]) {
      for (const reportKey of ['sintetico_aberto', 'sintetico_financeiro', 'sintetico_que_saiu']) {
        for (const [status, expiresAt, accessScope] of [
          ['pronto', '2026-12-28T15:00:00.000Z', RECORTE(false, ['reports:view'])], ['pronto', '2026-12-28T15:00:00.000Z', RECORTE(false, ['finance_receivables:view', 'reports:view'], ['reports:view'])],
          ['pronto', '2026-12-28T15:00:00.000Z', RECORTE(true, ['reports:view'])], ['pronto', '2026-12-28T15:00:00.000Z', null], ['pronto', '2026-12-21T15:00:00.000Z', RECORTE(false, [])],
          ['pendente', null, null], ['gerando', null, null], ['falhou', null, null], ['expirado', '2026-12-20T15:00:00.000Z', RECORTE(false, [])],
        ] as const) {
          const linha: ReportExportRow = { ...exportacoes.seed({ ...COMPANY, requestedBy, reportKey, status }), id: randomUUID(), expiresAt, accessScope };
          await exportacoes.transaction(COMPANY, (tx) => exportacoes.repository.insert(tx, linha));
          linhas.push(linha);
        }
      }
    }
    return linhas;
  }

  it.each(CASOS)('exportações — %s', async (_nome, perfil, ator) => {
    atual = perfil;
    const linhas = await semearExportacoes(ator);
    const lista = await pede(ator, 'GET', `${EXPORTACOES}?limit=200`);
    const itens = lista.statusCode === 403 ? new Map() : new Map((dados(lista).items as Array<{ id: string; capabilities: { download: boolean } }>).map((item) => [item.id, item]));
    const deOutra = await pede(ator, 'GET', `${EXPORTACOES}/${linhas.find((linha) => linha.requestedBy === OUTRA)!.id}`);
    if (lista.statusCode !== 403) expect(dados(lista).capabilities).toEqual({ seeAll: deOutra.statusCode === 200 });
    for (const linha of linhas) {
      const baixa = await pede(ator, 'GET', `${EXPORTACOES}/${linha.id}/download?modo=link`);
      expect(baixa.statusCode, baixa.body).toBeLessThan(500);
      const uma = await pede(ator, 'GET', `${EXPORTACOES}/${linha.id}`);
      const rotulo = `${linha.reportKey} ${linha.status} de ${linha.requestedBy}`;
      // Visível na lista se, e só se, o item sozinho também é; e as duas respostas dizem o mesmo.
      expect(itens.has(linha.id), rotulo).toBe(uma.statusCode === 200);
      if (itens.has(linha.id)) expect(itens.get(linha.id).capabilities, rotulo).toEqual({ download: baixa.statusCode === 200 });
      expect(uma.statusCode === 200 ? dados(uma).export.capabilities : { download: false }, rotulo).toEqual({ download: baixa.statusCode === 200 });
    }
  }, 60_000);
});