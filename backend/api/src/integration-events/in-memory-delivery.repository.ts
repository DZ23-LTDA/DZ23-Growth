import { randomUUID } from 'node:crypto';

import { WEBHOOK_MAX_ATTEMPTS } from './event-catalog.js';
import { WEBHOOK_LEASE_MS, WEBHOOK_PAUSE_FAILING, deliveryAfter, plannedDeliveries, shouldPause } from './delivery.repository.js';

import type { WebhookFact } from './event-catalog.js';
import type {
  ClaimedDelivery, DeliveryOutcome, WebhookAudience, WebhookDeliveryItem, WebhookDeliveryRepository, WebhookDeliveryState, WebhookDestination, WebhookEndpointState, WebhookScope,
} from './delivery.repository.js';
import type { RegisteredWebhook } from './legacy-webhooks.import.js';

type StoredDelivery = WebhookDeliveryItem & { fact: WebhookFact; token: string | null; leaseUntil: Date | null; order: number };
interface Company { webhooks: Map<string, RegisteredWebhook>; states: Map<string, WebhookEndpointState & { claimed: number }>; facts: WebhookFact[]; events: Map<string, string>; deliveries: StoredDelivery[] }

/** F7-B5: a mesma regra do Postgres na memória, para os testes sem banco (o cadastro entra por `register` e o fato por `addFact`). */
export class InMemoryWebhookDeliveryRepository implements WebhookDeliveryRepository {
  readonly notices: Array<{ endpointId: string; code: string }> = [];
  private readonly companies = new Map<string, Company>();
  private order = 0;

  private company(scope: WebhookScope): Company {
    const key = JSON.stringify([scope.tenantId, scope.companyId]);
    let found = this.companies.get(key);
    if (!found) this.companies.set(key, found = { webhooks: new Map(), states: new Map(), facts: [], events: new Map(), deliveries: [] });
    return found;
  }

  register(scope: WebhookScope, webhook: RegisteredWebhook): void {
    this.company(scope).webhooks.set(webhook.id, webhook);
  }

  addFact(scope: WebhookScope, fact: WebhookFact): void {
    this.company(scope).facts.push(fact);
  }

  async destinations(scope: WebhookScope, now: Date): Promise<WebhookDestination[]> {
    const company = this.company(scope);
    for (const webhook of company.webhooks.values()) {
      const state = company.states.get(webhook.id);
      if (!state) {
        company.states.set(webhook.id, { id: webhook.id, status: webhook.active ? 'ativo' : 'desativado', importedAt: now, consecutiveFailures: 0, failingSince: null, lastSuccessAt: null, pausedAt: null, pauseCode: null, claimed: 0 });
      } else if (webhook.active && state.status === 'desativado') this.activate(state);
      else if (!webhook.active && state.status !== 'desativado') {
        this.activate(state).status = 'desativado';
        for (const delivery of company.deliveries.filter((item) => item.endpointId === webhook.id && item.state === 'pendente')) Object.assign(delivery, { state: 'cancelada', nextAttemptAt: null, errorCode: 'WEBHOOK_DESTINATION_OFF' });
      }
    }
    return [...company.webhooks.values()].map((webhook) => ({ ...webhook, state: { ...company.states.get(webhook.id)! } }));
  }

  private activate(state: WebhookEndpointState): WebhookEndpointState {
    return Object.assign(state, { status: 'ativo', pausedAt: null, pauseCode: null, consecutiveFailures: 0, failingSince: null });
  }

  async capture(scope: WebhookScope, audience: readonly WebhookAudience[]): Promise<{ created: number }> {
    const company = this.company(scope);
    let created = 0;
    for (const { fact, endpointId, name } of plannedDeliveries(company.facts, audience)) {
      const source = `${fact.sourceKind}:${fact.sourceId}`;
      const eventId = company.events.get(source) ?? randomUUID();
      company.events.set(source, eventId);
      if (company.deliveries.some((item) => item.eventId === eventId && item.endpointId === endpointId)) continue;
      created += 1;
      company.deliveries.push({ id: randomUUID(), eventId, endpointId, eventName: name, recordId: fact.recordId, state: 'pendente', attempts: 0, nextAttemptAt: new Date(0), status: null, errorCode: null,
        occurredAt: fact.occurredAt, deliveredAt: null, createdAt: fact.occurredAt, fact, token: null, leaseUntil: null, order: this.order += 1 });
    }
    return { created };
  }

  async claim(scope: WebhookScope, now: Date): Promise<ClaimedDelivery | null> {
    const company = this.company(scope);
    for (const item of company.deliveries.filter((delivery) => delivery.state === 'enviando' && delivery.leaseUntil! < now)) {
      const last = item.attempts >= WEBHOOK_MAX_ATTEMPTS;
      Object.assign(item, { state: last ? 'nao_entregue' : 'pendente', nextAttemptAt: last ? null : now, token: null, leaseUntil: null, errorCode: 'WEBHOOK_ATTEMPT_INTERRUPTED' });
    }
    const due = (id: string) => company.deliveries.filter((item) => item.endpointId === id && item.state === 'pendente' && item.nextAttemptAt! <= now).sort((left, right) => left.nextAttemptAt!.getTime() - right.nextAttemptAt!.getTime() || left.order - right.order)[0];
    const [state] = [...company.states.values()].filter((item) => item.status === 'ativo' && due(item.id) && !company.deliveries.some((delivery) => delivery.endpointId === item.id && delivery.state === 'enviando'))
      .sort((left, right) => left.claimed - right.claimed);
    const webhook = state && company.webhooks.get(state.id);
    const delivery = state && due(state.id);
    if (!state || !delivery || !webhook) return null;
    state.claimed = this.order += 1;
    const token = randomUUID();
    Object.assign(delivery, { state: 'enviando', attempts: delivery.attempts + 1, nextAttemptAt: null, token, leaseUntil: new Date(now.getTime() + WEBHOOK_LEASE_MS) });
    return { id: delivery.id, token, attempt: delivery.attempts, eventId: delivery.eventId, eventName: delivery.eventName, recordId: delivery.recordId, area: delivery.fact.area, occurredAt: delivery.occurredAt, webhook };
  }

  async complete(scope: WebhookScope, claim: Pick<ClaimedDelivery, 'id' | 'token'>, outcome: DeliveryOutcome, now: Date): Promise<{ applied: boolean; paused: boolean }> {
    const company = this.company(scope);
    const delivery = company.deliveries.find((item) => item.id === claim.id && item.state === 'enviando' && item.token === claim.token);
    const state = delivery && company.states.get(delivery.endpointId);
    if (!delivery || !state) return { applied: false, paused: false };
    const { code, ...next } = deliveryAfter(delivery.attempts, outcome, now);
    Object.assign(delivery, next, { errorCode: code, token: null, leaseUntil: null });
    if (outcome.kind === 'entregue') Object.assign(state, { consecutiveFailures: 0, failingSince: null, lastSuccessAt: now });
    if (outcome.kind !== 'falhou') return { applied: true, paused: false };
    state.consecutiveFailures += 1;
    state.failingSince ??= now;
    const paused = state.status === 'ativo' && shouldPause(state.consecutiveFailures, state.failingSince, next.state === 'nao_entregue', now) && await this.pause(scope, state.id, WEBHOOK_PAUSE_FAILING, now);
    return { applied: true, paused };
  }

  async pause(scope: WebhookScope, endpointId: string, code: string, now: Date): Promise<boolean> {
    const state = this.company(scope).states.get(endpointId);
    if (state?.status !== 'ativo') return false;
    Object.assign(state, { status: 'pausado', pausedAt: now, pauseCode: code });
    this.notices.push({ endpointId, code });
    return true;
  }

  async resume(scope: WebhookScope, endpointId: string, now: Date): Promise<boolean> {
    const company = this.company(scope);
    const state = company.states.get(endpointId);
    if (state?.status !== 'pausado') return false;
    this.activate(state);
    for (const item of company.deliveries) if (item.endpointId === endpointId && item.state === 'pendente') item.nextAttemptAt = now;
    return true;
  }

  async resend(scope: WebhookScope, deliveryId: string, now: Date): Promise<'ok' | 'estado' | 'nao_encontrada'> {
    const delivery = this.company(scope).deliveries.find((item) => item.id === deliveryId);
    if (!delivery) return 'nao_encontrada';
    if (delivery.state !== 'nao_entregue') return 'estado';
    Object.assign(delivery, { state: 'pendente', attempts: 0, nextAttemptAt: now });
    return 'ok';
  }

  async list(scope: WebhookScope, filter: { state?: WebhookDeliveryState; endpointId?: string; limit?: number }): Promise<WebhookDeliveryItem[]> {
    return this.company(scope).deliveries.filter((item) => (filter.state === undefined || item.state === filter.state) && (filter.endpointId === undefined || item.endpointId === filter.endpointId))
      .slice(0, filter.limit ?? 100).map(({ fact: _fact, token: _token, leaseUntil: _leaseUntil, order: _order, ...item }) => ({ ...item }));
  }

  async endpoints(scope: WebhookScope): Promise<WebhookEndpointState[]> {
    return [...this.company(scope).states.values()].map(({ claimed: _claimed, ...state }) => ({ ...state }));
  }
}
