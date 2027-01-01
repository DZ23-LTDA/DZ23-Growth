import { STRIPE_WEBHOOK_EVENT_TYPES } from './stripe-webhook.service.js';

/** O que interessa de um endpoint de avisos cadastrado na Stripe (GET /v1/webhook_endpoints). */
export type StripeWebhookEndpoint = { url: string; status: string; enabledEvents: readonly string[] };
export type StripeWebhookEndpointCheck = { ok: boolean; problems: Array<{ code: string; message: string }> };

export const PORTAL_PLAN_CHANGE_WARNING = 'O portal da Stripe está com a troca de plano ligada. Desligue em Configurações > Portal do cliente: a troca feita lá não passa pelas regras do DZ23.';

/** Ao subir o servidor: só avisa, nunca impede. Sem resposta da Stripe, também avisa, porque não deu para conferir. */
export async function warnPortalPlanChange(portalAllowsPlanChange: (() => Promise<boolean>) | undefined, warn: (code: string, message: string) => void): Promise<void> {
  if (!portalAllowsPlanChange) return;
  try {
    if (await portalAllowsPlanChange()) warn('stripe_portal_plan_change_enabled', PORTAL_PLAN_CHANGE_WARNING);
  } catch {
    warn('stripe_portal_not_checked', 'Não foi possível conferir na Stripe se o portal está sem troca de plano.');
  }
}

/** Sem estes avisos ligados o servidor não fica sabendo do estorno nem da contestação. Reprova enquanto faltar algum. */
export function checkStripeWebhookEndpoints(input: { url: string; endpoints: readonly StripeWebhookEndpoint[] }): StripeWebhookEndpointCheck {
  const problem = (code: string, message: string): StripeWebhookEndpointCheck => ({ ok: false, problems: [{ code, message }] });
  const same = input.endpoints.filter((item) => item.url === input.url);
  if (same.length === 0) return problem('ENDPOINT_MISSING', `Nenhum endpoint de avisos cadastrado na Stripe para ${input.url}.`);
  const enabled = same.filter((item) => item.status === 'enabled');
  if (enabled.length === 0) return problem('ENDPOINT_DISABLED', 'O endpoint de avisos está desligado na Stripe.');
  if (enabled.length > 1) return problem('ENDPOINT_DUPLICATED', 'Há mais de um endpoint ligado para o mesmo endereço: só um deles usa o segredo do servidor.');
  const events = new Set(enabled[0]!.enabledEvents);
  const problems = events.has('*') ? [] : STRIPE_WEBHOOK_EVENT_TYPES.filter((type) => !events.has(type))
    .map((type) => ({ code: 'EVENT_MISSING', message: `Falta ligar o aviso ${type}.` }));
  return { ok: problems.length === 0, problems };
}
