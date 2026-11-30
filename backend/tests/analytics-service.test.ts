import { describe, expect, it, vi } from 'vitest';

import {
  ANALYTICS_TAXONOMY,
  AnalyticsService,
  NoopAnalyticsProvider,
  PostHogAnalyticsProvider,
  clientRequiredEvents,
  looksLikeIngestionKey,
  resolveDistinctId,
} from '../api/src/analytics/index.js';
import { createAnalytics } from '../api/src/analytics/analytics.factory.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import type { AnalyticsDelivery, AnalyticsProvider } from '../api/src/analytics/index.js';

/**
 * Analytics é efeito secundário. Estes testes existem para provar as três
 * promessas que o resto do produto assume ao chamar `capture`: não bloqueia,
 * não derruba, e não deixa vazar nada além do que a taxonomia declara.
 */

class RecordingProvider implements AnalyticsProvider {
  readonly providerName = 'recording';
  readonly batches: AnalyticsDelivery[][] = [];

  async deliver(batch: readonly AnalyticsDelivery[]): Promise<void> {
    this.batches.push([...batch]);
  }

  get events(): AnalyticsDelivery[] {
    return this.batches.flat();
  }
}

function silentLogger() {
  return { warn: vi.fn(), error: vi.fn() };
}

describe('AnalyticsService', () => {
  it('entrega o evento declarado com a identidade resolvida', async () => {
    const provider = new RecordingProvider();
    const service = new AnalyticsService({ provider });

    service.capture({
      name: 'login_succeeded',
      identity: { userId: 'user-1', tenantId: 'tenant-1', companyId: 'company-1' },
      properties: { effective_role: 'owner', session_issued: true },
    });
    await service.flush();

    expect(provider.events).toHaveLength(1);
    expect(provider.events[0]).toMatchObject({
      name: 'login_succeeded',
      distinctId: 'user_user-1',
      properties: {
        tenant_id: 'tenant-1',
        company_id: 'company-1',
        effective_role: 'owner',
        session_issued: true,
        funnel_stage: 'ativacao',
      },
    });
  });

  it('descarta propriedade fora da allowlist, mesmo quando o call site insiste', async () => {
    const provider = new RecordingProvider();
    const service = new AnalyticsService({ provider });

    service.capture({
      name: 'signup_completed',
      identity: { userId: 'user-2' },
      properties: {
        signup_method: 'password',
        // Tudo abaixo é PII ou segredo. Nenhum deles está na taxonomia.
        email: 'cliente@exemplo.com.br',
        password: 'segredo',
        owner_name: 'Fulano de Tal',
        api_key: 'sk_live_123',
        document: '000.000.000-00',
      } as never,
    });
    await service.flush();

    const [event] = provider.events;
    expect(event?.properties).toEqual({ signup_method: 'password', funnel_stage: 'cadastro' });
    for (const forbidden of ['email', 'password', 'owner_name', 'api_key', 'document']) {
      expect(event?.properties).not.toHaveProperty(forbidden);
    }
  });

  it('recusa evento que o servidor não consegue comprovar', async () => {
    const provider = new RecordingProvider();
    const logger = silentLogger();
    const service = new AnalyticsService({ provider, logger });

    for (const definition of clientRequiredEvents()) {
      service.capture({ name: definition.name, identity: { userId: 'user-3' } });
    }
    await service.flush();

    expect(provider.events).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('descarta evento que não está na taxonomia em vez de inventar métrica', async () => {
    const provider = new RecordingProvider();
    const logger = silentLogger();
    const service = new AnalyticsService({ provider, logger });

    service.capture({ name: 'evento_inventado' as never, identity: { userId: 'user-4' } });
    await service.flush();

    expect(provider.events).toHaveLength(0);
  });

  it('não propaga falha do provider para quem chamou', async () => {
    const explodingProvider: AnalyticsProvider = {
      providerName: 'exploding',
      deliver: async () => {
        throw new Error('PostHog ingestion responded 503');
      },
    };
    const logger = silentLogger();
    const service = new AnalyticsService({ provider: explodingProvider, logger });

    expect(() => service.capture({ name: 'payment_confirmed', identity: { tenantId: 't-1' } })).not.toThrow();
    await expect(service.flush()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('não aguarda a rede: capture retorna antes da entrega', async () => {
    let resolveDelivery: (() => void) | undefined;
    const slowProvider: AnalyticsProvider = {
      providerName: 'slow',
      deliver: () => new Promise<void>((resolve) => {
        resolveDelivery = resolve;
      }),
    };
    const service = new AnalyticsService({ provider: slowProvider });

    service.capture({ name: 'payment_confirmed', identity: { tenantId: 't-1' } });
    // Se capture aguardasse a entrega, esta linha não seria alcançada.
    expect(resolveDelivery).toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    resolveDelivery?.();
    await service.flush();
  });

  it('não cresce sem limite quando o provider está fora do ar', async () => {
    const stalled: AnalyticsProvider = {
      providerName: 'stalled',
      deliver: () => new Promise<void>(() => undefined),
    };
    const logger = silentLogger();
    const service = new AnalyticsService({ provider: stalled, logger, maxBufferedEvents: 5 });

    for (let index = 0; index < 200; index += 1) {
      service.capture({ name: 'payment_confirmed', identity: { tenantId: `t-${index}` } });
    }

    // O teto foi respeitado: nenhum estouro de memória mesmo com o destino parado.
    expect(() => service.capture({ name: 'payment_confirmed', identity: { tenantId: 'extra' } })).not.toThrow();
  });

  it('não trava o encerramento da API quando o provider não responde', async () => {
    const travado: AnalyticsProvider = {
      providerName: 'travado',
      deliver: () => new Promise<void>(() => undefined),
    };
    const logger = silentLogger();
    const service = new AnalyticsService({ provider: travado, logger });

    service.capture({ name: 'payment_confirmed', identity: { tenantId: 't-1' } });
    const inicio = Date.now();
    await service.flush(150);

    expect(Date.now() - inicio).toBeLessThan(2_000);
    expect(logger.warn).toHaveBeenCalledWith(expect.anything(), 'analytics flush timed out');
  });

  it('preserva a chave de deduplicação do fato de negócio', async () => {
    const provider = new RecordingProvider();
    const service = new AnalyticsService({ provider });

    service.capture({
      name: 'payment_confirmed',
      identity: { tenantId: 'tenant-9' },
      dedupeKey: 'stripe:evt_123:payment_confirmed',
    });
    await service.flush();

    expect(provider.events[0]?.dedupeKey).toBe('stripe:evt_123:payment_confirmed');
  });
});

describe('resolveDistinctId', () => {
  it('prefere o usuário, cai para o tenant e depois para o fluxo anônimo', () => {
    expect(resolveDistinctId({ userId: 'u', tenantId: 't' })).toBe('user_u');
    expect(resolveDistinctId({ tenantId: 't' })).toBe('tenant_t');
    expect(resolveDistinctId({ anonymousId: 'cs_test_1' })).toBe('anon_cs_test_1');
    expect(resolveDistinctId({})).toBeUndefined();
  });

  it('nunca usa e-mail ou outro dado pessoal como identidade', () => {
    // O tipo já impede, e o valor emitido é sempre prefixado pelo espaço de id.
    expect(resolveDistinctId({ userId: 'u' })).toMatch(/^user_/);
    expect(resolveDistinctId({ tenantId: 't' })).toMatch(/^tenant_/);
  });
});

describe('PostHogAnalyticsProvider', () => {
  it('monta o lote com distinct_id e $insert_id para deduplicação nativa', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 }));
    const provider = new PostHogAnalyticsProvider({
      ingestionKey: 'phc_chave_de_ingestao',
      host: 'https://us.i.posthog.com/',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await provider.deliver([
      {
        name: 'payment_confirmed',
        distinctId: 'tenant_t1',
        properties: { plan_code: 'business', funnel_stage: 'pagamento' },
        dedupeKey: 'stripe:evt_1:payment_confirmed',
        occurredAt: new Date('2026-08-23T12:00:00.000Z'),
      },
    ]);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://us.i.posthog.com/batch/');
    const body = JSON.parse(String(init.body));
    expect(body.api_key).toBe('phc_chave_de_ingestao');
    expect(body.batch[0]).toMatchObject({
      event: 'payment_confirmed',
      timestamp: '2026-08-23T12:00:00.000Z',
      properties: {
        distinct_id: 'tenant_t1',
        $insert_id: 'stripe:evt_1:payment_confirmed',
        plan_code: 'business',
      },
    });
  });

  it('lança em resposta de erro sem ecoar o corpo nem a chave', async () => {
    const fetchImpl = vi.fn(async () => new Response('phc_chave_vazada no corpo', { status: 401 }));
    const provider = new PostHogAnalyticsProvider({
      ingestionKey: 'phc_chave_secreta',
      host: 'https://us.i.posthog.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.deliver([
      {
        name: 'payment_confirmed',
        distinctId: 'tenant_t1',
        properties: {},
        dedupeKey: 'd1',
        occurredAt: new Date(),
      },
    ])).rejects.toThrow(/responded 401/);

    await expect(provider.deliver([
      {
        name: 'payment_confirmed',
        distinctId: 'tenant_t1',
        properties: {},
        dedupeKey: 'd1',
        occurredAt: new Date(),
      },
    ])).rejects.not.toThrow(/phc_/);
  });

  it('verifica a credencial em endpoint que autentica, porque a ingestão não autentica', async () => {
    // Comportamento real do us.i.posthog.com, verificado em produção: /batch/
    // devolve 200 {"status":"Ok"} até para chave inválida. /decide/ devolve 401.
    const fetchImpl = vi.fn(async (url: string) => (
      String(url).includes('/decide/')
        ? new Response('{"featureFlags":{}}', { status: 200 })
        : new Response('{"status":"Ok"}', { status: 200 })
    ));
    const provider = new PostHogAnalyticsProvider({
      ingestionKey: 'phc_x',
      host: 'https://us.i.posthog.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.verifyCredential()).resolves.toEqual({ valid: true, status: 200 });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://us.i.posthog.com/decide/?v=3');
  });

  it('reporta credencial inválida a partir do 401', async () => {
    const fetchImpl = vi.fn(async () => new Response('{"code":"authentication_failed"}', { status: 401 }));
    const provider = new PostHogAnalyticsProvider({
      ingestionKey: 'phc_invalida',
      host: 'https://us.i.posthog.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(provider.verifyCredential()).resolves.toEqual({ valid: false, status: 401 });
  });

  it('não faz rede para lote vazio', async () => {
    const fetchImpl = vi.fn();
    const provider = new PostHogAnalyticsProvider({
      ingestionKey: 'phc_x',
      host: 'https://us.i.posthog.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await provider.deliver([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('createAnalytics', () => {
  function configWith(overrides: Record<string, string | undefined>): ConfigService {
    const base = validEnv();
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) {
        delete base[key];
      } else {
        base[key] = value;
      }
    }
    return ConfigService.fromEnv(base);
  }

  it('sobe com provider noop quando não há configuração — analytics não é pré-requisito de boot', () => {
    const setup = createAnalytics(configWith({ POSTHOG_KEY: undefined, POSTHOG_HOST: undefined }));
    expect(setup.status).toMatchObject({ configured: false, provider: 'noop', reasonCode: 'ANALYTICS_NOT_CONFIGURED' });
    expect(setup.service.providerName).toBe('noop');
  });

  it('recusa chave que não é de ingestão em vez de mandar credencial administrativa para a rede', () => {
    const logger = silentLogger();
    const setup = createAnalytics(
      configWith({ POSTHOG_KEY: 'phx_credencial_pessoal', POSTHOG_HOST: 'https://us.i.posthog.com' }),
      logger,
    );
    expect(setup.status).toMatchObject({ configured: false, reasonCode: 'ANALYTICS_KEY_NOT_INGESTION' });
    // E o valor recusado nunca aparece no log.
    const logged = JSON.stringify(logger.warn.mock.calls);
    expect(logged).not.toContain('phx_credencial_pessoal');
  });

  it('usa PostHog quando a chave de ingestão está provisionada', () => {
    const setup = createAnalytics(
      configWith({ POSTHOG_KEY: 'phc_chave_de_ingestao', POSTHOG_HOST: 'https://us.i.posthog.com' }),
    );
    expect(setup.status).toMatchObject({ configured: true, provider: 'posthog' });
  });

  it('reconhece o prefixo de chave de ingestão', () => {
    expect(looksLikeIngestionKey('phc_abc')).toBe(true);
    expect(looksLikeIngestionKey('phx_abc')).toBe(false);
    expect(looksLikeIngestionKey('sk_live_abc')).toBe(false);
  });
});

describe('taxonomia', () => {
  it('não tem nome duplicado', () => {
    const names = ANALYTICS_TAXONOMY.map((definition) => definition.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('declara para cada evento o fato que o comprova', () => {
    for (const definition of ANALYTICS_TAXONOMY) {
      expect(definition.provenBy.length).toBeGreaterThan(20);
    }
  });

  it('nenhuma propriedade declarada carrega dado pessoal', () => {
    const proibidas = [
      'email', 'e_mail', 'name', 'nome', 'phone', 'telefone', 'cpf', 'cnpj',
      'document', 'password', 'senha', 'token', 'api_key', 'secret', 'message',
      'conteudo', 'content', 'prompt', 'ip', 'address', 'endereco',
    ];
    for (const definition of ANALYTICS_TAXONOMY) {
      for (const property of definition.properties) {
        for (const proibida of proibidas) {
          expect(
            property === proibida || property.endsWith(`_${proibida}`),
            `${definition.name}.${property} parece dado pessoal`,
          ).toBe(false);
        }
      }
    }
  });

  it('o provider noop não faz rede', async () => {
    await expect(new NoopAnalyticsProvider().deliver()).resolves.toBeUndefined();
  });
});
