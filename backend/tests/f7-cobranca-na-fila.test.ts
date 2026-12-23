import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { MESSAGES_SIMULATOR_CREDENTIALS, readDunningChannelsEnv } from '../api/src/dunning/channels/channel.port.js';
import { createDunningChannelResolver } from '../api/src/dunning/dunning.job.js';
import { consentAlert, consentDeadline, DUNNING_CONSENT_TRANSITION_DAYS } from '../api/src/dunning/whatsapp-consent.js';
import { InboxError } from '../api/src/inbox/inbox.types.js';
import { pausedWebhookAlerts } from '../api/src/integration-events/webhook-alerts.js';
import { OutboxTicker } from '../api/src/omnichannel/outbox-ticker.js';
import { outboundReason } from '../api/src/omnichannel/provider-reasons.js';
import { buildDunningService, DUNNING_SCOPE, MON_08, PARCELA_1, PARTY_MARIA, TUE_08 } from './helpers/dunning-fixtures.js';

import type { DunningWhatsappQueue, QueuedDunningMessage } from '../api/src/dunning/whatsapp-queue.js';
import type { WebhookEndpointState } from '../api/src/integration-events/delivery.repository.js';

/** F7-B7: cobrança por WhatsApp na fila única (R-F7-47), prazo de 30 dias (48), fila que anda sozinha (49), sino (48 e 52). Dados SINTETICOS. */
const META = { accessToken: 'token-meta-com-mais-de-16', phoneNumberId: '123456', wabaId: '654321', verifyToken: 'verify-token-16-chars', appSecret: 'app-secret-16-chars-x' };

describe('R-F7-47: a régua não manda WhatsApp, só põe na fila', () => {
  const resolver = (env: Record<string, string>, connected = true) => createDunningChannelResolver({ env: readDunningChannelsEnv({ NODE_ENV: 'test', ...env }),
    connections: { resolveRuntimeCredentialSet: async () => (connected ? { credentials: META } : undefined) } as never });

  it('com a conexão da empresa, o WhatsApp vai para a fila; sem conexão, desligado ou no simulador, é pulado', async () => {
    expect(await resolver({}).resolve(DUNNING_SCOPE, 'whatsapp')).toEqual({ queue: true, provider: 'meta_whatsapp' });
    expect(await resolver({}, false).resolve(DUNNING_SCOPE, 'whatsapp')).toEqual({ skip: 'canal_sem_provedor' });
    expect(await resolver({ WHATSAPP_DUNNING_PROVIDER: 'none' }).resolve(DUNNING_SCOPE, 'whatsapp')).toEqual({ skip: 'canal_sem_provedor' });
    // O simulador nunca pode virar envio pela conexão de verdade da empresa.
    expect(await resolver({ WHATSAPP_DUNNING_PROVIDER: 'simulador' }).resolve(DUNNING_SCOPE, 'whatsapp')).toEqual({ skip: 'canal_sem_provedor' });
    expect(MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken).toContain('simulador');
  });

  function setup(refuse?: () => Error) {
    const queued: QueuedDunningMessage[] = [];
    const queue: DunningWhatsappQueue<unknown> = {
      enqueue: vi.fn(async (_tx, _scope, message) => { const error = refuse?.(); if (error) throw error; queued.push(message); }),
      settle: vi.fn(async () => ({ sent: 0, failed: 0, uncertain: 0, returned: 0 })),
    };
    const built = buildDunningService({ whatsappTemplate: 'cobranca_atraso', whatsappQueue: queue });
    built.resolver.resolve = async (_scope, channel) => (channel === 'whatsapp' ? { queue: true, provider: 'meta_whatsapp' } : { skip: 'canal_sem_provedor' });
    built.repository.seedInstallment(DUNNING_SCOPE, { id: PARCELA_1, partyId: PARTY_MARIA, dueDate: '2026-11-27', amountCents: 12_345 });
    const message = () => built.repository.messages(DUNNING_SCOPE).find((row) => row.channel === 'whatsapp')!;
    const cycle = async (now = MON_08) => { await built.service.plan(undefined, DUNNING_SCOPE, now); return built.service.send(DUNNING_SCOPE, now); };
    return { ...built, queue, queued, message, cycle };
  }

  it('enfileira uma vez, com o modelo e o despacho ligado à mensagem; o ciclo seguinte e o dia seguinte não repetem', async () => {
    const w = setup();
    expect(await w.cycle()).toMatchObject({ sent: 0, failed: 0, queued: 1 });
    expect(w.queued).toHaveLength(1);
    expect(w.queued[0]).toMatchObject({ partyId: PARTY_MARIA, phone: '5511987654321', template: { name: 'cobranca_atraso', language: 'pt_BR', params: ['Maria', 'Padaria Boa Massa', expect.stringContaining('123,45'), '27/11/2026', '-'] } });
    expect(w.message()).toMatchObject({ status: 'agendada', dispatchId: w.queued[0]!.dispatchId, provider: 'meta_whatsapp', attempts: 0 });
    expect(w.channels.whatsapp.attempts).toBe(0);
    // Parado na fila não é "incerto": quem sabe do resultado é a fila.
    await w.cycle(new Date(MON_08.getTime() + 60 * 60_000));
    await w.cycle(TUE_08);
    expect(w.queued).toHaveLength(1);
    expect(w.message()).toMatchObject({ status: 'agendada', errorCode: null });
    expect(w.queue.settle).toHaveBeenCalled();
  });

  it.each([
    ['MESSAGING_OPTED_OUT', 'cliente_optou_por_nao_receber'], ['MESSAGING_CONSENT_REQUIRED', 'whatsapp_sem_consentimento'], ['MESSAGING_TEMPLATE_NOT_APPROVED', 'whatsapp_sem_modelo_aprovado'],
  ])('a fila recusou com %s: pulada por %s, sem gastar o dia', async (code, reason) => {
    const w = setup(() => new InboxError(code, 'recusa', 409));
    expect(await w.cycle()).toMatchObject({ skipped: expect.any(Number), failed: 0 });
    expect(w.message()).toMatchObject({ status: 'pulada', skipReason: reason, dispatchId: null });
    expect(w.repository.dispatchList(DUNNING_SCOPE)).toEqual([]);
  });

  it('outra recusa da fila vira falha com o código e tenta no dia seguinte, no máximo 3 vezes; erro interno não muda a mensagem', async () => {
    const w = setup(() => new InboxError('INBOX_QUEUE_REQUIRED', 'sem fila', 409));
    expect(await w.cycle()).toMatchObject({ failed: 1 });
    expect(w.message()).toMatchObject({ status: 'falhou', errorCode: 'INBOX_QUEUE_REQUIRED', attempts: 1, scheduledFor: TUE_08.toISOString() });
    const broken = setup(() => new Error('banco fora'));
    expect(await broken.cycle()).toMatchObject({ failed: 1 });
    expect(broken.message()).toMatchObject({ status: 'agendada', attempts: 0, dispatchId: null });
  });

  it('na virada: o WhatsApp antigo que ficou no meio do envio vira incerto e não sai de novo, nem no dia seguinte', async () => {
    const w = setup();
    await w.service.plan(undefined, DUNNING_SCOPE, MON_08);
    await w.repository.reserveDispatch(undefined, DUNNING_SCOPE, { id: 'dddddddd-0000-4000-8000-0000000000aa', partyId: PARTY_MARIA, channel: 'whatsapp', localDate: '2026-12-07', provider: 'meta_whatsapp', attemptedAt: MON_08.toISOString(), createdBy: 'versao-anterior' });
    await w.repository.updateMessages(undefined, DUNNING_SCOPE, [w.message().id], ['agendada'], { dispatchId: 'dddddddd-0000-4000-8000-0000000000aa', updatedBy: 'versao-anterior' });
    await w.service.send(DUNNING_SCOPE, new Date(MON_08.getTime() + 30 * 60_000));
    await w.service.send(DUNNING_SCOPE, TUE_08);
    expect(w.queued).toEqual([]);
    expect(w.message()).toMatchObject({ status: 'falhou', errorCode: 'RESULTADO_INCERTO' });
  });

  it('cada motivo novo tem texto para a conversa', () => {
    for (const code of ['DUNNING_INSTALLMENT_CLOSED', 'DUNNING_PAUSED', 'DUNNING_CHARGE_CHANGED', 'DUNNING_OUTSIDE_WINDOW', 'DUNNING_QUEUE_EXPIRED', 'DUNNING_NOT_DUE', 'DUNNING_RECIPIENT_CHANGED', 'DUNNING_CHANNEL_NOT_ALLOWED']) expect(outboundReason(code)).toMatchObject({ code });
  });
});

describe('R-F7-48: 30 dias para quem já cobrava, no dia da empresa', () => {
  const started = new Date('2026-12-22T12:00:00.000Z');
  const at = (iso: string, zone = 'America/Sao_Paulo') => consentDeadline(started, new Date(iso), zone);

  it('o prazo é um valor só; conta pelo dia da empresa e vence à meia-noite dela', () => {
    expect(DUNNING_CONSENT_TRANSITION_DAYS).toBe(30);
    expect(at('2026-12-22T23:00:00.000Z')).toEqual({ date: '2027-01-21', daysLeft: 30 });
    expect(at('2027-01-21T02:59:00.000Z')).toEqual({ date: '2027-01-21', daysLeft: 1 });
    expect(at('2027-01-21T03:00:00.000Z')).toEqual({ date: '2027-01-21', daysLeft: 0 });
    // Manaus vira uma hora depois de São Paulo.
    expect(at('2027-01-21T03:30:00.000Z', 'America/Manaus').daysLeft).toBe(1);
  });

  it('um aviso por marco: 15, 7 e 1 dia, cada um com a sua identidade; antes dos 15 e depois do prazo, nenhum', () => {
    const alert = (daysLeft: number) => consentAlert({ date: '2027-01-21', daysLeft })?.id;
    expect([30, 16].map(alert)).toEqual([undefined, undefined]);
    expect(new Set([15, 14, 8].map(alert))).toEqual(new Set(['whatsapp-autorizacao:2027-01-21:15']));
    expect(new Set([7, 2].map(alert))).toEqual(new Set(['whatsapp-autorizacao:2027-01-21:7']));
    expect(alert(1)).toBe('whatsapp-autorizacao:2027-01-21:1');
    expect([0, -3].map(alert)).toEqual([undefined, undefined]);
  });
});

describe('R-F7-52: destino pausado avisa uma vez por pausa', () => {
  const state = (over: Partial<WebhookEndpointState>): WebhookEndpointState => ({ id: 'destino-1', status: 'ativo', pausedAt: null, pauseCode: null, consecutiveFailures: 0, failingSince: null, lastSuccessAt: null, ...over }) as WebhookEndpointState;
  it('mesma pausa = mesmo aviso; retomar tira; pausar de novo é outro aviso', () => {
    const first = new Date('2026-12-22T10:00:00.000Z');
    const paused = state({ status: 'pausado', pausedAt: first, pauseCode: 'WEBHOOK_DESTINATION_FAILING' });
    const [alert] = pausedWebhookAlerts([paused, state({ id: 'destino-2' }), state({ id: 'destino-3', status: 'desativado' })]);
    expect(alert).toEqual({ id: `webhook-pausado:destino-1:${first.toISOString()}`, webhookId: 'destino-1', pausedAt: first.toISOString(), code: 'WEBHOOK_DESTINATION_FAILING' });
    expect(pausedWebhookAlerts([paused])).toEqual([alert]);
    expect(pausedWebhookAlerts([state({})])).toEqual([]);
    expect(pausedWebhookAlerts([state({ ...paused, pausedAt: new Date('2026-12-23T10:00:00.000Z') })])[0]!.id).not.toBe(alert!.id);
    expect(pausedWebhookAlerts([state({ ...paused, status: 'ativo' })])).toEqual([]);
  });
});

describe('R-F7-49: no modo api, a fila anda sozinha a cada minuto', () => {
  const A = { tenantId: 't-SINTETICO', companyId: 'a-SINTETICO' };
  const B = { tenantId: 't-SINTETICO', companyId: 'b-SINTETICO' };
  const logger = { error: vi.fn() };

  it('roda a cada 60 s, esvazia cada empresa, uma com erro não segura a outra, e para no fim', async () => {
    vi.useFakeTimers();
    try {
      const left = new Map([[A.companyId, 2], [B.companyId, 1]]);
      const run = vi.fn(async (scope: typeof A) => {
        if (scope.companyId === A.companyId && left.get(A.companyId) === 1) { left.set(A.companyId, 0); throw new Error('provedor fora'); }
        const claimed = left.get(scope.companyId)! > 0 ? 1 : 0;
        left.set(scope.companyId, left.get(scope.companyId)! - claimed);
        return { claimed };
      });
      const ticker = new OutboxTicker({ dueScopes: async () => [A, B], run, logger });
      ticker.start();
      await vi.advanceTimersByTimeAsync(59_000);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect([...left.values()]).toEqual([0, 0]);
      expect(logger.error).toHaveBeenCalledTimes(1);
      await ticker.stop();
      run.mockClear();
      await vi.advanceTimersByTimeAsync(180_000);
      expect(run).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('uma rodada não atropela a outra, e parar espera a que está em curso', async () => {
    let release: () => void = () => undefined;
    const run = vi.fn(() => new Promise<{ claimed: number }>((resolve) => { release = () => resolve({ claimed: 0 }); }));
    const ticker = new OutboxTicker({ dueScopes: async () => [A], run, logger });
    const first = ticker.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    await ticker.tick();
    expect(run).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stopping = ticker.stop().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await Promise.all([first, stopping]);
    expect(stopped).toBe(true);
  });

  it('falha ao listar as empresas vai para o log e não derruba o processo', async () => {
    const failing = { error: vi.fn() };
    await new OutboxTicker({ dueScopes: async () => { throw new Error('banco fora'); }, run: async () => ({ claimed: 0 }), logger: failing }).tick();
    expect(failing.error).toHaveBeenCalledTimes(1);
  });

  it('a API liga a rotina só no modo api, e não lê o ambiente do processo direto (R-F7-53)', () => {
    const source = readFileSync(new URL('../api/src/plugins/public-inbox.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/process\.env/u);
    expect(source).toMatch(/if \(!dedicatedDispatch && config\.get\('NODE_ENV'\) !== 'test'\) \{[\s\S]{0,600}new OutboxTicker\(/u);
    expect(source).toContain("app.addHook('onClose', () => ticker.stop());");
  });
});