import { afterEach, describe, expect, it, vi } from 'vitest';

import { validEnv } from './helpers/env.js';

/* O prazo de conexão dos testes mora num lugar só (helpers/env.ts): folgado com banco de verdade, curto sem banco. */
describe('prazo de conexão dos testes', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const real = { DATABASE_URL: 'postgresql://pessoa@127.0.0.1:55433/teste' };

  it('sem banco continua curto: a falha é o que se quer ver', () => {
    expect(validEnv()).toMatchObject({ DATABASE_CONNECTION_TIMEOUT: '100', DATABASE_STATEMENT_TIMEOUT: '100' });
  });

  it('com banco é folgado, mais ainda no GitHub, e nenhum teste o encurta', () => {
    vi.stubEnv('CI', '');
    expect(validEnv(real)).toMatchObject({ DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000' });
    expect(validEnv({ ...real, DATABASE_CONNECTION_TIMEOUT: '3000' }).DATABASE_CONNECTION_TIMEOUT).toBe('15000');
    vi.stubEnv('CI', 'true');
    expect(validEnv(real).DATABASE_CONNECTION_TIMEOUT).toBe('60000');
  });

  it('o prazo de cada consulta continua do teste que o escolhe', () => {
    expect(validEnv({ ...real, DATABASE_STATEMENT_TIMEOUT: '1000' }).DATABASE_STATEMENT_TIMEOUT).toBe('1000');
  });
});