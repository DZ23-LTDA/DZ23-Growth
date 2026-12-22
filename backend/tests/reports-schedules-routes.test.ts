import { afterEach, describe, expect, it, vi } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { reportsSchedulesRouteAccess } from '../api/src/access-control/route-inventory/f6-relatorios-envios.js';
import { registerReportsSchedulesRoutes } from '../api/src/plugins/reports-schedules.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../api/src/reports/engine/index.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { z } from 'zod';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportsSchedulesPluginDependencies } from '../api/src/plugins/reports-schedules.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { AccessTestMember, HttpMethod } from './helpers/access-members.js';

/*
 * F6-E1 (REQ-F6-018, REQ-F6-019, REQ-F6-022, REQ-F6-030): rotas dos envios agendados no app de teste, com o repositório em
 * memória. Acesso decidido no preValidation, antes de ler o corpo. Dados SINTETICOS.
 */
const URL_BASE = '/api/reports/schedules';
const COMPANY = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const lookup = metricLookupOf([]);
const filtros = reportFiltersSchema({});
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string }> = {
  key: 'sintetico_financeiro', title: 'Financeiro SINTETICO', module: 'finance',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    return buildReportResult(ctx, { reportKey: 'sintetico_financeiro', title: 'Financeiro SINTETICO', period: f.period, columns: [], rows: [], page: null, totals: {}, reconciliation: [], metrics: [], limitations: [] }, lookup);
  },
};
const BODY = {
  name: 'Semanal SINTETICO', source: { kind: 'biblioteca', reportKey: 'sintetico_financeiro' }, format: 'xlsx', filters: { preset: 'mes_atual' },
  frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: ['dono-1', 'leitura-1'], idempotencyKey: 'envio-SINTETICO-000001',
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

async function montar(options: { empty?: boolean } = {}) {
  const backend = new InMemoryReportScheduleBackend();
  for (const id of Object.keys(ACCESS_TEST_MEMBERS)) backend.setMember(COMPANY, id, { name: id, email: `${id}@exemplo.test`, userActive: true });
  const deps: ReportsSchedulesPluginDependencies = {
    reports: [RELATORIO], backend, now: () => new Date('2026-12-20T12:00:00.000Z'), timeZoneOf: async () => 'America/Sao_Paulo', moduleEnabled: async () => true,
  };
  const context = await buildTestApp({}, { ...accessTestMemberData(), reportsSchedules: deps } as Parameters<typeof buildTestApp>[1]);
  // Funciona antes e depois da junção (app.ts e helpers/app.ts).
  if (!context.app.hasRoute({ method: 'POST', url: URL_BASE })) await registerReportsSchedulesRoutes(context.app, deps);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => (options.empty ? EMPTY_ACCESS : preset(request.actor?.id as AccessTestMember)));
  fixtures.push({ close: () => context.close() });
  const send = (actor: AccessTestMember, method: HttpMethod, url: string, payload?: unknown) => sendAs(context.app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
  return { app: context.app, backend, send, trilha: () => context.auditTrail.rows.filter((row) => row.action.startsWith('reports.schedule.')).map((row) => row.action) };
}
const data = (response: { body: string }) => JSON.parse(response.body).data;

describe('F6-E1: rotas dos envios agendados', () => {
  it('o fragmento cobre exatamente as rotas registradas', async () => {
    const { app } = await montar();
    expect(reportsSchedulesRouteAccess.name).toBe('f6-relatorios-envios');
    expect(Object.keys(reportsSchedulesRouteAccess.routes).sort()).toEqual([
      `DELETE ${URL_BASE}/:id`, `GET ${URL_BASE}`, `GET ${URL_BASE}/:id`, `GET ${URL_BASE}/:id/deliveries`, `PATCH ${URL_BASE}/:id`, `POST ${URL_BASE}`,
      `POST ${URL_BASE}/:id/authorization/preview`, `POST ${URL_BASE}/:id/authorize`, `POST ${URL_BASE}/:id/pause`, `POST ${URL_BASE}/:id/resume`,
    ].sort());
    for (const route of Object.keys(reportsSchedulesRouteAccess.routes)) {
      const [method, url] = route.split(' ') as [HttpMethod, string];
      expect(app.hasRoute({ method, url }), route).toBe(true);
    }
  });

  it('perfil sem a ação → 403 antes de ler o corpo; perfil vazio → 403 em todas', async () => {
    const { send } = await montar();
    expect((await send('vendedor-1', 'POST', URL_BASE, { lixo: true })).statusCode).toBe(403);
    expect((await send('leitura-1', 'POST', URL_BASE, { lixo: true })).statusCode).toBe(403);
    for (const path of ['authorization/preview', 'authorize']) {
      expect((await send('financeiro-1', 'POST', `${URL_BASE}/nao-existe/${path}`, { lixo: true })).statusCode, path).toBe(403);
    }
    const vazio = await montar({ empty: true });
    for (const route of Object.keys(reportsSchedulesRouteAccess.routes)) {
      const [method, url] = route.split(' ') as [HttpMethod, string];
      const response = await vazio.send('dono-1', method, url.replace(':id', '00000000-0000-4000-8000-000000000001'), method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(response.statusCode, route).toBe(403);
    }
  });

  it('empresa que não é a da sessão → 403 WORKSPACE_RECORD_COMPANY_DENIED', async () => {
    const { send } = await montar();
    for (const [method, url] of [['GET', URL_BASE], ['POST', URL_BASE]] as const) {
      const response = await send('dono-1', method, `${url}?companyId=company-2`, method === 'POST' ? BODY : undefined);
      expect(response.statusCode).toBe(403);
      expect(errorCode(response.body)).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    }
  });

  it('fluxo: criar (201) → repetir (200) → prévia → autorizar → pausar → retomar → editar → encerrar, com trilha', async () => {
    const { send, trilha } = await montar();
    const created = await send('financeiro-1', 'POST', URL_BASE, BODY);
    expect(created.statusCode, created.body).toBe(201);
    const { id } = data(created).schedule;
    expect((await send('financeiro-1', 'POST', URL_BASE, BODY)).statusCode).toBe(200);
    const url = `${URL_BASE}/${id}`;
    const preview = await send('dono-1', 'POST', `${url}/authorization/preview`, {});
    expect(preview.statusCode, preview.body).toBe(200);
    expect(data(preview).resumo.proximasOcorrencias).toHaveLength(3);
    const stale = await send('dono-1', 'POST', `${url}/authorize`, { previewHash: 'a'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([409, 'REPORT_PREVIEW_STALE']);
    expect(data(await send('dono-1', 'POST', `${url}/authorize`, { previewHash: data(preview).previewHash })).schedule.status).toBe('ativo');
    expect(data(await send('financeiro-1', 'POST', `${url}/pause`, {})).schedule.status).toBe('pausado');
    expect(data(await send('financeiro-1', 'POST', `${url}/resume`, {})).schedule.status).toBe('ativo');
    expect(data(await send('financeiro-1', 'PATCH', url, { expectedVersion: 1, localTime: '09:00' })).schedule).toMatchObject({ status: 'aguardando_autorizacao', version: 2 });
    expect(data(await send('financeiro-1', 'DELETE', url)).schedule.status).toBe('encerrado');
    expect(trilha()).toEqual(['created', 'authorized', 'paused', 'resumed', 'edited', 'closed'].map((name) => `reports.schedule.${name}`));
  });

  it('lista e detalhe: o destinatário vê; o contador não (404); nunca a chave de repetição nem o hash interno', async () => {
    const { send } = await montar();
    const { id } = data(await send('financeiro-1', 'POST', URL_BASE, BODY)).schedule;
    expect(data(await send('leitura-1', 'GET', URL_BASE)).items.map((item: { id: string }) => item.id)).toEqual([id]);
    expect(data(await send('contador-1', 'GET', URL_BASE)).items).toEqual([]);
    const hidden = await send('contador-1', 'GET', `${URL_BASE}/${id}`);
    expect([hidden.statusCode, errorCode(hidden.body)]).toEqual([404, 'REPORT_SCHEDULE_NOT_FOUND']);
    expect((await send('dono-1', 'GET', `${URL_BASE}/nao-e-uuid`)).statusCode).toBe(404);
    const body = (await send('dono-1', 'GET', `${URL_BASE}/${id}`)).body;
    expect(body).not.toMatch(/idempotencyKey|requestFingerprint|authorizationHash/u);
  });

  it('entregas paginadas: quem recebe vê só as suas; página inválida → 400', async () => {
    const { send, backend } = await montar();
    const { id } = data(await send('financeiro-1', 'POST', URL_BASE, BODY)).schedule;
    for (const recipientUserId of ['dono-1', 'leitura-1']) {
      await backend.transaction(COMPANY, (tx) => backend.repository.insertDelivery(tx, COMPANY, {
        id: crypto.randomUUID(), scheduleId: id, scheduleVersion: 1, occurrenceKey: '2026-12-21T08:00', recipientUserId, status: 'pulada', reason: 'sem_provedor',
        exportId: null, provider: null, providerMessageId: null, bodySha256: null, createdAt: '2026-12-21T11:00:00.000Z', createdBy: 'sistema:teste',
      }));
    }
    const all = data(await send('financeiro-1', 'GET', `${URL_BASE}/${id}/deliveries?page=1&pageSize=1`));
    expect([all.total, all.items.length]).toEqual([2, 1]);
    const own = data(await send('leitura-1', 'GET', `${URL_BASE}/${id}/deliveries`));
    expect(own.items.map((item: { recipientUserId: string }) => item.recipientUserId)).toEqual(['leitura-1']);
    expect((await send('financeiro-1', 'GET', `${URL_BASE}/${id}/deliveries?page=0`)).statusCode).toBe(400);
  });
});
