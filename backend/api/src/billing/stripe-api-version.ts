/**
 * Versão da API Stripe fixada no cliente (F0-D6c): a mesma do SDK instalado
 * (stripe@22). O formato lido (período nos itens da assinatura, assinatura da
 * fatura em parent.subscription_details) é o desta versão; trocar o SDK exige
 * conferir o changelog e o teste billing-d6c-trial-invoice.
 */
export const STRIPE_API_VERSION = '2026-06-24.dahlia' as const;
