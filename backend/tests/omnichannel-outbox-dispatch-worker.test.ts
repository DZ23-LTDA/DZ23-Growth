import { describe, expect, it, vi } from 'vitest';

import {
  readOmnichannelWorkerSettings,
  startOmnichannelOutboxWorker,
} from '../api/src/scheduler/omnichannel-outbox.runtime.js';

/*
 * F0-D8b (DEC-51): o processo dedicado reclama `outbound_send` e pede o envio à API pela rota
 * interna; conclui (enviado / falha com backoff / dead_letter) pelas funções do papel. Banco e
 * API são dublês que registram as chamadas.
 */
const serviceToken = 'dz23-omni-worker-token-3b9f0c2d7e8a4f61a5c2e7d1';
const outboundRow = {
  id: '00000000-0000-4000-8000-0000000000a1',
  tenant_id: 'tenant-a',
  company_id: 'company-a',
  message_id: '00000000-0000-4000-8000-0000000000a2',
  effect: 'outbound_send',
  status: 'processing',
  attempts: 0,
  next_attempt_at: new Date('2026-11-28T10:00:00Z'),
  lease_owner: 'dz23_omnichannel_worker:42',
  lease_token: '00000000-0000-4000-8000-0000000000a3',
  lease_expires_at: new Date('2026-11-28T10:00:30Z'),
  correlation_id: '00000000-0000-4000-8000-0000000000a4',
};

function fakePool() {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  let pending = [outboundRow];
  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/u.test(text) || text.startsWith("SELECT set_config('dz23.tenant_id'")) return { rows: [] };
    if (text.includes('claim_omnichannel_outbox')) {
      const rows = pending.slice(0, Number(values[0]));
      pending = pending.slice(rows.length);
      return { rows };
    }
    if (text.includes('release_omnichannel_outbox')) return { rows: [{ ...outboundRow, status: 'pending', reason_code: values[2] }] };
    if (text.includes('complete_omnichannel_outbox_sent')) return { rows: [{ ...outboundRow, status: 'completed', reason_code: null, provider_message_id: values[2] }] };
    if (text.includes('fail_omnichannel_outbox')) return { rows: [{ ...outboundRow, status: values[3] ? 'dead_letter' : 'pending', attempts: 1, reason_code: values[2] }] };
    if (text.includes('complete_omnichannel_outbox')) return { rows: [{ ...outboundRow, status: values[2], reason_code: null }] };
    if (text.includes('settle_exhausted_omnichannel_outbox')) return { rows: [{ settled: 0 }] };
    if (text.includes('omnichannel_outbox_backlog')) return { rows: [{ backlog: '0', oldest_pending_seconds: 0, dead_letter: '2' }] };
    throw new Error(`unexpected query: ${text}`);
  });
  const end = vi.fn(async () => undefined);
  return { calls, end, pool: { query, end, connect: vi.fn(async () => ({ query, release: vi.fn() })) } };
}

function logger() {
  const lines: string[] = [];
  const at = (level: string) => vi.fn((payload: Record<string, unknown>, message?: string) => { lines.push(JSON.stringify({ level, ...payload, message })); });
  return { lines, info: at('info'), warn: at('warn'), error: at('error') };
}

function settings(extra: Record<string, string> = {}) {
  return readOmnichannelWorkerSettings({
    DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23',
    OUTBOX_WORKER_ONCE: 'true',
    OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333',
    OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken,
    ...extra,
  });
}

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function runOnce(response: (init: RequestInit) => Promise<Response>, extra: Record<string, string> = {}) {
  const database = fakePool();
  const log = logger();
  const exit = vi.fn();
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => response(init ?? {}));
  await startOmnichannelOutboxWorker({ settings: settings(extra), pool: database.pool, logger: log, exit, fetch: fetchImpl as unknown as typeof fetch });
  const named = (fragment: string) => database.calls.filter((call) => call.text.includes(`public.${fragment}(`));
  return { database, log, exit, fetchImpl, named };
}

describe('worker dedicado: envio outbound_send pela API (F0-D8b)', () => {
  it('lê URL da API e token juntos; um sem o outro é configuração inválida', () => {
    expect(settings()).toMatchObject({ apiInternalUrl: 'http://dz23-api:3333', serviceToken, dispatchTimeoutMs: 30_000 });
    expect(readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' })).toMatchObject({ apiInternalUrl: undefined, serviceToken: undefined });
    expect(() => readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333' }))
      .toThrow(/OMNICHANNEL_WORKER_SERVICE_TOKEN/u);
    expect(() => readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken }))
      .toThrow(/OMNICHANNEL_API_INTERNAL_URL/u);
    expect(() => settings({ OMNICHANNEL_WORKER_SERVICE_TOKEN: 'curto' })).toThrow(/OMNICHANNEL_WORKER_SERVICE_TOKEN/u);
    // O erro cita a variável, nunca o valor.
    try { settings({ OMNICHANNEL_WORKER_SERVICE_TOKEN: 'curto' }); } catch (error) { expect(String(error)).not.toContain('curto'); }
  });

  it('com a rota configurada reclama os dois efeitos; 2xx sent conclui pelo complete_omnichannel_outbox_sent', async () => {
    const { named, fetchImpl, exit, log } = await runOnce(async () => json(200, { success: true, data: { status: 'sent', providerMessageId: 'EVO-1', deliveryStatus: 'accepted' } }));
    expect(named('claim_omnichannel_outbox')[0]!.values).toEqual([1, 30_000, ['inbound_received', 'outbound_send']]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [target, init] = fetchImpl.mock.calls[0]!;
    expect(String(target)).toBe(`http://dz23-api:3333/api/internal/omnichannel/outbox/${outboundRow.id}/dispatch`);
    expect(init).toMatchObject({ method: 'POST' });
    expect(init!.headers).toMatchObject({ 'x-internal-service-token': serviceToken, 'x-internal-service-name': 'dz23-omnichannel-worker', 'content-type': 'application/json' });
    expect(JSON.parse(String(init!.body))).toEqual({ leaseToken: outboundRow.lease_token });
    expect(named('complete_omnichannel_outbox_sent')).toEqual([{ text: expect.any(String), values: [outboundRow.id, outboundRow.lease_token, 'EVO-1'] }]);
    expect(named('fail_omnichannel_outbox')).toEqual([]);
    expect(exit).toHaveBeenCalledWith(0);
    // O token não vai para log.
    expect(log.lines.join('\n')).not.toContain(serviceToken);
  });

  it('2xx already_sent também conclui como enviado, com o id que a API devolveu', async () => {
    const { named } = await runOnce(async () => json(200, { success: true, data: { status: 'already_sent', providerMessageId: 'EVO-1' } }));
    expect(named('complete_omnichannel_outbox_sent')[0]!.values).toEqual([outboundRow.id, outboundRow.lease_token, 'EVO-1']);
  });

  it('4xx permanente (422) vai direto para dead_letter com o código da API', async () => {
    const { named, exit } = await runOnce(async () => json(422, { success: false, code: 'OUTBOUND_PROVIDER_REJECTED', error: { code: 'OUTBOUND_PROVIDER_REJECTED' } }));
    expect(named('fail_omnichannel_outbox')[0]!.values).toEqual([outboundRow.id, outboundRow.lease_token, 'OUTBOUND_PROVIDER_REJECTED', true]);
    expect(named('complete_omnichannel_outbox_sent')).toEqual([]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('5xx de resultado desconhecido não libera reenvio: nem fail nem conclusão (F0-D8c)', async () => {
    const { named } = await runOnce(async () => json(502, { success: false, code: 'OUTBOUND_PROVIDER_FAILED', error: { code: 'OUTBOUND_PROVIDER_FAILED' } }));
    expect(named('fail_omnichannel_outbox')).toEqual([]);
    expect(named('complete_omnichannel_outbox_sent')).toEqual([]);
  });

  it('409 de lease inválido é lease perdido: não conclui nem falha a linha', async () => {
    const { named, log } = await runOnce(async () => json(409, { success: false, code: 'OMNICHANNEL_OUTBOX_LEASE_INVALID', error: { code: 'OMNICHANNEL_OUTBOX_LEASE_INVALID' } }));
    expect(named('fail_omnichannel_outbox')).toEqual([]);
    expect(named('complete_omnichannel_outbox_sent')).toEqual([]);
    expect(log.lines.some((line) => line.includes('lease_lost'))).toBe(true);
  });

  it('409 de envio em andamento: aguarda o resultado (não falha, não libera reenvio)', async () => {
    const { named, log } = await runOnce(async () => json(409, { success: false, code: 'OMNICHANNEL_OUTBOX_DISPATCH_IN_PROGRESS', error: { code: 'OMNICHANNEL_OUTBOX_DISPATCH_IN_PROGRESS' } }));
    expect(named('fail_omnichannel_outbox')).toEqual([]);
    expect(named('release_omnichannel_outbox')).toEqual([]);
    expect(named('complete_omnichannel_outbox_sent')).toEqual([]);
    expect(log.lines.some((line) => line.includes('awaiting_result'))).toBe(true);
  });

  it('409 de envio incerto: a API já encerrou a linha; o worker não falha nem conclui', async () => {
    const { named, log } = await runOnce(async () => json(409, { success: false, code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', error: { code: 'OMNICHANNEL_DISPATCH_UNCERTAIN' } }));
    expect(named('fail_omnichannel_outbox')).toEqual([]);
    expect(named('complete_omnichannel_outbox_sent')).toEqual([]);
    expect(log.lines.some((line) => line.includes('"outcome":"uncertain"'))).toBe(true);
  });

  it('503 de provedor não chamado é transitório: falha com backoff (retry seguro)', async () => {
    const { named } = await runOnce(async () => json(503, { success: false, code: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', error: { code: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED' } }));
    expect(named('fail_omnichannel_outbox')[0]!.values).toEqual([outboundRow.id, outboundRow.lease_token, 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', false]);
  });

  it('401/403/404/400 da rota são erro de configuração: devolve a linha sem gastar tentativa e pausa (F0-D8d: backoff)', async () => {
    for (const [status, code, expected] of [
      [401, 'INTERNAL_SERVICE_INVALID_TOKEN', 'INTERNAL_SERVICE_INVALID_TOKEN'],
      [403, 'INTERNAL_SERVICE_NOT_ALLOWED', 'INTERNAL_SERVICE_NOT_ALLOWED'],
      [404, undefined, 'OUTBOX_DISPATCH_HTTP_404'],
      [400, 'OMNICHANNEL_OUTBOX_DISPATCH_INVALID', 'OMNICHANNEL_OUTBOX_DISPATCH_INVALID'],
    ] as const) {
      const { named, exit } = await runOnce(async () => json(status, code ? { success: false, code, error: { code } } : { message: 'Route not found' }));
      expect(named('fail_omnichannel_outbox'), `${status}`).toEqual([]);
      expect(named('release_omnichannel_outbox')[0]!.values, `${status}`).toEqual([outboundRow.id, outboundRow.lease_token, expected]);
      expect(exit, `${status}`).toHaveBeenCalledWith(1);
    }
  });

  it('com erro de configuração o worker contínuo não reclama outbound_send durante a pausa e o health fica 503 com o código', async () => {
    const database = fakePool();
    const exit = vi.fn();
    const fetchImpl = vi.fn(async () => json(401, { success: false, code: 'INTERNAL_SERVICE_INVALID_TOKEN', error: { code: 'INTERNAL_SERVICE_INVALID_TOKEN' } }));
    const handle = await startOmnichannelOutboxWorker({
      settings: settings({ OUTBOX_WORKER_ONCE: 'false', OMNICHANNEL_WORKER_HEALTH_PORT: '0', OMNICHANNEL_WORKER_HEALTH_HOST: '127.0.0.1', OMNICHANNEL_WORKER_INTERVAL_MS: '100000' }),
      pool: database.pool, logger: logger(), exit, fetch: fetchImpl as unknown as typeof fetch,
    });
    try {
      // F0-D8e: durante a pausa só a entrada é reclamada (função de dois argumentos = só
      // inbound_received); nenhum claim com outbound_send.
      const sendClaims = () => database.calls.filter((call) => call.text.includes('claim_omnichannel_outbox') && Array.isArray(call.values[2]) && (call.values[2] as string[]).includes('outbound_send')).length;
      const claimsBefore = sendClaims();
      const callsBefore = database.calls.length;
      await handle.tick();
      expect(sendClaims()).toBe(claimsBefore);
      // F0-D8f: os efeitos vão em values[2] (o texto nunca traz 'outbound_send'); nenhuma
      // reclamação da rodada pausada leva outbound_send nos parâmetros.
      const tickCalls = database.calls.slice(callsBefore);
      const tickClaims = tickCalls.filter((call) => call.text.includes('claim_omnichannel_outbox'));
      expect(tickClaims.length).toBeGreaterThan(0);
      expect(tickClaims.every((call) => call.text === 'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer)' && call.values.length === 2)).toBe(true);
      expect(tickClaims.flatMap((call) => call.values)).not.toContain('outbound_send');
      // F0-D8f item 2: só a liquidação de leases esgotados vê outbound_send durante a pausa.
      const settles = tickCalls.filter((call) => call.text.includes('settle_exhausted_omnichannel_outbox'));
      expect(settles.map((call) => call.values)).toEqual([[25, ['outbound_send']]]);
      const address = handle.server!.address() as { port: number };
      const health = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(health.status).toBe(503);
      expect(await health.json()).toMatchObject({ error: 'OUTBOX_DISPATCH_CONFIG_INVALID', code: 'INTERNAL_SERVICE_INVALID_TOKEN' });
    } finally {
      await handle.stop();
    }
  });

  it('timeout, 5xx, conexão cortada e 2xx malformado: aguarda o resultado (sem fail; o próximo lease decide already_sent ou incerto)', async () => {
    // O AbortSignal.timeout do pedido disparou (o prazo real é >= provedor + folga).
    const timeout = await runOnce(async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); });
    expect(timeout.named('fail_omnichannel_outbox')).toEqual([]);
    expect(timeout.log.lines.some((line) => line.includes('OUTBOX_DISPATCH_TIMEOUT') && line.includes('awaiting_result'))).toBe(true);

    const serverError = await runOnce(async () => json(500, { success: false, code: 'INTERNAL_SERVER_ERROR', error: { code: 'INTERNAL_SERVER_ERROR' } }));
    expect(serverError.named('fail_omnichannel_outbox')).toEqual([]);

    const reset = await runOnce(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); });
    expect(reset.named('fail_omnichannel_outbox')).toEqual([]);

    const malformed = await runOnce(async () => json(200, { success: true, data: { status: 'sent' } }));
    expect(malformed.named('fail_omnichannel_outbox')).toEqual([]);
    expect(malformed.named('complete_omnichannel_outbox_sent')).toEqual([]);
  });

  it('API recusando conexão (nada chegou a ela) é transitório com backoff', async () => {
    const down = await runOnce(async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    expect(down.named('fail_omnichannel_outbox')[0]!.values).toEqual([outboundRow.id, outboundRow.lease_token, 'OUTBOX_DISPATCH_UNREACHABLE', false]);
  });

  it('o prazo do pedido à API precisa ser maior que o prazo do provedor mais a folga (5 s)', () => {
    expect(settings()).toMatchObject({ dispatchTimeoutMs: 30_000, providerSendTimeoutMs: 20_000 });
    expect(() => settings({ OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS: '15000' })).toThrow(/OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS/u);
    expect(() => settings({ OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS: '24999', SOFIA_CHANNEL_SEND_TIMEOUT_MS: '20000' })).toThrow(/OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS/u);
    expect(settings({ OMNICHANNEL_WORKER_DISPATCH_TIMEOUT_MS: '25000', SOFIA_CHANNEL_SEND_TIMEOUT_MS: '20000' })).toMatchObject({ dispatchTimeoutMs: 25_000 });
  });

  it('modo de envio coerente: api ignora URL/token do worker (F0-D8d); dedicated exige os dois', () => {
    const base = { DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23' };
    // F0-D8d: o compose sempre passa a URL; no modo api o worker sobe e ignora (avisa no log).
    expect(readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken }))
      .toMatchObject({ apiInternalUrl: undefined, serviceToken: undefined, dispatchRouteIgnored: true });
    expect(() => readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated' })).toThrow(/OMNICHANNEL_API_INTERNAL_URL/u);
    expect(readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api' })).toMatchObject({ apiInternalUrl: undefined });
    // O mesmo .env da API (modo api, token placeholder, sem URL): o worker ignora o token e só faz inbound.
    expect(readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'api', OMNICHANNEL_WORKER_SERVICE_TOKEN: 'placeholder-omnichannel-worker-token-at-least-32-chars' }))
      .toMatchObject({ apiInternalUrl: undefined, serviceToken: undefined });
    expect(readOmnichannelWorkerSettings({ ...base, OMNICHANNEL_OUTBOX_DISPATCH_MODE: 'dedicated', OMNICHANNEL_API_INTERNAL_URL: 'http://dz23-api:3333', OMNICHANNEL_WORKER_SERVICE_TOKEN: serviceToken }))
      .toMatchObject({ apiInternalUrl: 'http://dz23-api:3333' });
  });

  it('sem a rota configurada não reclama outbound_send (versão de dois argumentos, só inbound)', async () => {
    const database = fakePool();
    const exit = vi.fn();
    const plain = readOmnichannelWorkerSettings({ DATABASE_OMNICHANNEL_WORKER_URL: 'postgresql://w@db/dz23', OUTBOX_WORKER_ONCE: 'true' });
    await startOmnichannelOutboxWorker({ settings: plain, pool: database.pool, logger: logger(), exit });
    const claims = database.calls.filter((call) => call.text.includes('claim_omnichannel_outbox'));
    expect(claims[0]!.values).toEqual([1, 30_000]);
    expect(claims[0]!.text).toBe('SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer)');
  });
});
