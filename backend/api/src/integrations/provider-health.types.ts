/**
 * F3-A2 (definido na D2): resultado do teste de saúde de um provedor externo (Open Finance, Pix,
 * parceiro, Stripe, mensagens). Criado pela A2 só com o tipo, para D2, E2, E3 e E4 rodarem juntas
 * na onda 1. O teste de saúde nunca consulta dado de cliente nem gera custo.
 */

export type ProviderHealthStatus = 'ok' | 'degradado' | 'falha' | 'nao_configurado';

export interface ProviderHealth {
  status: ProviderHealthStatus;
  /** Instante ISO 8601 da verificação. */
  checkedAt: string;
  /** Tempo de resposta em ms; `null` quando não houve chamada (ex.: não configurado). */
  latencyMs: number | null;
  /** Texto em pt-BR para a tela, sem segredo nem dado de cliente. */
  message: string;
}
