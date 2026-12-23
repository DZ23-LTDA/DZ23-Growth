import type { WebhookEndpointState } from './delivery.repository.js';

/** F7-B7 (R-F7-52): um aviso por pausa. O id leva a hora da pausa: retomar tira o aviso, e pausar de novo é outro aviso. */
export type PausedWebhookAlert = { id: string; webhookId: string; pausedAt: string; code: string | null };

export function pausedWebhookAlerts(states: readonly WebhookEndpointState[]): PausedWebhookAlert[] {
  return states.flatMap((state) => (state.status === 'pausado' && state.pausedAt
    ? [{ id: `webhook-pausado:${state.id}:${state.pausedAt.toISOString()}`, webhookId: state.id, pausedAt: state.pausedAt.toISOString(), code: state.pauseCode }] : []));
}