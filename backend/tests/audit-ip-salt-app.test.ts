import { describe, expect, it } from 'vitest';

import { buildTestApp } from './helpers/app.js';

/*
 * F1-FIX1 item 16: o helper de teste passa um AUDIT_IP_SALT fictício; produção SEM o sal continua
 * sem subir (AUDIT_IP_SALT_REQUIRED), e com o sal sobe.
 */
describe('AUDIT_IP_SALT ao montar o app (F1-FIX1)', () => {
  it('produção sem o sal falha ao subir', async () => {
    await expect(buildTestApp({ NODE_ENV: 'production', AUDIT_IP_SALT: undefined })).rejects.toThrow(/AUDIT_IP_SALT_REQUIRED/u);
  });

  it('produção com o sal de teste sobe', async () => {
    const context = await buildTestApp({ NODE_ENV: 'production' });
    await context.close();
  });
});
