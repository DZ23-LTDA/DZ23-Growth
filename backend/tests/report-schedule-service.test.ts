import { beforeEach, describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';

import type { z } from 'zod';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { ReportScope } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';

/*
 * F6-E1 (REQ-F6-018, REQ-F6-019, REQ-F6-022; R-F6-01; ADR-0009 §2.9): agendamento com autorização vinculada à prévia, em
 * memória. Estados: aguardando_autorizacao → ativo ⇄ pausado → encerrado; ativo → suspenso (a rotina). Dados SINTETICOS.
 */
const NOW = new Date('2026-12-20T12:00:00.000Z');
const A = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-sintetico', companyId: 'empresa-b' };
const lookup = metricLookupOf([]);
const filtros = reportFiltersSchema({});
const RELATORIO: LibraryReport<z.infer<typeof filtros>, { id: string }> = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'finance_receivables', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    return buildReportResult(ctx, { reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: f.period, columns: [], rows: [], page: null, totals: {}, reconciliation: [], metrics: [], limitations: [] }, lookup);
  },
};

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const escopo = (key: PresetProfileKey, company = A, actorId = `${key}-1`): ReportScope => reportScopeOf({
  ...company, actorId, access: preset(key), memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW,
});

const BODY = {
  name: 'Vendas da semana SINTETICO', source: { kind: 'biblioteca', reportKey: 'sintetico_vendas' }, format: 'csv', filters: { preset: 'mes_atual' },
  frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: ['ana', 'bia'],
};

let backend: InMemoryReportScheduleBackend;
let events: AuditEvent[];
let service: ReportScheduleService<unknown>;
const clock = { now: NOW };
const sink: AuditSink = { async record(_request, event) { events.push(structuredClone(event)); } };
const ctx = (scope: ReportScope) => ({ scope, audit: { sink, request: { id: 'req-SINTETICO' } } });
const financeiro = () => ctx(escopo('financeiro'));
const dono = () => ctx(escopo('dono'));
const erro = (promise: Promise<unknown>) => promise.then(() => ({ code: 'SEM_ERRO' }), (caught: unknown) => caught as { code?: string; statusCode?: number });

beforeEach(() => {
  clock.now = NOW;
  events = [];
  backend = new InMemoryReportScheduleBackend();
  for (const id of ['ana', 'bia', 'caio', 'financeiro-1', 'dono-1']) backend.setMember(A, id, { name: `${id} SINTETICO`, email: `${id}@empresa.test`, userActive: true });
  backend.setMember(B, 'zeca', { name: 'Zeca SINTETICO', email: 'zeca@outra.test', userActive: true });
  service = new ReportScheduleService<unknown>({ backend, reports: [RELATORIO], clock: () => clock.now });
});

const criar = async (body: unknown = BODY) => (await service.create(financeiro(), body)).schedule;
const autorizar = async (id: string) => {
  const { previewHash } = await service.authorizationPreview(dono(), id);
  return service.authorize(dono(), id, { previewHash });
};

describe('F6-E1: criar o agendamento', () => {
  it('nasce aguardando autorização, versão 1, no fuso da empresa, com evento e trilha', async () => {
    const schedule = await criar();
    expect(schedule).toMatchObject({ status: 'aguardando_autorizacao', version: 1, ownerId: 'financeiro-1', timeZone: 'America/Sao_Paulo', nextOccurrenceAt: null, recipients: ['ana', 'bia'] });
    expect(events.map((event) => event.action)).toEqual(['reports.schedule.created']);
    expect(backend.events.map((event) => event.kind)).toEqual(['criado']);
  });

  it('destinatário de outra empresa → 422 REPORT_SCHEDULE_RECIPIENT_INVALID; nada gravado', async () => {
    expect(await erro(service.create(financeiro(), { ...BODY, recipients: ['ana', 'zeca'] }))).toMatchObject({ code: 'REPORT_SCHEDULE_RECIPIENT_INVALID', statusCode: 422 });
    expect(backend.schedules).toEqual([]);
    expect(events).toEqual([]);
  });

  it('21 destinatários e nenhum destinatário → 422 REPORT_SCHEDULE_RECIPIENTS_LIMIT; 20 entram', async () => {
    const many = Array.from({ length: 21 }, (_, index) => `membro-${index}`);
    for (const id of many) backend.setMember(A, id, { name: id, email: `${id}@empresa.test`, userActive: true });
    expect(await erro(service.create(financeiro(), { ...BODY, recipients: many }))).toMatchObject({ code: 'REPORT_SCHEDULE_RECIPIENTS_LIMIT', statusCode: 422 });
    expect(await erro(service.create(financeiro(), { ...BODY, recipients: [] }))).toMatchObject({ code: 'REPORT_SCHEDULE_RECIPIENTS_LIMIT', statusCode: 422 });
    expect((await criar({ ...BODY, recipients: many.slice(0, 20) })).recipients).toHaveLength(20);
  });

  it('frequência incoerente, formato, relatório e filtro desconhecidos são recusados', async () => {
    expect(await erro(service.create(financeiro(), { ...BODY, weekday: undefined }))).toMatchObject({ code: 'REPORT_SCHEDULE_REQUEST_INVALID', statusCode: 400 });
    expect(await erro(service.create(financeiro(), { ...BODY, frequency: 'mensal', weekday: undefined, monthDay: 29 }))).toMatchObject({ code: 'REPORT_SCHEDULE_REQUEST_INVALID' });
    expect(await erro(service.create(financeiro(), { ...BODY, localTime: '8h' }))).toMatchObject({ code: 'REPORT_SCHEDULE_REQUEST_INVALID' });
    expect(await erro(service.create(financeiro(), { ...BODY, format: 'ods' }))).toMatchObject({ code: 'REPORT_EXPORT_FORMAT_INVALID', statusCode: 400 });
    expect(await erro(service.create(financeiro(), { ...BODY, source: { kind: 'biblioteca', reportKey: 'nao_existe' } }))).toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
    expect(await erro(service.create(financeiro(), { ...BODY, filters: { preset: 'mes_atual', estranho: 'x' } }))).toMatchObject({ code: 'REPORT_QUERY_INVALID', statusCode: 400 });
  });

  it('csv, xlsx e pdf são aceitos no agendamento', async () => {
    for (const format of ['csv', 'xlsx', 'pdf']) expect((await criar({ ...BODY, format })).format).toBe(format);
  });

  it('sem relatórios: criar → 403; mesma chave repete, outro corpo → 409', async () => {
    expect(await erro(service.create(ctx(escopo('vendedor')), BODY))).toMatchObject({ statusCode: 403 });
    const body = { ...BODY, idempotencyKey: 'agendamento-SINTETICO-0001' };
    const first = await service.create(financeiro(), body);
    expect(await service.create(financeiro(), body)).toMatchObject({ replayed: true, schedule: { id: first.schedule.id } });
    expect(await erro(service.create(financeiro(), { ...body, localTime: '09:00' }))).toMatchObject({ code: 'REPORT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(backend.schedules).toHaveLength(1);
  });

  it('trilha falhou → nada gravado', async () => {
    const quebrada = { scope: escopo('financeiro'), audit: { sink: { async record() { throw new Error('trilha fora'); } }, request: { id: 'x' } } };
    expect(await erro(service.create(quebrada, BODY))).toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
    expect(backend.schedules).toEqual([]);
  });
});

describe('F6-E1: autorização vinculada à prévia', () => {
  it('a prévia mostra fonte, filtros, formato, frequência, próximas 3 datas e destinatários; autorizar ativa', async () => {
    const { id } = await criar();
    const { resumo, previewHash } = await service.authorizationPreview(dono(), id);
    expect(resumo).toMatchObject({
      fonte: { kind: 'biblioteca', reportKey: 'sintetico_vendas', titulo: 'Vendas SINTETICO' }, filtros: { preset: 'mes_atual' }, formato: 'csv',
      frequencia: { tipo: 'semanal', diaSemana: 1, hora: '08:00', fuso: 'America/Sao_Paulo' },
      destinatarios: [{ userId: 'ana', name: 'ana SINTETICO', temEmail: true }, { userId: 'bia', name: 'bia SINTETICO', temEmail: true }],
    });
    expect(resumo.proximasOcorrencias.map((item) => item.at)).toEqual(['2026-12-21T11:00:00.000Z', '2026-12-28T11:00:00.000Z', '2027-01-04T11:00:00.000Z']);
    const { schedule } = await service.authorize(dono(), id, { previewHash });
    expect(schedule).toMatchObject({ status: 'ativo', authorizedBy: 'dono-1', nextOccurrenceAt: '2026-12-21T11:00:00.000Z' });
    expect(backend.events.at(-1)).toMatchObject({ kind: 'autorizado', previewHash, actorId: 'dono-1' });
    expect(events.at(-1)!.action).toBe('reports.schedule.authorized');
    expect(await service.authorize(dono(), id, { previewHash })).toMatchObject({ replayed: true });
  });

  it('só dono e administrador autorizam (R-F6-01): financeiro e contador → 403, também na prévia', async () => {
    const { id } = await criar();
    const { previewHash } = await service.authorizationPreview(dono(), id);
    for (const key of ['financeiro', 'contador', 'somente_leitura'] as const) {
      expect(await erro(service.authorizationPreview(ctx(escopo(key)), id)), key).toMatchObject({ statusCode: 403 });
      expect(await erro(service.authorize(ctx(escopo(key)), id, { previewHash })), key).toMatchObject({ statusCode: 403 });
    }
    expect((await service.authorize(ctx(escopo('administrador')), id, { previewHash })).schedule.status).toBe('ativo');
  });

  it('trocar destinatário depois da prévia → 409 REPORT_PREVIEW_STALE', async () => {
    const { id } = await criar();
    const { previewHash } = await service.authorizationPreview(dono(), id);
    await service.edit(financeiro(), id, { expectedVersion: 1, recipients: ['ana', 'caio'] });
    expect(await erro(service.authorize(dono(), id, { previewHash }))).toMatchObject({ code: 'REPORT_PREVIEW_STALE', statusCode: 409 });
  });

  it('destinatário que saiu da empresa depois da prévia → 422 ao autorizar', async () => {
    const { id } = await criar();
    const { previewHash } = await service.authorizationPreview(dono(), id);
    backend.setMember(A, 'bia', null);
    expect(await erro(service.authorize(dono(), id, { previewHash }))).toMatchObject({ code: 'REPORT_SCHEDULE_RECIPIENT_INVALID', statusCode: 422 });
  });

  it('PATCH de destinatário em agendamento ativo → versão 2, aguardando autorização, sem próxima ocorrência', async () => {
    const { id } = await criar();
    await autorizar(id);
    const { schedule } = await service.edit(financeiro(), id, { expectedVersion: 1, recipients: ['caio'] });
    expect(schedule).toMatchObject({ status: 'aguardando_autorizacao', version: 2, authorizedBy: null, authorizedAt: null, nextOccurrenceAt: null, recipients: ['caio'] });
    expect(events.at(-1)!.action).toBe('reports.schedule.edited');
    expect(await erro(service.edit(financeiro(), id, { expectedVersion: 1, name: 'Velha' }))).toMatchObject({ code: 'REPORT_CONCURRENT_UPDATE', statusCode: 409 });
  });
});

describe('F6-E1: pausar, retomar e encerrar', () => {
  it('pausa e retoma sem nova autorização quando nada mudou; o que venceu na pausa não é enviado', async () => {
    const { id } = await criar();
    await autorizar(id);
    expect((await service.pause(financeiro(), id)).schedule).toMatchObject({ status: 'pausado', nextOccurrenceAt: null });
    clock.now = new Date('2027-01-05T12:00:00.000Z');
    expect((await service.resume(financeiro(), id)).schedule).toMatchObject({ status: 'ativo', nextOccurrenceAt: '2027-01-11T11:00:00.000Z' });
    expect(events.slice(-2).map((event) => event.action)).toEqual(['reports.schedule.paused', 'reports.schedule.resumed']);
  });

  it('editado durante a pausa → retomar exige autorização de novo (409)', async () => {
    const { id } = await criar();
    await autorizar(id);
    await service.pause(financeiro(), id);
    await service.edit(financeiro(), id, { expectedVersion: 1, localTime: '09:00' });
    expect(await erro(service.resume(financeiro(), id))).toMatchObject({ code: 'REPORT_SCHEDULE_STATE_INVALID', statusCode: 409 });
  });

  it('pausado por quem autoriza → o dono do agendamento sem "autorizar" não retoma', async () => {
    const { id } = await criar();
    await autorizar(id);
    await service.pause(dono(), id);
    expect(await erro(service.resume(financeiro(), id))).toMatchObject({ statusCode: 403 });
    expect((await service.resume(dono(), id)).schedule.status).toBe('ativo');
  });

  it('encerrar é definitivo e pode repetir; encerrado não edita nem autoriza', async () => {
    const { id } = await criar();
    expect(await service.close(financeiro(), id)).toMatchObject({ replayed: false, schedule: { status: 'encerrado' } });
    expect(await service.close(financeiro(), id)).toMatchObject({ replayed: true });
    expect(events.at(-1)!.action).toBe('reports.schedule.closed');
    expect(await erro(service.edit(financeiro(), id, { expectedVersion: 1, name: 'Outra' }))).toMatchObject({ code: 'REPORT_SCHEDULE_STATE_INVALID' });
    expect(await erro(autorizar(id))).toMatchObject({ code: 'REPORT_SCHEDULE_STATE_INVALID' });
  });
});

describe('F6-E1: relatório personalizado como fonte', () => {
  const DEFINICAO = '11111111-2222-4333-8444-555555555555';
  it('prende a versão da definição; editar pode trocar a versão; arquivada → 404', async () => {
    let arquivada = false;
    service = new ReportScheduleService<unknown>({
      backend, reports: [], clock: () => clock.now,
      definitions: async (_scope, id, version) => (arquivada || id !== DEFINICAO ? null : { report: RELATORIO, definitionVersion: version ?? 3 }),
    });
    const { schedule } = await service.create(financeiro(), { ...BODY, source: { kind: 'personalizado', definitionId: DEFINICAO.toUpperCase() } });
    expect(schedule.source).toEqual({ kind: 'personalizado', definitionId: DEFINICAO, definitionVersion: 3 });
    expect((await service.edit(financeiro(), schedule.id, { expectedVersion: 1, name: 'Só o nome' })).schedule.source).toMatchObject({ definitionVersion: 3 });
    expect((await service.edit(financeiro(), schedule.id, { expectedVersion: 2, definitionVersion: 4 })).schedule.source).toMatchObject({ definitionVersion: 4 });
    arquivada = true;
    expect(await erro(service.authorizationPreview(dono(), schedule.id))).toMatchObject({ code: 'REPORT_NOT_FOUND', statusCode: 404 });
  });
});

describe('F6-E1: quem vê', () => {
  it('dono do agendamento, destinatário e quem autoriza veem; colega e outra empresa → o mesmo 404', async () => {
    const { id } = await criar();
    expect((await service.list(financeiro())).items.map((item) => item.id)).toEqual([id]);
    expect((await service.list(dono())).items.map((item) => item.id)).toEqual([id]);
    const ana = ctx(escopo('somente_leitura', A, 'ana'));
    // Quem só recebe não vê os colegas da lista.
    expect((await service.get(ana, id)).schedule.recipients).toEqual(['ana']);
    const colega = ctx(escopo('contador'));
    expect((await service.list(colega)).items).toEqual([]);
    for (const other of [colega, ctx(escopo('dono', B))]) {
      expect(await erro(service.get(other, id))).toMatchObject({ code: 'REPORT_SCHEDULE_NOT_FOUND', statusCode: 404 });
      expect(await erro(service.close(other, id))).toMatchObject({ code: 'REPORT_SCHEDULE_NOT_FOUND', statusCode: 404 });
    }
    expect(await erro(service.pause(ana, id))).toMatchObject({ statusCode: 403 });
  });
});
