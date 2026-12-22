import { describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { validEnv } from './helpers/env.js';

/*
 * F6-E1 (REQ-F6-021): o ambiente do e-mail dos relatórios. Produção recusa o simulador; o simulador só em loopback.
 */
const codeOf = (source: Record<string, unknown>): unknown => {
  try {
    readReportsEmailEnv(source);
    return 'ACEITO';
  } catch (error) {
    return (error as { code?: unknown }).code;
  }
};

describe('F6-E1: ambiente do e-mail dos relatórios', () => {
  it('NODE_ENV=production com REPORTS_EMAIL_PROVIDER=simulador → REPORTS_SIMULATOR_IN_PRODUCTION', () => {
    expect(codeOf({ NODE_ENV: 'production', REPORTS_EMAIL_PROVIDER: 'simulador' })).toBe('REPORTS_SIMULATOR_IN_PRODUCTION');
    expect(codeOf({ NODE_ENV: 'production', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: 'http://127.0.0.1:4660' })).toBe('REPORTS_SIMULATOR_IN_PRODUCTION');
  });

  it('produção aceita conexao e none', () => {
    expect(readReportsEmailEnv({ NODE_ENV: 'production' }).REPORTS_EMAIL_PROVIDER).toBe('conexao');
    expect(readReportsEmailEnv({ NODE_ENV: 'production', REPORTS_EMAIL_PROVIDER: 'none' }).REPORTS_EMAIL_PROVIDER).toBe('none');
  });

  it('simulador só em loopback; valor fora da lista é recusado; vazio vale como ausente', () => {
    expect(readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador' })).toMatchObject({ REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: 'http://127.0.0.1:4660' });
    for (const url of ['http://10.0.0.5:4660', 'https://mensagens.exemplo.test', 'http://127.0.0.1.exemplo.test:4660']) {
      expect(codeOf({ NODE_ENV: 'development', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: url }), url).toBe('REPORTS_EMAIL_ENV_INVALID');
    }
    expect(codeOf({ REPORTS_EMAIL_PROVIDER: 'gmail' })).toBe('REPORTS_EMAIL_ENV_INVALID');
    expect(readReportsEmailEnv({ REPORTS_EMAIL_PROVIDER: '' }).REPORTS_EMAIL_PROVIDER).toBe('conexao');
  });

  it('o ambiente do servidor inteiro (config/env.ts) lê a variável e recusa o simulador fora de loopback e em produção', () => {
    expect(ConfigService.fromEnv(validEnv()).env.REPORTS_EMAIL_PROVIDER).toBe('conexao');
    expect(ConfigService.fromEnv(validEnv({ REPORTS_EMAIL_PROVIDER: 'simulador' })).env.REPORTS_EMAIL_PROVIDER).toBe('simulador');
    expect(() => ConfigService.fromEnv(validEnv({ REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: 'http://10.0.0.5:4660' }))).toThrow(/REPORTS_EMAIL_ENV_INVALID/u);
    expect(() => ConfigService.fromEnv(validEnv({ NODE_ENV: 'production', REPORTS_EMAIL_PROVIDER: 'simulador' }))).toThrow(/REPORTS_SIMULATOR_IN_PRODUCTION/u);
  });
});
