/**
 * F3-F1: saúde do parceiro de cobrança (boleto híbrido, E3). Usa o `healthCheck` do adaptador (saldo
 * da subconta: leitura sem custo e sem dado de cliente). Sem a chave da subconta: não chama a rede.
 */
import { createPartnerPaymentProvider, partnerIntegrationStatus } from '../../../payments/partner/index.js';

import type { PartnerPaymentProvider } from '../../../payments/partner/index.js';
import type { ProviderHealth } from '../../provider-health.types.js';
import type { ProviderHealthEntryFactory, ProviderMode } from '../registry.js';

export const partnerHealthEntry: ProviderHealthEntryFactory = (deps) => ({
  id: 'parceiro-cobranca',
  name: 'Boleto e cobrança (parceiro)',
  group: 'financeiro',
  async mode(scope): Promise<ProviderMode> {
    if (deps.env.PAYMENT_BOLETO_PROVIDER === 'none') return 'desligado';
    const status = partnerIntegrationStatus({
      PAYMENT_BOLETO_PROVIDER: deps.env.PAYMENT_BOLETO_PROVIDER,
      ...(deps.env.PARTNER_WEBHOOK_SECRET ? { PARTNER_WEBHOOK_SECRET: deps.env.PARTNER_WEBHOOK_SECRET } : {}),
    });
    if (status.mode !== 'real') return status.mode;
    return (await deps.partnerConnection?.(scope)) ? 'real' : 'sem_credencial';
  },
  async check(scope): Promise<ProviderHealth> {
    const checkedAt = (deps.now?.() ?? new Date()).toISOString();
    if (deps.env.PAYMENT_BOLETO_PROVIDER === 'none') return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Parceiro de cobrança desligado neste ambiente.' };
    const connection = deps.env.PAYMENT_BOLETO_PROVIDER === 'asaas' ? await deps.partnerConnection?.(scope) : undefined;
    let provider: PartnerPaymentProvider | null;
    try {
      provider = createPartnerPaymentProvider({
        PAYMENT_BOLETO_PROVIDER: deps.env.PAYMENT_BOLETO_PROVIDER,
        ...(deps.env.PARTNER_API_BASE_URL ? { PARTNER_API_BASE_URL: deps.env.PARTNER_API_BASE_URL } : {}),
        ...(deps.env.PARTNER_SIMULATOR_URL ? { PARTNER_SIMULATOR_URL: deps.env.PARTNER_SIMULATOR_URL } : {}),
        ...(deps.env.PARTNER_WEBHOOK_SECRET ? { PARTNER_WEBHOOK_SECRET: deps.env.PARTNER_WEBHOOK_SECRET } : {}),
      }, connection);
    } catch {
      return { status: 'falha', checkedAt, latencyMs: null, message: 'A configuração do parceiro de cobrança está inválida neste ambiente.' };
    }
    if (!provider) return { status: 'nao_configurado', checkedAt, latencyMs: null, message: 'Pronto, aguardando a chave da subconta da empresa no parceiro.' };
    return provider.healthCheck();
  },
  nextAction(mode, health) {
    if (mode === 'sem_credencial') return 'Pronto, aguardando credencial: cadastre a chave da subconta da empresa no parceiro em Integrações.';
    if (mode === 'desligado') return 'Desligado neste ambiente: boleto pelo parceiro fica indisponível.';
    if (health?.status === 'falha') return 'Boletos novos ficam parados; confira a chave da subconta.';
    if (mode === 'simulador') return 'Simulador local, só para teste.';
    return null;
  },
});
