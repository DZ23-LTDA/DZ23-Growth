import { describe, expect, it } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

/*
 * F2-FIX15 item 26: em produção, com INDEX_RATES_PROVIDER=bcb, a base do SGS é exatamente o host
 * api.bcb.gov.br por https (sem porta, sem usuário/senha). Outro host recusa a validação do ambiente
 * com BCB_SGS_BASE_URL_HOST_NOT_ALLOWED. Fora de produção continua só a exigência de https.
 */
function failure(overrides: Record<string, string>): string {
  try {
    loadEnv(validEnv(overrides));
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

describe('BCB_SGS_BASE_URL em produção', () => {
  it.each([
    'https://evil.example',
    'https://api.bcb.gov.br.evil.example',
    'https://bcb.gov.br',
    'https://api.bcb.gov.br:8443',
    'https://usuario:placeholder@api.bcb.gov.br',
  ])('%s é recusado com código próprio', (url) => {
    expect(failure({ NODE_ENV: 'production', INDEX_RATES_PROVIDER: 'bcb', BCB_SGS_BASE_URL: url })).toContain('BCB_SGS_BASE_URL_HOST_NOT_ALLOWED');
  });

  it('o host oficial (com ou sem barra no fim, maiúsculas) passa nesta regra', () => {
    for (const url of ['https://api.bcb.gov.br', 'https://api.bcb.gov.br/', 'https://API.BCB.GOV.BR']) {
      expect(failure({ NODE_ENV: 'production', INDEX_RATES_PROVIDER: 'bcb', BCB_SGS_BASE_URL: url })).not.toContain('BCB_SGS_BASE_URL_HOST_NOT_ALLOWED');
    }
  });

  it('produção com none não confere o host; fora de produção outro host https continua aceito', () => {
    expect(failure({ NODE_ENV: 'production', INDEX_RATES_PROVIDER: 'none', BCB_SGS_BASE_URL: 'https://evil.example' })).not.toContain('BCB_SGS_BASE_URL_HOST_NOT_ALLOWED');
    expect(loadEnv(validEnv({ INDEX_RATES_PROVIDER: 'bcb', BCB_SGS_BASE_URL: 'https://espelho.example' })).BCB_SGS_BASE_URL).toBe('https://espelho.example');
  });
});
