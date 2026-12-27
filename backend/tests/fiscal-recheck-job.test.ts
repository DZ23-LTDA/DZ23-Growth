import { describe, expect, it } from 'vitest';

import { FiscalIssuanceService, inMemoryFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { FISCAL_RECHECK_EVERY_MS, FISCAL_RECHECK_JOB, createFiscalRecheckJob } from '../api/src/fiscal/issuance/recheck.job.js';
import { FISCAL_JOBS } from '../api/src/scheduler/fiscal-jobs.js';
import { FiscalWorkerRuntime, parseFiscalWorkerArgs } from '../api/src/scheduler/fiscal-worker.runtime.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import {
  FakeFiscalProvider,
  SINTETICO_EST,
  authorizedOutcome,
  calculations,
  fakeComposer,
  fakeOrigins,
  fakeQuota,
  fakeResolver,
  outcome,
} from './helpers/fiscal-issuance-fakes.js';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';

import type { FiscalActorContext, FiscalAuditEventInput } from '../api/src/fiscal/issuance/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { SchedulerLeaseStore } from '../api/src/scheduling/index.js';

/*
 * F4-D4: worker `reconsulta-fiscal` (REQ-F4-030/031). Reconsulta documentos processando, em situação incerta, em
 * contingência, com cancelamento pendente e reservas paradas em "enviando"; espera 1, 2, 5, 15 e 60 min, depois de hora em
 * hora até 72 h do início da pendência, e então alerta e para. Nunca reenvia: só consulta. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-sintetico', companyId: 'company-sintetico' };
const OTHER = { tenantId: 'tenant-sintetico', companyId: 'company-outra' };
const MINUTE = 60_000;

function setup() {
  let now = new Date('2026-12-10T15:00:00.000Z');
  const backend = inMemoryFiscalIssuanceBackend();
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  const service = new FiscalIssuanceService({
    backend, origins: fakeOrigins(), composer, calculations: calculations(), providers: fakeResolver(provider), quota: fakeQuota(),
    clock: { now: () => new Date(now.getTime()) },
  });
  const audits: FiscalAuditEventInput[] = [];
  const systemAudit = async (_scope: unknown, event: FiscalAuditEventInput) => { audits.push(event); };
  let failOn: string | null = null;
  const actor = (scope = SCOPE): FiscalActorContext => ({
    ...scope, actorId: 'financeiro-1', actorKind: 'pessoa', ownOnly: false,
    audit: async (event) => {
      if (event.action === failOn) throw new Error('trilha SINTETICO fora do ar');
      audits.push(event);
    },
  });
  let seq = 0;
  const issue = (originId: string, scope = SCOPE) => service.issue(actor(scope), {
    origin: { kind: 'manual', id: originId }, type: 'nfe', establishmentId: SINTETICO_EST, previewHash: composer.previewHash(), idempotencyKey: `chave-d4-worker-${++seq}-sintetico`,
  });
  return {
    backend, provider, service, audits, issue, systemAudit,
    failAuditOn: (action: string | null) => { failOn = action; },
    now: () => now,
    advanceTo: (iso: string) => { now = new Date(iso); },
    advance: (ms: number) => { now = new Date(now.getTime() + ms); },
  };
}

describe('F4-D4: reconsulta pelo worker', () => {
  it('worker reconsulta e para depois de 72 h com alerta', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    env.provider.consultScript = () => outcome('processando');
    const { document } = await env.issue('66666666-6666-4666-8666-666666666661');
    expect(document.status).toBe('processando');
    const start = Date.parse(document.recheck.pendingSince!);
    expect(document.recheck.nextCheckAt).toBe('2026-12-10T15:01:00.000Z');

    // Antes da hora: nada.
    env.advance(30_000);
    expect(await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).toEqual({ processed: 0, failed: 0, alerted: 0 });
    expect(env.provider.consulted).toHaveLength(0);

    const delays: number[] = [];
    let previous = start;
    for (let round = 0; round < 200; round += 1) {
      const current = (await env.service.get({ ...SCOPE, actorId: 'x', actorKind: 'sistema', ownOnly: false, audit: async () => undefined }, document.id));
      if (current.recheck.alertAt !== null) break;
      const next = Date.parse(current.recheck.nextCheckAt!);
      delays.push((next - previous) / MINUTE);
      previous = next;
      env.advanceTo(current.recheck.nextCheckAt!);
      const report = await env.service.recheckDue(SCOPE, { audit: env.systemAudit });
      expect(report.processed).toBe(1);
    }
    expect(delays.slice(0, 7)).toEqual([1, 2, 5, 15, 60, 60, 60]);
    const last = await env.service.get({ ...SCOPE, actorId: 'x', actorKind: 'sistema', ownOnly: false, audit: async () => undefined }, document.id);
    expect(last.status).toBe('processando');
    expect(last.recheck.nextCheckAt).toBeNull();
    const elapsed = Date.parse(last.recheck.alertAt!) - start;
    expect(elapsed).toBeGreaterThanOrEqual(72 * 60 * MINUTE);
    expect(elapsed).toBeLessThan(73 * 60 * MINUTE + 30 * MINUTE);
    expect(env.audits.filter((event) => event.action === 'fiscal.issue.recheck_alert')).toHaveLength(1);
    expect(last.timeline.at(-1)).toMatchObject({ kind: 'consulta', result: 'alerta', actorKind: 'sistema' });

    // Depois do alerta o worker não consulta mais (a pessoa ainda pode reconsultar na tela).
    const consults = env.provider.consulted.length;
    env.advance(24 * 60 * MINUTE);
    expect((await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).processed).toBe(0);
    expect(env.provider.consulted).toHaveLength(consults);
    expect(env.provider.issued).toHaveLength(1);
  });

  it('worker resolve situação incerta pela consulta sem reemitir', async () => {
    const env = setup();
    env.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
    const { document } = await env.issue('66666666-6666-4666-8666-666666666662');
    expect(document.status).toBe('situacao_incerta');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type, 3);
    env.advance(MINUTE);
    expect(await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).toEqual({ processed: 1, failed: 0, alerted: 0 });
    const resolved = await env.service.get({ ...SCOPE, actorId: 'x', actorKind: 'sistema', ownOnly: false, audit: async () => undefined }, document.id);
    expect(resolved).toMatchObject({ status: 'autorizada', recheck: { nextCheckAt: null, pendingSince: null } });
    expect(env.provider.issued).toHaveLength(1);
    expect(env.provider.consulted.map((call) => call.reference)).toEqual([document.reference]);
  });

  it('reserva parada em "enviando" (queda entre o envio e o resultado) é reconsultada depois de 5 min', async () => {
    const env = setup();
    env.failAuditOn('fiscal.issue.result');
    await expect(env.issue('66666666-6666-4666-8666-666666666663')).rejects.toThrow();
    const [stuck] = env.backend.memory.documents();
    expect(stuck).toMatchObject({ status: 'enviando', recheck: { nextCheckAt: '2026-12-10T15:05:00.000Z' } });
    env.failAuditOn(null);
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type, 4);
    env.advance(4 * MINUTE);
    expect((await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).processed).toBe(0);
    env.advance(MINUTE);
    expect((await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).processed).toBe(1);
    expect(env.backend.memory.documents()[0]).toMatchObject({ status: 'autorizada' });
    expect(env.provider.issued).toHaveLength(1);
  });

  it('em contingência é reconsultada até a autorização normal', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('em_contingencia');
    const { document } = await env.issue('66666666-6666-4666-8666-666666666664');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type, 5);
    env.advance(MINUTE);
    await env.service.recheckDue(SCOPE, { audit: env.systemAudit });
    expect((await env.service.get({ ...SCOPE, actorId: 'x', actorKind: 'sistema', ownOnly: false, audit: async () => undefined }, document.id)).status).toBe('autorizada');
  });

  it('falha do provedor na reconsulta conta como falha, mantém o estado e agenda a próxima', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    const { document } = await env.issue('66666666-6666-4666-8666-666666666665');
    env.provider.consultScript = () => new ProviderError('FISCAL_PROVIDER_UNREACHABLE');
    env.advance(MINUTE);
    expect(await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).toEqual({ processed: 0, failed: 1, alerted: 0 });
    const after = await env.service.get({ ...SCOPE, actorId: 'x', actorKind: 'sistema', ownOnly: false, audit: async () => undefined }, document.id);
    expect(after).toMatchObject({ status: 'processando', recheck: { checkCount: 1, nextCheckAt: '2026-12-10T15:03:00.000Z' } });
    expect(after.timeline.at(-1)).toMatchObject({ kind: 'consulta', result: 'falha', errorCode: 'FISCAL_PROVIDER_UNREACHABLE' });
  });

  it('não mexe em nota final nem em nota de outra empresa', async () => {
    const env = setup();
    await env.issue('66666666-6666-4666-8666-666666666666');
    env.provider.issueScript = () => outcome('processando');
    await env.issue('66666666-6666-4666-8666-666666666667', OTHER);
    env.advance(10 * MINUTE);
    expect((await env.service.recheckDue(SCOPE, { audit: env.systemAudit })).processed).toBe(0);
    expect(env.provider.consulted).toHaveLength(0);
  });
});

describe('F4-D4: rotina no worker fiscal', () => {
  it('reconsulta-fiscal está na lista de rotinas, a cada minuto, e o runtime aceita', () => {
    expect(FISCAL_RECHECK_JOB).toBe('reconsulta-fiscal');
    expect(FISCAL_RECHECK_EVERY_MS).toBe(MINUTE);
    // F4-D5 (junção pedida pelo coordenador): a rotina `certificados-vencendo` da D6 entrou na mesma lista.
    expect(FISCAL_JOBS.map((job) => job.name)).toEqual(['reconsulta-fiscal', 'certificados-vencendo', 'arquivo-fiscal-pendente', 'captura-recebidas', 'prazos-manifestacao', 'manifestos-abertos', 'envio-fiscal', 'exportacao-fiscal-lote', 'inutilizacao-pendente', 'carta-correcao-pendente', 'emissao-automatica', 'conferencia-liquidacao', 'corpo-envio-vencido', 'eventos-de-nota', 'preparar-emissor', 'emissor-em-espera']); // F7-FILA-EXTERNA: + eventos de nota na fila; F4-H5: + prazo máximo do corpo cifrado da 1ª transmissão; F4-H4: + conferência da liquidação (cursor fiscal-liquidacao); F4-H2: + emissão automática; correções da auditoria: + reconsulta da inutilização e da carta de correção; F4-G1: + arquivo fiscal; F4-F1: + captura das recebidas; F4-F2: + prazos da manifestação; F4-M3: + manifestos abertos; F4-G2: + envio e exportação
    const store: SchedulerLeaseStore = { claim: async () => undefined, renew: async () => false, release: async () => false };
    expect(() => new FiscalWorkerRuntime({
      jobs: FISCAL_JOBS, lease: new SchedulerLeaseCoordinator(store, MINUTE), slots: store, database: new DatabaseService(ConfigService.fromEnv(validEnv())),
      listCompanies: async () => [], logger: { info() {}, warn() {}, error() {} },
    })).not.toThrow();
    expect(parseFiscalWorkerArgs(['--once', '--job=reconsulta-fiscal'])).toMatchObject({ once: true, filter: { job: 'reconsulta-fiscal' } });
  });

  it('a rotina roda o serviço da empresa da rodada; sem serviço (nada configurado) não faz nada', async () => {
    const env = setup();
    env.provider.issueScript = () => outcome('processando');
    env.provider.consultScript = (_reference, type) => authorizedOutcome(type, 6);
    await env.issue('66666666-6666-4666-8666-666666666668');
    env.advance(MINUTE);
    const job = createFiscalRecheckJob(async () => ({ service: env.service, audit: env.systemAudit }));
    const ctx = { now: env.now(), scope: SCOPE } as Pick<FinanceJobContext, 'now' | 'scope'> as FinanceJobContext;
    expect(await job.run(ctx)).toEqual({ processed: 1, failed: 0 });
    const idle = createFiscalRecheckJob(async () => null);
    expect(await idle.run(ctx)).toEqual({ processed: 0, failed: 0 });
  });
});
