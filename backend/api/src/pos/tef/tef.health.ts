/**
 * F5-D4: cartão de saúde da maquininha/TEF na tela de integrações. Junção (`integrations/health/index.ts`): uma linha no
 * `PROVIDER_HEALTH_FACTORIES`. Sem provedor (TEF_PROVIDER=nenhum): "Pronto, aguardando credencial" sem tocar na rede. Com o
 * simulador: GET /v1/health (sem custo, sem dado de cliente). O provedor real (PEND-82) entra aqui quando existir.
 */
import { tefEnvOf } from './tef-recheck.job.js';
import { createCardTerminalProvider } from './tef-simulator.adapter.js';

import type { ProviderHealthEntryFactory, ProviderMode } from '../../integrations/health/registry.js';
import type { ProviderHealth } from '../../integrations/provider-health.types.js';

export const tefHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'maquininha-tef',
  name: 'Maquininha (TEF) do caixa',
  group: 'financeiro',
  async mode(): Promise<ProviderMode> {
    return tefEnvOf({ ...deps.env }).TEF_PROVIDER === 'simulador' ? 'simulador' : 'sem_credencial';
  },
  async check(): Promise<ProviderHealth> {
    const checkedAt = (deps.now?.() ?? new Date()).toISOString();
    let provider;
    try {
      provider = createCardTerminalProvider(tefEnvOf({ ...deps.env }), { timeoutMs: 5_000 });
    } catch {
      return { status: 'falha', checkedAt, latencyMs: null, message: 'A configuração da maquininha (TEF) está inválida neste ambiente.' };
    }
    if (!provider?.healthCheck) {
      return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando credencial: escolha o provedor da maquininha (TEF).' };
    }
    const result = await provider.healthCheck();
    return result.ok
      ? { status: 'ok', checkedAt, latencyMs: result.latencyMs, message: provider.isSimulator ? 'Simulador local da maquininha respondendo.' : 'Maquininha respondendo.' }
      : { status: 'falha', checkedAt, latencyMs: result.latencyMs, message: 'A maquininha não respondeu. Cobranças no cartão pelo caixa ficam paradas.' };
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: a dona escolhe o provedor de TEF (PEND-82); até lá, o cartão é registrado pelo relatório da maquininha.';
    if (health?.status === 'falha') return 'Confira a conexão da maquininha; cobranças incertas são consultadas sozinhas quando ela voltar.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
