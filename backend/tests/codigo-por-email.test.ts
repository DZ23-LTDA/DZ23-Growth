import { expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

/* Só existe rota pública que alguém usa: a entrada é por senha, Google ou chave de acesso. */
it('a API não oferece código avulso por e-mail', async () => {
  const context = await buildTestApp();
  try {
    await context.app.ready();
    expect(context.app.routePolicyInventory.map((route) => route.path).filter((path) => path.startsWith('/api/auth/otp'))).toEqual([]);
    for (const [url, payload] of [
      ['/api/auth/otp/request', { email: 'alguem@example.com', purpose: 'login' }],
      ['/api/auth/otp/verify', { email: 'alguem@example.com', purpose: 'login', code: '000000' }],
    ] as const) {
      const response = await context.app.inject({ method: 'POST', url, payload });
      expect([401, 404], `${url}: ${response.body}`).toContain(response.statusCode);
    }
  } finally {
    await context.close();
  }
});
