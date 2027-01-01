/**
 * Confere na Stripe se o endpoint de avisos do DZ23 está ligado com todos os avisos que o servidor trata, e se o portal do cliente está sem troca de
 * plano. Só lê os endpoints e a configuração do portal; não cria nem muda nada. Sai com 1 enquanto faltar algo.
 * A chave vem de STRIPE_SECRET_KEY no ambiente do servidor e nunca é impressa.
 *
 *   npx tsx scripts/verificar-avisos-stripe.ts --url=https://api.empresa.com.br/api/webhooks/stripe
 */
import Stripe from 'stripe';

import { STRIPE_API_VERSION } from '../api/src/billing/stripe-node.gateway.js';
import { PORTAL_PLAN_CHANGE_WARNING, checkStripeWebhookEndpoints, type StripeWebhookEndpoint } from '../api/src/billing/webhooks/webhook-endpoint-check.js';

const url = process.argv.find((item) => item.startsWith('--url='))?.slice('--url='.length).trim();
const secretKey = process.env.STRIPE_SECRET_KEY;
if (!url || !secretKey) {
  console.error('Uso: STRIPE_SECRET_KEY no ambiente e --url=https://.../api/webhooks/stripe');
  process.exit(2);
}
const endpoints: StripeWebhookEndpoint[] = [];
let portalAllowsPlanChange = false;
try {
  const stripe = new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION });
  const portal = await stripe.billingPortal.configurations.list({ active: true, is_default: true, limit: 1 });
  portalAllowsPlanChange = portal.data.some((item) => item.features.subscription_update.enabled);
  for await (const item of stripe.webhookEndpoints.list({ limit: 100 })) {
    endpoints.push({ url: item.url, status: item.status, enabledEvents: item.enabled_events });
  }
} catch {
  console.error('A Stripe não respondeu ou recusou a chave.');
  process.exit(2);
}
const result = checkStripeWebhookEndpoints({ url, endpoints });
for (const problem of result.problems) console.log(`FALTA  ${problem.code}: ${problem.message}`);
if (portalAllowsPlanChange) console.log(`FALTA  PORTAL_PLAN_CHANGE: ${PORTAL_PLAN_CHANGE_WARNING}`);
const approved = result.ok && !portalAllowsPlanChange;
console.log(approved ? 'APROVADO' : 'REPROVADO');
process.exitCode = approved ? 0 : 1;
