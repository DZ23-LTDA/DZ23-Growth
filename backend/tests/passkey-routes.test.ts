import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

describe('passkey routes', () => {
  it('keeps passkey enrollment behind an authenticated session', async () => {
    const context = await buildTestApp();
    try {
      const options = await context.app.inject({ method: 'POST', url: '/api/auth/passkeys/registration/options', payload: {} });
      const list = await context.app.inject({ method: 'GET', url: '/api/auth/passkeys' });
      const stepUpOptions = await context.app.inject({ method: 'POST', url: '/api/auth/passkeys/step-up/options', payload: {} });
      const stepUpVerify = await context.app.inject({ method: 'POST', url: '/api/auth/passkeys/step-up/verify', payload: { response: {} } });
      expect(options.statusCode).toBe(401);
      expect(list.statusCode).toBe(401);
      expect(stepUpOptions.statusCode).toBe(401);
      expect(stepUpVerify.statusCode).toBe(401);
    } finally { await context.close(); }
  });

  it('does not reveal whether an email has a registered account or passkey', async () => {
    const context = await buildTestApp();
    try {
      const first = await context.app.inject({ method: 'POST', url: '/api/auth/passkeys/authentication/options', payload: { email: 'unknown-one@example.com' } });
      const second = await context.app.inject({ method: 'POST', url: '/api/auth/passkeys/authentication/options', payload: { email: 'unknown-two@example.com' } });
      // Sem banco não há onde guardar o pedido: a mesma resposta temporária para todos. Com banco: chave-de-acesso.integration.test.ts.
      for (const answer of [first, second]) {
        expect(answer.statusCode).toBe(503);
        expect(answer.json()).toMatchObject({ success: false, code: 'AUTH_TEMPORARILY_UNAVAILABLE' });
      }
      expect(JSON.stringify(first.json())).not.toContain('unknown-one@example.com');
      expect(JSON.stringify(second.json())).not.toContain('unknown-two@example.com');
    } finally { await context.close(); }
  });
});
