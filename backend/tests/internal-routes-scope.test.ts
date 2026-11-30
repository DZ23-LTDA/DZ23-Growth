import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';

describe('rotas internas — escopo do produto', () => {
  it('não expõe a rota de adapter Evolution que só servia a produtos externos ao DZ23', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_SERVICE_TOKEN: internalServiceToken,
      INTERNAL_SERVICE_ALLOWED_NAMES: 'dz23-internal',
    });
    try {
      const response = await context.app.inject({
        method: 'POST',
        url: '/api/internal/sofia/adapter/evolution',
        headers: {
          // Sem x-internal-service-name: o token interno padrão autentica, então só a
          // ausência da rota explica o 404 (antes, o handler devolvia 403 próprio).
          'x-internal-service-token': internalServiceToken,
          'x-idempotency-key': 'escopo-1',
        },
        payload: { payload: { event: 'messages.upsert', instance: 'qualquer' } },
      });

      expect(response.statusCode).toBe(404);
      expect(response.body).not.toContain('SOFIA_EVOLUTION_ADAPTER');
    } finally {
      await context.close();
    }
  });
});
