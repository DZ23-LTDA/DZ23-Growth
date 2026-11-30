import { describe, expect, it } from 'vitest';

import {
  AuthAttemptsUnavailableError,
  InMemoryAuthAttemptRepository,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

import type { AuthAttemptRepository, SavePasswordHashInput, UserCredential } from '../api/src/auth/index.js';

/*
 * F0-B7 (Ruling da D7): os fluxos de conta que gravam no mesmo registro de tentativas do login
 * (pedido de redefinição de senha e pedido de código OTP) seguem a mesma regra: sem o registro,
 * 503 AUTH_TEMPORARILY_UNAVAILABLE com Retry-After, em vez de 500 genérico.
 * F0-B8: o cadastro (register) entra na mesma regra e, sem o registro, não grava credencial.
 * Os controles afirmam a resposta exata do caminho feliz, não só "não é 503".
 */
class UnavailableAuthAttempts implements AuthAttemptRepository {
  async recordAttempt(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
  async countRecentFailures(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
  async markSuccess(): Promise<never> { throw new AuthAttemptsUnavailableError(); }
}

class SpyCredentialRepository extends InMemoryCredentialRepository {
  readonly saved: string[] = [];
  override async savePasswordHash(input: SavePasswordHashInput): Promise<UserCredential> {
    this.saved.push(input.userId);
    return super.savePasswordHash(input);
  }
}

const registerPayload = { email: 'nova-pessoa@dz23.com.br', password: 'senha-de-teste-bem-longa-1', name: 'Nova Pessoa' };

const flows = [
  { name: 'pedido de redefinição de senha', url: '/api/auth/password/reset/request', payload: { email: 'alguem@dz23.com.br' } },
  { name: 'pedido de código OTP', url: '/api/auth/otp/request', payload: { email: 'alguem@dz23.com.br', purpose: 'login' } },
  { name: 'cadastro', url: '/api/auth/register', payload: registerPayload },
] as const;

describe('503 nos fluxos de conta com o registro de tentativas fora do ar (F0-B7/F0-B8)', () => {
  it.each(flows)('$name responde 503 com Retry-After e não grava credencial', async (flow) => {
    const credentials = new SpyCredentialRepository();
    const context = await buildTestApp({}, { authAttemptRepository: new UnavailableAuthAttempts(), credentialRepository: credentials });
    try {
      const response = await context.app.inject({ method: 'POST', url: flow.url, payload: flow.payload });
      expect(response.statusCode).toBe(503);
      expect(response.headers['retry-after']).toBe('30');
      expect(response.json()).toMatchObject({ success: false, data: null, error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE' } });
      expect(credentials.saved).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('controle: pedido de redefinição de senha com o registro no ar responde 200 aceito', async () => {
    const context = await buildTestApp({}, { authAttemptRepository: new InMemoryAuthAttemptRepository() });
    try {
      const response = await context.app.inject({ method: 'POST', url: flows[0].url, payload: flows[0].payload });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, error: null, data: { accepted: true } });
    } finally {
      await context.close();
    }
  });

  it('controle: pedido de código OTP com o registro no ar responde 200 aceito', async () => {
    const context = await buildTestApp({}, { authAttemptRepository: new InMemoryAuthAttemptRepository() });
    try {
      const response = await context.app.inject({ method: 'POST', url: flows[1].url, payload: flows[1].payload });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ success: true, error: null, data: { accepted: true } });
    } finally {
      await context.close();
    }
  });

  it('controle: cadastro com o registro no ar responde 200, usuário pendente e uma credencial gravada', async () => {
    const credentials = new SpyCredentialRepository();
    const context = await buildTestApp({}, { authAttemptRepository: new InMemoryAuthAttemptRepository(), credentialRepository: credentials });
    try {
      const response = await context.app.inject({ method: 'POST', url: flows[2].url, payload: flows[2].payload });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        success: true,
        error: null,
        data: { ok: true, user: { email: registerPayload.email, name: registerPayload.name, status: 'pending' } },
      });
      expect(credentials.saved).toHaveLength(1);
      expect(credentials.saved[0]).toBe(response.json().data.user.userId);
    } finally {
      await context.close();
    }
  });
});
