import { describe, expect, it } from 'vitest';

import { InMemoryBillingRepository, BillingService } from '../api/src/billing/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';

/**
 * `buildApp` recebe mais de vinte dependências por posição. Inserir um
 * parâmetro no meio dessa lista desloca em silêncio todos os seguintes: quem
 * chama continua compilando, e o app passa a receber a cobrança no lugar do
 * analytics e o controle de módulos no lugar das ferramentas de agente.
 *
 * Foi o que aconteceu — oito testes quebraram em seis arquivos, e nenhum deles
 * apontava para a causa. Estes testes fazem a montagem falhar alto e no lugar
 * certo: cada dependência injetada tem de chegar onde foi endereçada.
 */
describe('contrato de montagem do app', () => {
  it('a cobrança injetada é a que o app usa', async () => {
    const billing = new BillingService(new InMemoryBillingRepository({ plans: [] }));
    const { app } = await buildTestApp({}, { billing });
    try {
      expect(app.billing).toBe(billing);
    } finally {
      await app.close();
    }
  });

  it('o controle de módulos injetado é o que o app usa', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService(new Set(['trace']));
    const { app } = await buildTestApp({}, { moduleAccess });
    try {
      expect(app.workspaceModuleAccess).toBe(moduleAccess);
    } finally {
      await app.close();
    }
  });

  it('o app sempre expõe analytics, mesmo sem configuração', async () => {
    const { app } = await buildTestApp();
    try {
      // Sem PostHog provisionado nos testes: provider noop, nunca ausente.
      expect(app.analytics).toBeDefined();
      expect(app.analytics.providerName).toBe('noop');
      expect(() => app.analytics.capture({ name: 'login_succeeded', identity: { userId: 'u' } })).not.toThrow();
    } finally {
      await app.close();
    }
  });
});
