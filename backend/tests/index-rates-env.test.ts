import { describe, expect, it } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import { BcbSgsAdapter, createIndexRateProvider, indexRatesIntegrationStatus } from '../api/src/integrations/index-rates/index.js';
import { validEnv } from './helpers/env.js';

/*
 * F2-D2: ambiente dos índices de reajuste. INDEX_RATES_PROVIDER=bcb|simulador|none (padrão bcb: o
 * SGS é público e não pede credencial) e BCB_SGS_BASE_URL. Produção recusa o simulador na validação
 * do ambiente; o simulador só aceita URL de loopback; o provedor real só https.
 */
describe('INDEX_RATES_PROVIDER e BCB_SGS_BASE_URL', () => {
  it('padrão: bcb na base pública https do Banco Central', () => {
    const env = loadEnv(validEnv());
    expect(env.INDEX_RATES_PROVIDER).toBe('bcb');
    expect(env.BCB_SGS_BASE_URL).toBe('https://api.bcb.gov.br');
  });

  it('produção recusa o simulador', () => {
    expect(() => loadEnv(validEnv({
      NODE_ENV: 'production',
      INDEX_RATES_PROVIDER: 'simulador',
      BCB_SGS_BASE_URL: 'http://127.0.0.1:3456',
    }))).toThrow('INDEX_RATES_SIMULATOR_FORBIDDEN_IN_PRODUCTION');
  });

  it('simulador só com URL de loopback', () => {
    expect(() => loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'https://api.bcb.gov.br' })))
      .toThrow('INDEX_RATES_SIMULATOR_REQUIRES_LOOPBACK_URL');
    expect(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'http://127.0.0.1:3456' })).INDEX_RATES_PROVIDER).toBe('simulador');
  });

  it('bcb só com https', () => {
    expect(() => loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'bcb', BCB_SGS_BASE_URL: 'http://api.bcb.gov.br' })))
      .toThrow('BCB_SGS_BASE_URL_MUST_USE_HTTPS');
  });

  it('valor fora da lista é recusado', () => {
    expect(() => loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'ipeadata' }))).toThrow();
  });
});

describe('createIndexRateProvider e estado da integração', () => {
  it('bcb → adaptador na rede pública; simulador → adaptador em loopback; none → sem provedor', () => {
    const bcb = createIndexRateProvider(loadEnv(validEnv()));
    expect(bcb.provider).toBeInstanceOf(BcbSgsAdapter);
    expect(bcb.source).toBe('bcb-sgs');
    const simulator = createIndexRateProvider(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'http://127.0.0.1:3456' })));
    expect(simulator.provider).toBeInstanceOf(BcbSgsAdapter);
    expect(simulator.source).toBe('simulador');
    expect(createIndexRateProvider(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'none' })))).toEqual({ provider: null, source: null });
  });

  it('estado honesto para o cartão "Índices de reajuste (Banco Central)"', () => {
    expect(indexRatesIntegrationStatus(loadEnv(validEnv()))).toEqual({ id: 'indices-reajuste', provider: 'bcb', mode: 'real' });
    expect(indexRatesIntegrationStatus(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'simulador', BCB_SGS_BASE_URL: 'http://localhost:3456' }))))
      .toEqual({ id: 'indices-reajuste', provider: 'simulador', mode: 'simulador' });
    expect(indexRatesIntegrationStatus(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'none' }))))
      .toEqual({ id: 'indices-reajuste', provider: 'none', mode: 'desligado' });
  });
});
