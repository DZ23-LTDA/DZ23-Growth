import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PROVIDER_CHECK_MIN_INTERVAL_MS,
  PROVIDER_HEALTH_FACTORIES,
  PROVIDER_HEALTH_REUSE_MS,
  PROVIDER_HEALTH_TIMEOUT_MS,
  ProviderHealthError,
  ProviderHealthRegistry,
  createProviderHealthEntries,
  inMemoryProviderHealthStore,
} from '../api/src/integrations/health/index.js';
import { SERASA_LOGIN_PATH } from '../api/src/credit/serasa.adapter.js';

import type { ProviderHealthDeps, ProviderHealthEntry, ProviderHealthEnv } from '../api/src/integrations/health/index.js';
import type { ProviderHealth } from '../api/src/integrations/provider-health.types.js';

/*
 * F3-F1: registro de saúde dos provedores. Regra de ouro (foco de revisão 3): a verificação de saúde
 * NUNCA dispara consulta paga (Serasa só pega o token) nem toca na rede quando falta credencial.
 */
const A = { tenantId: 'tenant-1', companyId: 'empresa-a' };
const B = { tenantId: 'tenant-1', companyId: 'empresa-b' };
const NOW = new Date('2026-12-03T15:00:00.000Z');

const BASE_ENV: ProviderHealthEnv = {
  NODE_ENV: 'test',
  APP_PUBLIC_URL: 'http://127.0.0.1:5173',
  INDEX_RATES_PROVIDER: 'none',
  BCB_SGS_BASE_URL: 'https://api.bcb.gov.br',
  CREDIT_PROVIDER: 'none',
  SERASA_BASE_URL: 'https://api.serasaexperian.com.br',
  OPEN_FINANCE_PROVIDER: 'none',
  PAYMENT_PIX_PROVIDER: 'none',
  PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
  PAYMENT_BOLETO_PROVIDER: 'none',
  PARTNER_API_BASE_URL: 'https://api.asaas.com',
  PARTNER_SIMULATOR_URL: 'http://127.0.0.1:4640',
  PAYMENT_CARD_PROVIDER: 'none',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function entries(env: Partial<ProviderHealthEnv>, deps: Partial<ProviderHealthDeps> = {}): ProviderHealthEntry[] {
  return createProviderHealthEntries({ env: { ...BASE_ENV, ...env }, now: () => NOW, ...deps });
}

function entry(list: ProviderHealthEntry[], id: string): ProviderHealthEntry {
  const found = list.find((item) => item.id === id);
  if (!found) throw new Error(`entrada ${id} não existe`);
  return found;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('F3-F1: entradas de saúde dos provedores', () => {
  it('tem um cartão por provedor da seção Financeiro e cobrança, com ids únicos', () => {
    const ids = entries({}).map((item) => item.id);
    expect(ids).toEqual([
      'open-finance', 'open-finance-conexoes', 'pix-bcb', 'parceiro-cobranca', 'cartao-stripe', 'email', 'sms', 'whatsapp',
      'indices-reajuste', 'consulta-credito', 'rotinas-financeiro', 'fiscal-open-notas-br', 'fiscal-focus-nfe-reserva', 'rotinas-integracoes', 'maquininha-tef', 'rotinas-operacoes', 'rotinas-relatorios',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PROVIDER_HEALTH_FACTORIES).toHaveLength(17); // F7-B5: +rotinas de lojas e webhooks, antes da maquininha; JUNCAO-F6-W4: +rotinas do worker de relatórios (D2), no fim; Junção F5 onda 3: +rotinas do worker de operações (B3), no fim; Junção F5 onda 2: +maquininha (TEF) do caixa (D4), no fim; F4-D5: +emissor fiscal e reserva Focus; F3-D3: +open-finance-conexoes (bancos conectados), logo depois do open-finance
  });

  it('Serasa: a verificação só pega o token OAuth e NUNCA chama a rota de consulta paga', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(String(input instanceof Request ? input.url : input));
      return jsonResponse({ accessToken: 'token-de-teste', tokenType: 'Bearer', expiresIn: 3600 });
    });
    const serasa = entry(entries({ CREDIT_PROVIDER: 'simulador', SERASA_BASE_URL: 'http://127.0.0.1:4610' }), 'consulta-credito');

    expect(await serasa.mode(A)).toBe('simulador');
    const health = await serasa.check(A);

    expect(health.status).toBe('ok');
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!).pathname).toBe(SERASA_LOGIN_PATH);
    expect(calls.some((url) => url.includes('credit-services'))).toBe(false);
    expect(health.message).not.toContain('token-de-teste');
  });

  it('Serasa que recusa a credencial vira falha, ainda sem consulta paga', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse([{ code: '401', message: 'nao' }], 401));
    const health = await entry(entries({ CREDIT_PROVIDER: 'simulador', SERASA_BASE_URL: 'http://127.0.0.1:4610' }), 'consulta-credito').check(A);
    expect(health.status).toBe('falha');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain(SERASA_LOGIN_PATH);
  });

  it('BCB pelo simulador: lê o último IPCA (série 433) e fica ok, sem dado de cliente', async () => {
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(String(input));
      return jsonResponse([{ data: '01/10/2026', valor: '0,56' }]);
    });
    const bcb = entry(entries({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'http://127.0.0.1:4600' }), 'indices-reajuste');

    expect(await bcb.mode(A)).toBe('simulador');
    const health = await bcb.check(A);
    expect(health.status).toBe('ok');
    expect(health.message).toContain('10/2026');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('bcdata.sgs.433');
  });

  it('BCB sem valor publicado na janela fica degradado (nunca ok inventado)', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse([]));
    const health = await entry(entries({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'http://127.0.0.1:4600' }), 'indices-reajuste').check(A);
    expect(health.status).toBe('degradado');
  });

  it('provedor sem credencial → sem_credencial e nao_configurado, sem nenhuma chamada de rede', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('rede proibida neste teste'));
    const list = entries({ CREDIT_PROVIDER: 'serasa', OPEN_FINANCE_PROVIDER: 'polp', PAYMENT_BOLETO_PROVIDER: 'asaas', PAYMENT_CARD_PROVIDER: 'stripe', PAYMENT_PIX_PROVIDER: 'pix_bcb' });

    for (const id of ['consulta-credito', 'open-finance', 'parceiro-cobranca', 'cartao-stripe']) {
      expect(await entry(list, id).mode(A), id).toBe('sem_credencial');
      expect((await entry(list, id).check(A)).status, id).toBe('nao_configurado');
    }
    // Pix real sem a conexão do PSP da empresa: também não chama a rede.
    expect((await entry(list, 'pix-bcb').check(A)).status).toBe('nao_configurado');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('desligado (none) não chama a rede e diz o modo', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const list = entries({});
    expect(await entry(list, 'indices-reajuste').mode(A)).toBe('desligado');
    expect(await entry(list, 'pix-bcb').mode(A)).toBe('desligado');
    expect(await entry(list, 'sms').mode(A)).toBe('desligado');
    for (const item of list) await item.check(A);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('e-mail e WhatsApp leem o estado da conexão da empresa (sem rede)', async () => {
    const connections = {
      find: vi.fn(async (scope: { companyId: string }, providerId: string) => (
        scope.companyId === A.companyId && providerId === 'resend'
          ? { status: 'connected' as const, lastTestedAt: new Date('2026-12-03T14:00:00.000Z') }
          : scope.companyId === A.companyId && providerId === 'evolution'
            ? { status: 'error' as const, lastTestedAt: new Date('2026-12-03T13:00:00.000Z'), lastErrorCode: 'AUTH' }
            : null)),
    };
    const list = entries({}, { connections });
    expect(await entry(list, 'email').mode(A)).toBe('real');
    expect((await entry(list, 'email').check(A)).status).toBe('ok');
    expect((await entry(list, 'whatsapp').check(A)).status).toBe('falha');
    expect(await entry(list, 'email').mode(B)).toBe('sem_credencial');
    expect((await entry(list, 'email').check(B)).status).toBe('nao_configurado');
  });

  it('rotinas do financeiro: sem rotina ligada fica desligado; 3 falhas seguidas numa empresa → degradado', async () => {
    expect(await entry(entries({}, { workerJobs: [] }), 'rotinas-financeiro').mode(A)).toBe('desligado');

    const rows = async () => [
      { providerId: 'worker:recorrencias', status: 'ok' as const, checkedAt: NOW.toISOString(), latencyMs: null, message: 'ok', lastSuccessAt: NOW.toISOString(), consecutiveFailures: 0 },
      { providerId: 'worker:regua-cobranca', status: 'degradado' as const, checkedAt: NOW.toISOString(), latencyMs: null, message: 'x', lastSuccessAt: null, consecutiveFailures: 3 },
    ];
    const worker = entry(entries({}, { workerJobs: ['recorrencias', 'regua-cobranca'], workerRows: rows }), 'rotinas-financeiro');
    expect(await worker.mode(A)).toBe('real');
    const health = await worker.check(A);
    expect(health.status).toBe('degradado');
    expect(health.message).toContain('regua-cobranca');
  });
});

function fakeEntry(id: string, check: () => Promise<ProviderHealth>): ProviderHealthEntry {
  return { id, name: id, group: 'financeiro', mode: async () => 'real', check: vi.fn(check) };
}

const OK: ProviderHealth = { status: 'ok', checkedAt: NOW.toISOString(), latencyMs: 12, message: 'tudo certo' };

describe('F3-F1: ProviderHealthRegistry', () => {
  it('lista sem tocar no provedor: antes de verificar, saúde nula ("Ainda não verificado")', async () => {
    const probe = fakeEntry('p1', async () => OK);
    const registry = new ProviderHealthRegistry({ entries: [probe], store: inMemoryProviderHealthStore(), now: () => NOW });
    const cards = await registry.list(A);
    expect(cards).toEqual([{ id: 'p1', name: 'p1', group: 'financeiro', mode: 'real', health: null, lastSuccessAt: null, nextAction: null }]);
    expect(probe.check).not.toHaveBeenCalled();
  });

  it('verificar grava no banco ("funcionou pela última vez em") e a lista mostra, só da própria empresa', async () => {
    const store = inMemoryProviderHealthStore();
    const registry = new ProviderHealthRegistry({ entries: [fakeEntry('p1', async () => OK)], store, now: () => NOW });
    const card = await registry.check(A, 'p1', { actorId: 'dono-1' });
    expect(card.health?.status).toBe('ok');
    expect(card.lastSuccessAt).toBe(NOW.toISOString());
    expect((await store.list(A)).map((row) => row.providerId)).toEqual(['p1']);
    expect(await store.list(B)).toEqual([]);
    expect((await registry.list(B))[0]!.health).toBeNull();
  });

  it('timeout: provedor que não responde vira falha em 5 s', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const registry = new ProviderHealthRegistry({ entries: [fakeEntry('lento', () => new Promise<ProviderHealth>(() => undefined))], store: inMemoryProviderHealthStore() });
    const pending = registry.check(A, 'lento', { actorId: 'dono-1' });
    await vi.advanceTimersByTimeAsync(PROVIDER_HEALTH_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const card = await pending;
    expect(PROVIDER_HEALTH_TIMEOUT_MS).toBe(5_000);
    expect(card.health?.status).toBe('falha');
    expect(card.health?.message).toContain('5 segundos');
  });

  it('segunda verificação do mesmo provedor em menos de 1 min → 429; outra empresa e outro provedor seguem livres', async () => {
    const clock = { now: NOW };
    const registry = new ProviderHealthRegistry({
      entries: [fakeEntry('p1', async () => OK), fakeEntry('p2', async () => OK)],
      store: inMemoryProviderHealthStore(),
      now: () => clock.now,
    });
    await registry.check(A, 'p1', { actorId: 'dono-1' });
    const error = await registry.check(A, 'p1', { actorId: 'dono-1' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderHealthError);
    expect(error).toMatchObject({ statusCode: 429, code: 'PROVIDER_CHECK_RATE_LIMITED' });
    await expect(registry.check(B, 'p1', { actorId: 'dono-1' })).resolves.toBeDefined();
    await expect(registry.check(A, 'p2', { actorId: 'dono-1' })).resolves.toBeDefined();
    clock.now = new Date(NOW.getTime() + PROVIDER_CHECK_MIN_INTERVAL_MS);
    await expect(registry.check(A, 'p1', { actorId: 'dono-1' })).resolves.toBeDefined();
  });

  it('o limite de 1 por minuto vale também entre instâncias (lê a última verificação do banco)', async () => {
    const store = inMemoryProviderHealthStore();
    const one = new ProviderHealthRegistry({ entries: [fakeEntry('p1', async () => OK)], store, now: () => NOW });
    const two = new ProviderHealthRegistry({ entries: [fakeEntry('p1', async () => OK)], store, now: () => new Date(NOW.getTime() + 30_000) });
    await one.check(A, 'p1', { actorId: 'dono-1' });
    await expect(two.check(A, 'p1', { actorId: 'dono-1' })).rejects.toMatchObject({ statusCode: 429 });
  });

  it('provedor desconhecido → 404', async () => {
    const registry = new ProviderHealthRegistry({ entries: [], store: inMemoryProviderHealthStore(), now: () => NOW });
    await expect(registry.check(A, 'nao-existe', { actorId: 'dono-1' })).rejects.toMatchObject({ statusCode: 404, code: 'PROVIDER_NOT_FOUND' });
  });

  it('reuso por 5 min: current() não chama o provedor de novo dentro da janela', async () => {
    const clock = { now: NOW };
    const probe = fakeEntry('p1', async () => OK);
    const registry = new ProviderHealthRegistry({ entries: [probe], store: inMemoryProviderHealthStore(), now: () => clock.now });
    await registry.current(A, 'p1');
    clock.now = new Date(NOW.getTime() + PROVIDER_HEALTH_REUSE_MS - 1);
    await registry.current(A, 'p1');
    expect(probe.check).toHaveBeenCalledTimes(1);
    clock.now = new Date(NOW.getTime() + PROVIDER_HEALTH_REUSE_MS + 1);
    await registry.current(A, 'p1');
    expect(probe.check).toHaveBeenCalledTimes(2);
  });

  it('resposta ok mas lenta vira degradado; falha guarda a última vez que funcionou', async () => {
    const clock = { now: NOW };
    let result: ProviderHealth = OK;
    const registry = new ProviderHealthRegistry({ entries: [fakeEntry('p1', async () => result)], store: inMemoryProviderHealthStore(), now: () => clock.now });
    await registry.check(A, 'p1', { actorId: 'dono-1' });
    clock.now = new Date(NOW.getTime() + 120_000);
    result = { status: 'falha', checkedAt: clock.now.toISOString(), latencyMs: 40, message: 'fora' };
    const failed = await registry.check(A, 'p1', { actorId: 'dono-1' });
    expect(failed.health?.status).toBe('falha');
    expect(failed.lastSuccessAt).toBe(NOW.toISOString());

    clock.now = new Date(NOW.getTime() + 240_000);
    result = { status: 'ok', checkedAt: clock.now.toISOString(), latencyMs: 4_000, message: 'ok' };
    expect((await registry.check(A, 'p1', { actorId: 'dono-1' })).health?.status).toBe('degradado');
  });

  it('check que lança vira falha com texto genérico (sem vazar a mensagem interna)', async () => {
    const registry = new ProviderHealthRegistry({
      entries: [fakeEntry('p1', async () => { throw new Error('senha=abc123 no corpo'); })],
      store: inMemoryProviderHealthStore(),
      now: () => NOW,
    });
    const card = await registry.check(A, 'p1', { actorId: 'dono-1' });
    expect(card.health?.status).toBe('falha');
    expect(card.health?.message).not.toContain('abc123');
  });

  it('a auditoria roda junto da gravação; se falhar, nada fica gravado', async () => {
    const store = inMemoryProviderHealthStore();
    const registry = new ProviderHealthRegistry({ entries: [fakeEntry('p1', async () => OK)], store, now: () => NOW });
    await expect(registry.check(A, 'p1', { actorId: 'dono-1', audit: async () => { throw new Error('trilha fora'); } })).rejects.toThrow('trilha fora');
    expect(await store.list(A)).toEqual([]);
  });
});
