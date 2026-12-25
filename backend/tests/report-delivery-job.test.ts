import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { decideAccess } from '../api/src/access-control/access-policy.js';
import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { MessageChannelError } from '../api/src/dunning/channels/channel.port.js';
import { InMemoryMessageChannel } from '../api/src/dunning/channels/simulated.channels.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema, reportScopeOf } from '../api/src/reports/engine/index.js';
import { REPORT_EXPORT_FORMATS } from '../api/src/reports/export/export-files.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { InMemoryReportExportBackend } from '../api/src/reports/export/in-memory-export.repository.js';
import {
  RESERVATION_STALE_MS, SCHEDULED_DELIVERIES_EVERY_MS, SCHEDULED_DELIVERIES_JOB, ScheduledDeliveryRunner, createScheduledDeliveriesJob,
} from '../api/src/reports/schedules/delivery.job.js';
import { InMemoryReportScheduleBackend } from '../api/src/reports/schedules/in-memory-schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { isFinanceJobDegraded } from '../api/src/scheduler/finance-job-degraded.js';
import { validEnv } from './helpers/env.js';

import type { z } from 'zod';
import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { MessageChannel, OutgoingMessage } from '../api/src/dunning/channels/channel.port.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { LibraryReport } from '../api/src/reports/types.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';

/*
 * F6-E1 (REQ-F6-020, REQ-F6-021, REQ-F6-022; R-F6-21): a rotina `envio-agendado-relatorios` com repositórios em memória e o
 * canal simulado em memória (nenhuma rede). Reserva confirmada ANTES do provedor; reserva sem resultado → incerta, sem reenvio.
 */
const A = { tenantId: 'tenant-sintetico', companyId: 'empresa-a' };
const TZ = 'America/Sao_Paulo';
const SEGUNDA = new Date('2026-12-21T11:00:00.000Z');
const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_compras', label: 'Compras SINTETICO', unit: 'centavos', basis: 'emissao', origin: { tables: ['t'], columns: ['c'] }, formula: 'Σ',
  refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma.'], revealedBy: [{ resource: 'purchases', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
/** Quem executou cada relatório (o arquivo de cada destinatário é gerado com o acesso DELE). */
let executadoPor: string[] = [];
const COMPRAS: LibraryReport<z.infer<typeof filtros>, { id: string; fornecedor: string; valor: number }> = {
  key: 'sintetico_compras', title: 'Compras SINTETICO', module: 'purchases',
  access: (actorId, access) => decideAccess(actorId, access, { resource: 'purchases', action: 'view' }),
  filters: filtros,
  async run(ctx, f) {
    executadoPor.push(ctx.actorId);
    return buildReportResult(ctx, {
      reportKey: 'sintetico_compras', title: 'Compras SINTETICO', period: f.period,
      columns: [{ key: 'fornecedor', label: 'Fornecedor', kind: 'texto' }, { key: 'valor', label: 'Valor', kind: 'centavos', metricKey: 'sintetico_compras' }],
      rows: [{ id: 'l1', fornecedor: `Visto por ${ctx.actorId}`, valor: 50_000 }], page: { page: f.page, pageSize: f.pageSize, total: 1 }, totals: { valor: 50_000 },
      reconciliation: [], metrics: ['sintetico_compras'], limitations: [],
    }, lookup);
  },
};

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const semCompras = (): EffectiveAccess => { const base = preset('somente_leitura'); return { ...base, grants: base.grants.filter((grant) => grant.resource !== 'purchases') }; };

const executor: ReportReadExecutor = { async run(_input, work) { return work({ tx: {} as DatabaseTransaction, dataAsOf: new Date('2026-12-21T10:59:00.000Z') }); } };
const database = new DatabaseService(ConfigService.fromEnv(validEnv()));
afterAll(async () => { await database.shutdown(); });
beforeEach(() => { executadoPor = []; });

async function montar(options: { frequency?: Record<string, unknown>; format?: string; channel?: MessageChannel | null; moduleEnabled?: (moduleId: string) => boolean } = {}) {
  const clock = { now: new Date('2026-12-20T12:00:00.000Z') };
  const backend = new InMemoryReportScheduleBackend();
  const exportsBackend = new InMemoryReportExportBackend();
  const objects = new Map<string, Uint8Array>();
  const storage = {
    fora: false,
    async putObject(input: { key: string; body: Uint8Array }) { if (storage.fora) throw new Error('fora'); objects.set(input.key, input.body); },
    async deleteObject(key: string) { objects.delete(key); },
    async createSignedDownloadUrl(input: { key: string }) { return `https://x.test/${input.key}`; },
  };
  const channel = new InMemoryMessageChannel('email');
  const events: AuditEvent[] = [];
  const sink: AuditSink = { async record(_request, event) { events.push(structuredClone(event)); } };
  const audit = { sink, request: { id: 'worker:SINTETICO' } };
  const access = new Map<string, EffectiveAccess | null>([['financeiro-1', preset('financeiro')], ['ana', preset('dono')], ['bia', preset('administrador')]]);
  for (const id of ['ana', 'bia', 'financeiro-1']) backend.setMember(A, id, { name: id, email: `${id}@empresa.test`, userActive: true });

  const service = new ReportScheduleService<unknown>({ backend, reports: [COMPRAS], clock: () => clock.now });
  const scope = (actorId: string) => reportScopeOf({ ...A, actorId, access: access.get(actorId) ?? preset('dono'), memberBusinessUnitIds: [], timeZone: TZ, now: clock.now });
  const dono = { ...reportScopeOf({ ...A, actorId: 'dono-1', access: preset('dono'), memberBusinessUnitIds: [], timeZone: TZ, now: clock.now }) };
  access.set('financeiro-1', { ...preset('administrador') });
  const { schedule } = await service.create({ scope: scope('financeiro-1'), audit }, {
    name: 'Compras da semana', source: { kind: 'biblioteca', reportKey: 'sintetico_compras' }, format: options.format ?? 'csv', filters: { preset: 'mes_atual' },
    ...(options.frequency ?? { frequency: 'semanal', weekday: 1 }), localTime: '08:00', recipients: ['ana', 'bia'],
  });
  const { previewHash } = await service.authorizationPreview({ scope: dono, audit }, schedule.id);
  await service.authorize({ scope: dono, audit }, schedule.id, { previewHash });
  events.length = 0;

  const email = { channel: options.channel === undefined ? channel as MessageChannel : options.channel };
  const runner = new ScheduledDeliveryRunner<unknown>({
    backend, reports: [COMPRAS], publicBaseUrl: 'http://localhost:5173', clock: () => clock.now,
    exports: new ReportExportService<unknown>({ backend: exportsBackend, storage, executor, reports: [COMPRAS], metricLookup: lookup, clock: () => clock.now }),
    requesterAccess: async (_scope, userId) => { const found = access.get(userId); return found ? { access: found, businessUnitIds: [] } : null; },
    email: { resolve: async () => email.channel },
    ...(options.moduleEnabled ? { moduleEnabled: async (_scope: { tenantId: string; companyId: string }, moduleId: string) => options.moduleEnabled!(moduleId) } : {}),
  });
  const rodar = () => runner.run({ scope: { ...A, timeZone: TZ }, now: clock.now, audit });
  const entregas = () => backend.deliveries.map((item) => [item.recipientUserId, item.occurrenceKey, item.status, item.reason]);
  clock.now = SEGUNDA;
  return { clock, backend, exportsBackend, objects, storage, channel, email, events, access, service, dono, audit, runner, rodar, entregas, id: schedule.id };
}
type Montagem = Awaited<ReturnType<typeof montar>>;
const situacao = (m: Montagem) => m.backend.schedules.find((item) => item.id === m.id)!;

describe('F6-E1: entrega idempotente', () => {
  it('1ª rodada → 2 e-mails e 2 entregas enviadas; 2ª e 3ª no mesmo relógio → nenhum e-mail novo', async () => {
    const m = await montar();
    expect(await m.rodar()).toMatchObject({ sent: 2, skipped: 0, failed: 0, uncertain: 0 });
    await m.rodar();
    await m.rodar();
    expect(m.channel.attempts).toBe(2);
    expect(m.channel.sent.map((item) => item.to).sort()).toEqual(['ana@empresa.test', 'bia@empresa.test']);
    expect(m.entregas()).toEqual([['ana', '2026-12-21T08:00', 'enviada', null], ['bia', '2026-12-21T08:00', 'enviada', null]]);
    for (const delivery of m.backend.deliveries) {
      const message = m.channel.sent.find((item) => item.providerMessageId === delivery.providerMessageId)!;
      expect(message.idempotencyKey).toBe(`report-delivery:${delivery.id}`);
      expect(delivery).toMatchObject({ provider: 'simulador', bodySha256: expect.stringMatching(/^[0-9a-f]{64}$/u) });
      // O resultado tem o mesmo id da reserva.
      expect(m.backend.reservations.map((item) => item.id)).toContain(delivery.id);
    }
    expect(situacao(m).nextOccurrenceAt).toBe('2026-12-28T11:00:00.000Z');
    expect(m.events.filter((event) => event.action === 'reports.delivery.sent')).toHaveLength(2);
    expect(m.events.every((event) => event.actorKind === 'system')).toBe(true);
  });

  it('duas rodadas ao mesmo tempo → um e-mail por destinatário', async () => {
    const m = await montar();
    await Promise.all([m.rodar(), m.rodar()]);
    await m.rodar();
    expect(m.channel.sent.map((item) => item.to).sort()).toEqual(['ana@empresa.test', 'bia@empresa.test']);
    expect(m.backend.deliveries).toHaveLength(2);
  });

  it('a mesma ocorrência e pessoa não é reservada de novo, nem noutra versão do agendamento', async () => {
    const m = await montar();
    const reservar = (scheduleVersion: number) => m.backend.transaction(A, (tx) => m.backend.repository.reserve(tx, A, {
      id: crypto.randomUUID(), scheduleId: m.id, scheduleVersion, occurrenceKey: '2026-12-21T08:00', recipientUserId: 'ana', exportId: null, createdAt: SEGUNDA.toISOString(), createdBy: 'teste',
    }));
    expect([await reservar(1), await reservar(1), await reservar(2)]).toEqual([true, false, false]);
  });

  it('o corpo não leva valor nem linha do relatório, só nome, período e link', async () => {
    const m = await montar();
    await m.rodar();
    for (const message of m.channel.sent) {
      const text = `${message.subject}\n${message.body}`;
      expect(text).not.toMatch(/R\$\s?\d/u);
      for (const forbidden of ['50000', '500,00', '500.00', 'Visto por']) expect(text).not.toContain(forbidden);
      expect(message.subject).toBe('Relatório Compras da semana — 01/12/2026 a 21/12/2026');
      expect(message.body).toContain('http://localhost:5173/dashboard/relatorios?aba=exportacoes&id=');
      expect(Object.keys(message)).not.toContain('attachments');
    }
  });

  it('cada destinatário recebe a exportação gerada com o acesso DELE', async () => {
    const m = await montar();
    await m.rodar();
    expect([...new Set(executadoPor)].sort()).toEqual(['ana', 'bia']);
    for (const id of ['ana', 'bia']) {
      const row = m.exportsBackend.rows.find((item) => item.requestedBy === id)!;
      expect(Buffer.from(m.objects.get(row.storageKey!)!).toString('utf8')).toContain(`Visto por ${id}`);
      expect(m.backend.deliveries.find((item) => item.recipientUserId === id)!.exportId).toBe(row.id);
      expect(m.channel.sent.find((item) => item.to === `${id}@empresa.test`)!.body).toContain(row.id);
    }
  });

  it('a reserva já está gravada quando o provedor é chamado; o resultado ainda não', async () => {
    const visto: Array<[number, number]> = [];
    const alvo: { m?: Montagem } = {};
    const inner = new InMemoryMessageChannel('email');
    const espia: MessageChannel = {
      channel: 'email', provider: 'simulador', healthCheck: () => inner.healthCheck(),
      async send(scope, message: OutgoingMessage) {
        const id = message.idempotencyKey.replace('report-delivery:', '');
        visto.push([alvo.m!.backend.reservations.filter((item) => item.id === id).length, alvo.m!.backend.deliveries.filter((item) => item.id === id).length]);
        return inner.send(scope, message);
      },
    };
    const m = await montar({ channel: espia });
    alvo.m = m;
    await m.rodar();
    expect(visto).toEqual([[1, 0], [1, 0]]);
  });
});

describe('F6-E1: reserva sem resultado (R-F6-21)', () => {
  it('processo caiu depois de reservar → incerta depois do prazo e NUNCA reenviada', async () => {
    const m = await montar();
    m.backend.failNextDeliveryInsert(new Error('processo caiu SINTETICO'));
    await m.rodar();
    // Ana: reserva sem resultado (o e-mail pode ter saído); Bia: enviada.
    expect(m.entregas()).toEqual([['bia', '2026-12-21T08:00', 'enviada', null]]);
    expect(m.backend.reservations).toHaveLength(2);
    expect(m.channel.attempts).toBe(2);
    m.clock.now = new Date(SEGUNDA.getTime() + RESERVATION_STALE_MS - 1);
    await m.rodar();
    expect(m.backend.deliveries).toHaveLength(1);
    m.clock.now = new Date(SEGUNDA.getTime() + RESERVATION_STALE_MS + 1);
    expect(await m.rodar()).toMatchObject({ uncertain: 1, sent: 0 });
    await m.rodar();
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'incerta', 'reserva_sem_resultado']);
    expect(m.channel.attempts).toBe(2);
    expect(m.events.at(-1)).toMatchObject({ action: 'reports.delivery.uncertain' });
  });

  it('a reserva órfã vira incerta mesmo com o agendamento pausado, e a ocorrência seguinte sai normalmente', async () => {
    const m = await montar();
    m.backend.failNextDeliveryInsert(new Error('processo caiu SINTETICO'));
    await m.rodar();
    await m.service.pause({ scope: m.dono, audit: m.audit }, m.id);
    m.clock.now = new Date(SEGUNDA.getTime() + RESERVATION_STALE_MS + 1);
    expect(await m.rodar()).toMatchObject({ uncertain: 1 });
    await m.service.resume({ scope: m.dono, audit: m.audit }, m.id);
    m.clock.now = new Date('2026-12-28T11:00:00.000Z');
    expect(await m.rodar()).toMatchObject({ sent: 2 });
  });
});

describe('F6-E1: resultado do provedor', () => {
  it('erro incerto → incerta e a próxima rodada não reenvia', async () => {
    const m = await montar();
    m.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_UNAVAILABLE', 'uncertain'));
    expect(await m.rodar()).toMatchObject({ sent: 1, uncertain: 1 });
    await m.rodar();
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'incerta', 'EMAIL_PROVIDER_UNAVAILABLE']);
    expect(m.channel.attempts).toBe(2);
  });

  it('erro definitivo → falhou com o código, sem reenvio', async () => {
    const m = await montar();
    m.channel.failNext(new MessageChannelError('EMAIL_PROVIDER_REJECTED', 'rejected'));
    expect(await m.rodar()).toMatchObject({ sent: 1, failed: 1 });
    await m.rodar();
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'falhou', 'EMAIL_PROVIDER_REJECTED']);
    expect(m.channel.attempts).toBe(2);
  });

  it('agendamento em PDF: sai quando a exportação já gera PDF (junção da E2); até lá, falhou com o código e nenhum e-mail', async () => {
    const m = await montar({ format: 'pdf' });
    await m.rodar();
    const ligado = (REPORT_EXPORT_FORMATS as readonly string[]).includes('pdf');
    expect(m.entregas().map((item) => [item[2], item[3]])).toEqual(Array(2).fill(ligado ? ['enviada', null] : ['falhou', 'REPORT_EXPORT_FORMAT_INVALID']));
    expect(m.channel.attempts).toBe(ligado ? 2 : 0);
  });

  it('sem provedor → pulada: sem_provedor, sem gerar arquivo nem reservar', async () => {
    const m = await montar({ channel: null });
    expect(await m.rodar()).toMatchObject({ sent: 0, skipped: 2 });
    expect(m.entregas().map((item) => item[3])).toEqual(['sem_provedor', 'sem_provedor']);
    expect(m.objects.size).toBe(0);
    expect(m.backend.reservations).toEqual([]);
  });
});

describe('F6-E1: acesso reconferido na hora', () => {
  it('destinatário sem compras: ver → pulada: sem_acesso e nenhum e-mail para ele', async () => {
    const m = await montar();
    m.access.set('bia', semCompras());
    expect(await m.rodar()).toMatchObject({ sent: 1, skipped: 1 });
    expect(m.entregas()).toContainEqual(['bia', '2026-12-21T08:00', 'pulada', 'sem_acesso']);
    expect(m.channel.sent.map((item) => item.to)).toEqual(['ana@empresa.test']);
    expect(executadoPor).not.toContain('bia');
  });

  it('destinatário fora da empresa ou desativado → sem_acesso; sem e-mail válido → sem_contato', async () => {
    const m = await montar();
    m.access.set('ana', null);
    m.backend.setMember(A, 'bia', { name: 'bia', email: null, userActive: true });
    await m.rodar();
    expect(m.entregas()).toEqual([['ana', '2026-12-21T08:00', 'pulada', 'sem_acesso'], ['bia', '2026-12-21T08:00', 'pulada', 'sem_contato']]);
    const n = await montar();
    n.backend.setMember(A, 'bia', { name: 'bia', email: 'bia@empresa.test', userActive: false });
    await n.rodar();
    expect(n.entregas()).toContainEqual(['bia', '2026-12-21T08:00', 'pulada', 'sem_acesso']);
  });

  it('sem acesso vale antes de tudo: sem provedor, quem não vê o relatório continua sem_acesso', async () => {
    const m = await montar({ channel: null });
    m.access.set('bia', semCompras());
    await m.rodar();
    expect(m.entregas().map((item) => [item[0], item[3]])).toEqual([['ana', 'sem_provedor'], ['bia', 'sem_acesso']]);
  });

  it('perdeu o acesso enquanto o arquivo era gerado → sem_acesso, nada reservado, nenhum e-mail', async () => {
    const m = await montar();
    m.access.set('bia', null);
    const put = m.storage.putObject;
    m.storage.putObject = async (input) => { await put(input); m.access.set('ana', semCompras()); };
    await m.rodar();
    expect(m.objects.size).toBe(1);
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'pulada', 'sem_acesso']);
    expect([m.backend.reservations.length, m.channel.attempts]).toEqual([0, 0]);
  });

  it('dono que perdeu relatórios: criar → suspenso, nenhum e-mail, trilha', async () => {
    const m = await montar();
    m.access.set('financeiro-1', preset('somente_leitura'));
    expect(await m.rodar()).toMatchObject({ suspended: 1, sent: 0 });
    expect(situacao(m)).toMatchObject({ status: 'suspenso', suspendedReason: 'dono_sem_permissao' });
    expect(m.channel.attempts).toBe(0);
    expect(m.events.map((event) => event.action)).toEqual(['reports.schedule.suspended']);
    await m.rodar();
    expect(m.events).toHaveLength(1);
  });

  it('dono fora da empresa ou sem acesso à fonte → suspenso', async () => {
    const m = await montar();
    m.access.set('financeiro-1', null);
    await m.rodar();
    expect(situacao(m).suspendedReason).toBe('dono_fora_da_empresa');
    const n = await montar();
    const semFonte = preset('administrador');
    n.access.set('financeiro-1', { ...semFonte, grants: semFonte.grants.filter((grant) => grant.resource !== 'purchases') });
    await n.rodar();
    expect(situacao(n).suspendedReason).toBe('fonte_indisponivel');
  });
});

describe('FIX-F6-W5: módulo desligado, contato e recorte conferidos na hora de mandar', () => {
  it('módulo do relatório desligado na empresa → suspenso com o motivo; nenhum arquivo, nenhum e-mail', async () => {
    const pedidos: string[] = [];
    const m = await montar({ moduleEnabled: (moduleId) => { pedidos.push(moduleId); return false; } });
    expect(await m.rodar()).toMatchObject({ suspended: 1, sent: 0 });
    expect(pedidos).toEqual(['purchases']);
    expect(situacao(m)).toMatchObject({ status: 'suspenso', suspendedReason: 'modulo_desligado' });
    expect([m.objects.size, m.channel.attempts]).toEqual([0, 0]);
    const { schedule } = await m.service.get({ scope: m.dono, audit: m.audit }, m.id);
    expect(schedule.suspendedMessage).toMatch(/Ligue o módulo/u);
  });

  it('falha do banco ao ler o módulo → adia; não suspende', async () => {
    const m = await montar({ moduleEnabled: () => { throw Object.assign(new Error('banco fora SINTETICO'), { code: 'BANCO_FORA' }); } });
    expect(await m.rodar()).toMatchObject({ suspended: 0, sent: 0, deferred: 1, codes: ['BANCO_FORA'] });
    expect(situacao(m).status).toBe('ativo');
  });

  it('conta desativada enquanto o arquivo era gerado → sem_acesso, nada reservado, nenhum e-mail', async () => {
    const m = await montar();
    m.access.set('bia', null);
    const put = m.storage.putObject;
    m.storage.putObject = async (input) => { await put(input); m.backend.setMember(A, 'ana', { name: 'ana', email: 'ana@empresa.test', userActive: false }); };
    await m.rodar();
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'pulada', 'sem_acesso']);
    expect([m.backend.reservations.length, m.channel.attempts]).toEqual([0, 0]);
  });

  it('e-mail trocado ou apagado enquanto o arquivo era gerado → vale o contato de agora, nunca o antigo', async () => {
    const m = await montar();
    m.access.set('bia', null);
    const put = m.storage.putObject;
    m.storage.putObject = async (input) => { await put(input); m.backend.setMember(A, 'ana', { name: 'ana', email: 'novo@empresa.test', userActive: true }); };
    await m.rodar();
    expect(m.channel.sent.map((item) => item.to)).toEqual(['novo@empresa.test']);

    const n = await montar();
    n.access.set('bia', null);
    const putN = n.storage.putObject;
    n.storage.putObject = async (input) => { await putN(input); n.backend.setMember(A, 'ana', { name: 'Anonimizada', email: null, userActive: true }); };
    await n.rodar();
    expect(n.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'pulada', 'sem_contato']);
    expect([n.backend.reservations.length, n.channel.attempts]).toEqual([0, 0]);
  });

  it('perdeu um centro de custo depois de o arquivo ficar pronto → não recebe link de arquivo que não pode baixar', async () => {
    const m = await montar();
    m.access.set('bia', null);
    const comCentros = (ids: string[]): EffectiveAccess => ({ ...preset('administrador'), scopes: { bankAccountIds: 'all', costCenterIds: ids } });
    m.access.set('ana', comCentros(['centro-1', 'centro-2']));
    const put = m.storage.putObject;
    m.storage.putObject = async (input) => { await put(input); m.access.set('ana', comCentros(['centro-1'])); };
    await m.rodar();
    expect(m.objects.size).toBe(1);
    expect(m.entregas()).toContainEqual(['ana', '2026-12-21T08:00', 'pulada', 'sem_acesso']);
    expect([m.backend.reservations.length, m.channel.attempts]).toEqual([0, 0]);
  });
});
describe('F6-E1: autorização e versão na hora do envio', () => {
  it('editado e não autorizado → nenhuma entrega', async () => {
    const m = await montar();
    await m.service.edit({ scope: m.dono, audit: m.audit }, m.id, { expectedVersion: 1, recipients: ['ana'] });
    expect(await m.rodar()).toMatchObject({ sent: 0, skipped: 0 });
    expect(m.backend.deliveries).toEqual([]);
  });

  it('editado no meio da rodada → para antes do próximo e-mail', async () => {
    const alvo: { m?: Montagem } = {};
    const inner = new InMemoryMessageChannel('email');
    const editor: MessageChannel = {
      channel: 'email', provider: 'simulador', healthCheck: () => inner.healthCheck(),
      async send(scope, message) {
        const sent = await inner.send(scope, message);
        await alvo.m!.service.edit({ scope: alvo.m!.dono, audit: alvo.m!.audit }, alvo.m!.id, { expectedVersion: 1, name: 'Mudou SINTETICO' });
        return sent;
      },
    };
    const m = await montar({ channel: editor });
    alvo.m = m;
    await m.rodar();
    expect(inner.sent).toHaveLength(1);
    expect(situacao(m).status).toBe('aguardando_autorizacao');
  });

  it('configuração gravada diferente da autorizada → suspenso: autorizacao_invalida, sem e-mail', async () => {
    for (const change of [{ filters: { preset: 'ano_atual' } }, { recipients: ['ana', 'intruso'] }, { format: 'xlsx' }, { localTime: '09:00' }]) {
      const n = await montar();
      n.backend.tamper(n.id, change);
      await n.rodar();
      expect(situacao(n), JSON.stringify(change)).toMatchObject({ status: 'suspenso', suspendedReason: 'autorizacao_invalida' });
      expect(n.channel.attempts).toBe(0);
    }
  });
});

describe('F6-E1: ocorrência perdida e nova tentativa', () => {
  it('worker parado → envia só a mais recente; as anteriores ficam pulada: ocorrencia_perdida', async () => {
    const m = await montar();
    await m.rodar();
    m.clock.now = new Date('2027-01-11T12:00:00.000Z');
    expect(await m.rodar()).toMatchObject({ sent: 2, skipped: 4 });
    const perdidas = m.entregas().filter((item) => item[3] === 'ocorrencia_perdida').map((item) => item[1]);
    expect([...new Set(perdidas)]).toEqual(['2026-12-28T08:00', '2027-01-04T08:00']);
    expect(m.entregas().filter((item) => item[2] === 'enviada').map((item) => item[1])).toEqual(['2026-12-21T08:00', '2026-12-21T08:00', '2027-01-11T08:00', '2027-01-11T08:00']);
    expect(m.channel.attempts).toBe(4);
  });

  it('armazenamento fora do ar → nada reservado; a rodada seguinte entrega a mesma ocorrência, com o mesmo período', async () => {
    const m = await montar();
    m.storage.fora = true;
    expect(await m.rodar()).toMatchObject({ sent: 0, deferred: 2 });
    expect(m.backend.reservations).toEqual([]);
    expect(situacao(m).nextOccurrenceAt).toBe('2026-12-21T11:00:00.000Z');
    m.storage.fora = false;
    // No dia seguinte o período continua o da ocorrência (até 21/12).
    m.clock.now = new Date('2026-12-22T11:00:00.000Z');
    expect(await m.rodar()).toMatchObject({ sent: 2 });
    expect(m.channel.sent[0]!.subject).toContain('01/12/2026 a 21/12/2026');
  });
});

describe('F6-E1: a rotina do worker', () => {
  const ctx = (now: Date): FinanceJobContext => ({
    now, scope: A, timeZone: TZ, today: '2026-12-21', database, checkpoint: async () => undefined, logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });

  it('nome, frequência de 5 minutos e contagens; falha passageira degrada a saúde', async () => {
    const m = await montar();
    const job = createScheduledDeliveriesJob(() => ({ runner: m.runner, audit: m.audit }));
    expect([job.name, job.everyMs]).toEqual([SCHEDULED_DELIVERIES_JOB, SCHEDULED_DELIVERIES_EVERY_MS]);
    expect([SCHEDULED_DELIVERIES_JOB, SCHEDULED_DELIVERIES_EVERY_MS]).toEqual(['envio-agendado-relatorios', 300_000]);
    m.storage.fora = true;
    const error = await job.run(ctx(SEGUNDA)).catch((caught: unknown) => caught);
    expect(isFinanceJobDegraded(error)).toBe(true);
    m.storage.fora = false;
    m.clock.now = new Date('2026-12-21T11:16:00.000Z');
    expect(await job.run(ctx(m.clock.now))).toEqual({ processed: 2, failed: 0 });
  });

  it('ambiente perigoso → a rotina falha com o código, sem enviar', async () => {
    const job = createScheduledDeliveriesJob(() => { throw Object.assign(new Error('x'), { code: 'REPORTS_SIMULATOR_IN_PRODUCTION' }); });
    await expect(job.run(ctx(SEGUNDA))).rejects.toMatchObject({ code: 'REPORTS_SIMULATOR_IN_PRODUCTION' });
  });

  it('lease perdido para a rodada antes do e-mail', async () => {
    const m = await montar();
    const perdido = async () => { throw new Error('SCHEDULER_LEASE_LOST:x'); };
    await expect(m.runner.run({ scope: { ...A, timeZone: TZ }, now: SEGUNDA, audit: m.audit, checkpoint: perdido })).rejects.toThrow(/SCHEDULER_LEASE_LOST/u);
    expect(m.channel.attempts).toBe(0);
  });
});
