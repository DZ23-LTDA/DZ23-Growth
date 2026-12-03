/**
 * F3-F1: saúde do Pix (API Pix do Banco Central, E2). Usa `pixProviderHealth`: sem a conexão do PSP da
 * empresa não chama a rede; com ela só pede o token OAuth (sem custo, sem cobrança criada).
 */
import { pixIntegrationStatus, pixProviderHealth } from '../../../payments/pix-bcb/index.js';

import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode } from '../registry.js';

export const pixBcbHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'pix-bcb',
  name: 'Pix (padrão do Banco Central)',
  group: 'financeiro',
  async mode(scope): Promise<ProviderMode> {
    const base = pixIntegrationStatus(deps.env).mode;
    if (base !== 'real') return base;
    const connection = (await deps.pixConnection?.(scope)) ?? null;
    return connection ? 'real' : 'sem_credencial';
  },
  async check(scope): Promise<ProviderHealth> {
    if (deps.env.PAYMENT_PIX_PROVIDER === 'none') {
      return { status: 'nao_configurado', checkedAt: (deps.now?.() ?? new Date()).toISOString(), latencyMs: null, message: 'Pix desligado neste ambiente.' };
    }
    const connection = deps.env.PAYMENT_PIX_PROVIDER === 'pix_bcb' ? (await deps.pixConnection?.(scope)) ?? null : null;
    return pixProviderHealth({
      PAYMENT_PIX_PROVIDER: deps.env.PAYMENT_PIX_PROVIDER,
      PIX_SIMULATOR_URL: deps.env.PIX_SIMULATOR_URL,
      ...(deps.env.NODE_ENV ? { NODE_ENV: deps.env.NODE_ENV } : {}),
    }, connection);
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: cadastre o PSP da empresa (client id, segredo, certificado e chave Pix) em Integrações.';
    if (mode === 'desligado') return 'Pix desligado neste ambiente. Peça ao administrador para ligar quando for cobrar por Pix.';
    if (health?.status === 'falha') return 'As cobranças por Pix ficam paradas; confira a credencial do PSP.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
