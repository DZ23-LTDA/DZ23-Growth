import { describe, expect, it } from 'vitest';

import { loadEnv } from '../api/src/config/env.js';
import { validEnv } from './helpers/env.js';

/*
 * F3-J3 (passo 2): prova, num lugar só, que NODE_ENV=production com QUALQUER provedor da F3 em `simulador`
 * é recusado na validação de ambiente (loadEnv), com o código próprio de cada provedor. O controle mostra que o
 * mesmo ambiente fora de produção, com o simulador em loopback, é aceito (o teste não passa "por acaso").
 */
const CASOS = [
  { chave: 'OPEN_FINANCE_PROVIDER', extra: { OPEN_FINANCE_API_BASE_URL: 'http://127.0.0.1:4620' }, codigo: 'OPEN_FINANCE_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'PAYMENT_PIX_PROVIDER', extra: { PIX_SIMULATOR_URL: 'http://127.0.0.1:4630' }, codigo: 'PIX_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'PAYMENT_BOLETO_PROVIDER', extra: { PARTNER_SIMULATOR_URL: 'http://127.0.0.1:4640' }, codigo: 'PARTNER_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'PAYMENT_BATCH_PROVIDER', extra: { PARTNER_SIMULATOR_URL: 'http://127.0.0.1:4640' }, codigo: 'PARTNER_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'PAYMENT_CARD_PROVIDER', extra: { STRIPE_CARD_SIMULATOR_URL: 'http://127.0.0.1:4650' }, codigo: 'PAYMENT_CARD_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'SMS_PROVIDER', extra: { MESSAGES_SIMULATOR_URL: 'http://127.0.0.1:4660' }, codigo: 'DUNNING_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'WHATSAPP_DUNNING_PROVIDER', extra: { MESSAGES_SIMULATOR_URL: 'http://127.0.0.1:4660' }, codigo: 'DUNNING_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
  { chave: 'DUNNING_EMAIL_PROVIDER', extra: { MESSAGES_SIMULATOR_URL: 'http://127.0.0.1:4660' }, codigo: 'DUNNING_SIMULATOR_FORBIDDEN_IN_PRODUCTION' },
] as const;

describe('F3-J3: produção recusa o simulador de todo provedor da F3', () => {
  it('o ambiente de base de produção (sem simulador) é aceito', () => {
    expect(loadEnv(validEnv({ NODE_ENV: 'production' })).NODE_ENV).toBe('production');
  });

  for (const caso of CASOS) {
    it(`${caso.chave}=simulador com NODE_ENV=production → ${caso.codigo}`, () => {
      expect(() => loadEnv(validEnv({ NODE_ENV: 'production', [caso.chave]: 'simulador', ...caso.extra }))).toThrow(caso.codigo);
    });

    it(`${caso.chave}=simulador fora de produção, em loopback, é aceito (controle)`, () => {
      const env = loadEnv(validEnv({ NODE_ENV: 'development', [caso.chave]: 'simulador', ...caso.extra }));
      expect(env[caso.chave]).toBe('simulador');
    });
  }
});
