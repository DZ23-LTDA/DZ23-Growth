import type { SubscriptionStatus } from './billing.types.js';
import type { SubscriptionTombstone } from './repositories/billing.repository.js';

/**
 * F0-D6f/D6g: marcador (billing_subscription_tombstones) do último status conhecido de uma
 * assinatura que a Stripe já mudou antes de o DZ23 criá-la localmente.
 *
 *  - encerrado (canceled, incomplete_expired) não sai mais;
 *  - status que restringe o acesso (past_due, unpaid, paused, incomplete) cria o marcador;
 *  - active/trialing não criam marcador, mas atualizam um marcador que já existe;
 *  - entre não encerrados, vence o evento mais novo (event.created); encerrado substitui
 *    qualquer não encerrado.
 *  - F0-D6h: no empate (mesmo instante; event.created tem resolução de 1 s), vence o mais
 *    restritivo (escala RESTRICTION); restrição igual aplica. A mesma regra está no SQL de
 *    billing.database-client.ts (restrictionRankSql).
 */
export const TERMINAL_SUBSCRIPTION_STATUSES: ReadonlySet<SubscriptionStatus> = new Set<SubscriptionStatus>(['canceled', 'incomplete_expired']);

/** Status que criam o marcador (os demais só atualizam um que já existe). */
export const MARKER_CREATING_STATUSES: ReadonlySet<SubscriptionStatus> = new Set<SubscriptionStatus>([
  'canceled', 'incomplete_expired', 'past_due', 'unpaid', 'paused', 'incomplete',
]);

/** Quanto o status restringe o acesso (maior = mais restritivo). Também usado no SQL do marcador. */
export const RESTRICTION: Readonly<Record<SubscriptionStatus, number>> = {
  active: 0,
  trialing: 0,
  incomplete: 1,
  past_due: 2,
  unpaid: 3,
  paused: 4,
  incomplete_expired: 5,
  canceled: 5,
};

/** O marcador `incoming` substitui o `existing`? (sem `existing`: só os que criam marcador). */
export function markerReplaces(existing: SubscriptionTombstone | undefined, incoming: SubscriptionTombstone): boolean {
  if (!existing) return MARKER_CREATING_STATUSES.has(incoming.status);
  if (TERMINAL_SUBSCRIPTION_STATUSES.has(existing.status)) return false;
  if (TERMINAL_SUBSCRIPTION_STATUSES.has(incoming.status)) return true;
  if (!incoming.stripeEventCreatedAt) return false;
  if (!existing.stripeEventCreatedAt) return true;
  const incomingAt = Date.parse(incoming.stripeEventCreatedAt);
  const existingAt = Date.parse(existing.stripeEventCreatedAt);
  if (incomingAt !== existingAt) return incomingAt > existingAt;
  // F0-D6h: empate: active/trialing não tiram past_due/unpaid/paused do mesmo segundo.
  return RESTRICTION[incoming.status] >= RESTRICTION[existing.status];
}

/**
 * Status com que a assinatura local nasce, entre o marcador (evento que chegou antes) e a
 * leitura da Stripe (feita fora da trava, em `snapshotReadAt`):
 *  - marcador encerrado vence sempre;
 *  - sem leitura (Stripe fora ou sem leitor), vale o marcador que restringe o acesso; marcador
 *    active/trialing não traz período, então (F0-D6h) nasce como sem marcador (`fallback`:
 *    trialing com TRIAL_DAYS no checkout público, incomplete no autenticado) — nunca
 *    active sem período (a licença negaria acesso a quem pagou);
 *  - senão vence o mais recente, comparado no segundo (event.created tem resolução de 1 s);
 *    no empate (ou sem um dos instantes), o mais restritivo; empate de restrição, o marcador.
 */
export function initialSubscriptionStatus(input: {
  marker?: SubscriptionTombstone | undefined;
  snapshotStatus?: SubscriptionStatus | undefined;
  snapshotReadAt?: string | undefined;
  fallback: SubscriptionStatus;
}): SubscriptionStatus {
  const { marker, snapshotStatus } = input;
  if (!marker) return snapshotStatus ?? input.fallback;
  if (TERMINAL_SUBSCRIPTION_STATUSES.has(marker.status)) return marker.status;
  if (!snapshotStatus) return RESTRICTION[marker.status] > 0 ? marker.status : input.fallback;
  const markerSecond = seconds(marker.stripeEventCreatedAt);
  const snapshotSecond = seconds(input.snapshotReadAt);
  if (markerSecond !== undefined && snapshotSecond !== undefined && markerSecond !== snapshotSecond) {
    return markerSecond > snapshotSecond ? marker.status : snapshotStatus;
  }
  return RESTRICTION[snapshotStatus] > RESTRICTION[marker.status] ? snapshotStatus : marker.status;
}

function seconds(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? undefined : Math.floor(value / 1000);
}
