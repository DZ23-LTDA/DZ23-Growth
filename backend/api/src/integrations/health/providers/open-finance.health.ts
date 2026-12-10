/**
 * F3-F1: saúde do Open Finance (agregador, D2). Usa o `healthCheck` do adaptador: rota pública/de saúde
 * do agregador, sem dado de cliente. Sem credencial (`polp` sem id/segredo) ou `none`: não toca na rede.
 */
import { createBankingProvider, openFinanceIntegrationStatus } from '../../../banking/open-finance/index.js';

import type { BankingProvider, OpenFinanceEnv } from '../../../banking/open-finance/index.js';
import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderHealthEnv } from '../registry.js';

/** Só as variáveis do Open Finance que existem (sem `undefined` explícito). */
function openFinanceEnv(env: ProviderHealthEnv): OpenFinanceEnv {
  const picked: Record<string, string> = { OPEN_FINANCE_PROVIDER: env.OPEN_FINANCE_PROVIDER };
  for (const key of ['NODE_ENV', 'OPEN_FINANCE_API_BASE_URL', 'OPEN_FINANCE_CLIENT_ID', 'OPEN_FINANCE_CLIENT_SECRET', 'OPEN_FINANCE_WEBHOOK_SECRET'] as const) {
    const value = env[key];
    if (typeof value === 'string') picked[key] = value;
  }
  return picked;
}

export const openFinanceHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'open-finance',
  name: 'Open Finance (extratos dos bancos)',
  group: 'financeiro',
  async mode() {
    return openFinanceIntegrationStatus(openFinanceEnv(deps.env)).mode;
  },
  async check(): Promise<ProviderHealth> {
    const checkedAt = (deps.now?.() ?? new Date()).toISOString();
    let provider: BankingProvider | null;
    try {
      provider = createBankingProvider(openFinanceEnv(deps.env));
    } catch {
      return { status: 'falha', checkedAt, latencyMs: null, message: 'A configuração do Open Finance está inválida neste ambiente.' };
    }
    if (!provider) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando credencial do provedor de Open Finance.' };
    return provider.healthCheck();
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial do agregador de Open Finance. Até lá, importe o extrato em OFX ou CSV.';
    if (health?.status === 'falha') return 'Os extratos automáticos param até o agregador voltar; importe o OFX enquanto isso.';
    if (health?.status === 'degradado' && mode === 'real') return 'O agregador responde, mas a leitura de contas ainda aguarda a documentação/credencial completa.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
