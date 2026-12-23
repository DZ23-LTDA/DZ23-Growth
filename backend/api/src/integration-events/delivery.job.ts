import { DeveloperWebhookDeliveryError, sendSignedWebhook } from '../developer/developer-webhook.delivery.js';
import { webhookAreasFor, webhookBody } from './event-catalog.js';
import { WEBHOOK_PAUSE_NO_ACCESS } from './delivery.repository.js';
import { WEBHOOK_CREDENTIAL_PROVIDER } from './legacy-webhooks.import.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { DeveloperWebhookDeliveryResult } from '../developer/developer-webhook.delivery.js';
import type { IntegrationCredentialCrypto } from '../integration-connections/index.js';
import type { ClaimedDelivery, DeliveryOutcome, WebhookAudience, WebhookDeliveryRepository, WebhookScope } from './delivery.repository.js';

export type WebhookSender = (input: { url: string; secret: string; event: string; eventId: string; deliveryId: string; body: string; timeoutMs: number }) => Promise<DeveloperWebhookDeliveryResult>;
export interface WebhookLogger {
  info(payload: Record<string, unknown>, message?: string): void;
  warn(payload: Record<string, unknown>, message?: string): void;
  error(payload: Record<string, unknown>, message?: string): void;
}
export interface WebhookDispatcherDeps {
  repository: WebhookDeliveryRepository;
  crypto: Pick<IntegrationCredentialCrypto, 'decrypt'>;
  /** Acesso ATUAL da pessoa na empresa; `null` = não tem mais vínculo. Erro de leitura sobe (adia, não libera nem nega). */
  access(scope: WebhookScope, userId: string): Promise<EffectiveAccess | null>;
  /** A empresa tem o direito `api.public` no plano? */
  enabled(scope: WebhookScope): Promise<boolean>;
  logger: WebhookLogger;
  send?: WebhookSender;
  now?: () => Date;
  limits?: { perCompany?: number; total?: number };
}

/** Envios ao mesmo tempo: por empresa e no processo. Uma empresa só com destinos lentos ocupa no máximo a cota dela. */
export const WEBHOOK_LIMITS = { perCompany: 8, total: 200 };

export function errorCodeOf(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9][A-Z0-9_]{1,79}$/u.test(code) ? code : fallback;
}

/**
 * F7-B5: de fato a entrega. Cada rodada lê os fatos novos da empresa e abre as filas de envio, sem esperar por elas: uma chamada lenta
 * segura só o próprio destino. Nenhuma transação fica aberta durante a chamada.
 *
 * Garantia: cada par evento + destino tem UMA linha e uma chamada de cada vez. Se o processo morrer depois de chamar e antes de gravar, a chamada
 * se repete com o mesmo `x-dz23-event-id` e `x-dz23-delivery-id`: quem recebe descarta pelo id. Nenhum sistema de aviso por HTTP evita isso.
 */
export class WebhookDispatcher {
  private readonly lanes = new Map<string, number>();
  private readonly capturing = new Set<string>();
  private readonly running = new Set<Promise<void>>();
  private active = 0;
  private stopped = false;

  constructor(private readonly deps: WebhookDispatcherDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  async runCompany(scope: WebhookScope): Promise<void> {
    const key = JSON.stringify([scope.tenantId, scope.companyId]);
    if (this.stopped || this.capturing.has(key)) return;
    this.capturing.add(key);
    try {
      const enabled = await this.deps.enabled(scope);
      const audience = await this.audience(scope, enabled);
      await this.deps.repository.capture(scope, audience.known, { advance: audience.complete, now: this.now() });
      if (enabled) this.openLane(scope, key);
    } finally {
      this.capturing.delete(key);
    }
  }

  /** Destinos com as áreas do responsável. Sem conseguir ler o acesso de alguém, a janela não anda: o fato é relido na próxima rodada. */
  private async audience(scope: WebhookScope, enabled: boolean): Promise<{ known: WebhookAudience[]; complete: boolean }> {
    const destinations = (await this.deps.repository.destinations(scope, this.now())).filter((item) => enabled && item.state.status !== 'desativado' && item.events.length > 0);
    const known: WebhookAudience[] = [];
    const byPerson = new Map<string | null, Promise<EffectiveAccess | null>>();
    let complete = true;
    for (const destination of destinations) {
      const person = destination.responsibleId;
      try {
        if (!byPerson.has(person)) byPerson.set(person, person === null ? Promise.resolve(null) : this.deps.access(scope, person));
        const access = await byPerson.get(person)!;
        if (access === null) {
          if (await this.deps.repository.pause(scope, destination.id, WEBHOOK_PAUSE_NO_ACCESS, this.now())) this.deps.logger.warn({ event: 'webhook.paused', companyId: scope.companyId, endpointId: destination.id, code: WEBHOOK_PAUSE_NO_ACCESS }, 'destino de webhook pausado');
        } else known.push({ ...destination, areas: webhookAreasFor(person ?? '', access) });
      } catch (error) {
        complete = false;
        this.deps.logger.error({ event: 'webhook.access_unavailable', companyId: scope.companyId, endpointId: destination.id, code: errorCodeOf(error, 'WEBHOOK_ACCESS_UNAVAILABLE') }, 'não foi possível conferir o acesso; tenta de novo na próxima rodada');
      }
    }
    return { known, complete };
  }

  private openLane(scope: WebhookScope, key: string): void {
    const { perCompany, total } = { ...WEBHOOK_LIMITS, ...this.deps.limits };
    const open = this.lanes.get(key) ?? 0;
    if (this.stopped || open >= perCompany || this.active >= total) return;
    this.lanes.set(key, open + 1);
    this.active += 1;
    const lane = this.lane(scope, key).catch((error: unknown) => {
      this.deps.logger.error({ event: 'webhook.lane_failed', companyId: scope.companyId, code: errorCodeOf(error, 'WEBHOOK_LANE_FAILED') }, 'fila de envio parou; volta na próxima rodada');
    }).finally(() => {
      this.active -= 1;
      const left = (this.lanes.get(key) ?? 1) - 1;
      if (left > 0) this.lanes.set(key, left); else this.lanes.delete(key);
      this.running.delete(lane);
    });
    this.running.add(lane);
  }

  private async lane(scope: WebhookScope, key: string): Promise<void> {
    for (let first = true; !this.stopped; first = false) {
      const claim = await this.deps.repository.claim(scope, this.now());
      if (!claim) return;
      // Só abre outra fila quando há trabalho: empresa parada custa uma consulta.
      if (first) this.openLane(scope, key);
      const { outcome, durationMs } = await this.attempt(scope, claim);
      const result = await this.deps.repository.complete(scope, claim, outcome, this.now());
      const entry = { event: 'webhook.attempt', companyId: scope.companyId, endpointId: claim.webhook.id, deliveryId: claim.id, eventId: claim.eventId, type: claim.eventName, attempt: claim.attempt, outcome: outcome.kind,
        ...('status' in outcome ? { status: outcome.status } : {}), ...('code' in outcome ? { code: outcome.code } : {}), durationMs, applied: result.applied };
      if (outcome.kind === 'entregue') this.deps.logger.info(entry, 'webhook entregue');
      else this.deps.logger.warn(entry, 'webhook não entregue nesta tentativa');
      if (result.paused) this.deps.logger.warn({ event: 'webhook.paused', companyId: scope.companyId, endpointId: claim.webhook.id }, 'destino de webhook pausado: só falha');
    }
  }

  private async attempt(scope: WebhookScope, claim: ClaimedDelivery): Promise<{ outcome: DeliveryOutcome; durationMs: number }> {
    const { webhook } = claim;
    try {
      const access = webhook.responsibleId === null ? null : await this.deps.access(scope, webhook.responsibleId);
      if (!webhookAreasFor(webhook.responsibleId ?? '', access).has(claim.area)) return { outcome: { kind: 'cancelada', code: 'WEBHOOK_ACCESS_DENIED' }, durationMs: 0 };
    } catch {
      return { outcome: { kind: 'adiada', code: 'WEBHOOK_ACCESS_UNAVAILABLE' }, durationMs: 0 };
    }
    let secret: string;
    try {
      if (!webhook.secretCredential) throw new Error('sem segredo');
      secret = this.deps.crypto.decrypt(webhook.secretCredential, { ...scope, providerId: WEBHOOK_CREDENTIAL_PROVIDER, connectionId: webhook.secretDigest });
    } catch {
      return { outcome: { kind: 'falhou', status: null, code: 'WEBHOOK_CREDENTIAL_UNAVAILABLE' }, durationMs: 0 };
    }
    const body = webhookBody({ eventId: claim.eventId, name: claim.eventName, recordId: claim.recordId, companyId: scope.companyId, occurredAt: claim.occurredAt });
    try {
      const result = await (this.deps.send ?? sendSignedWebhook)({ url: webhook.url, secret, event: claim.eventName, eventId: claim.eventId, deliveryId: claim.id, body, timeoutMs: webhook.timeoutMs });
      return { outcome: outcomeOf(result), durationMs: result.durationMs };
    } catch (error) {
      const code = error instanceof DeveloperWebhookDeliveryError ? error.code.replace('DEVELOPER_', '') : 'WEBHOOK_SEND_FAILED';
      return { outcome: { kind: 'falhou', status: null, code }, durationMs: 0 };
    }
  }

  /** Espera os envios em andamento. */
  async settled(): Promise<void> {
    while (this.running.size > 0) await Promise.all(this.running);
  }

  /** Não pega mais nenhuma entrega; os envios em andamento terminam. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.settled();
  }
}

function outcomeOf(result: DeveloperWebhookDeliveryResult): DeliveryOutcome {
  if (result.ok) return { kind: 'entregue', status: result.status };
  if (result.status > 0) return { kind: 'falhou', status: result.status, code: result.status >= 300 && result.status < 400 ? 'WEBHOOK_REDIRECT_BLOCKED' : 'WEBHOOK_RESPONSE_NOT_OK' };
  return { kind: 'falhou', status: null, code: result.responseSnippet === 'delivery_timeout' ? 'WEBHOOK_TIMEOUT' : 'WEBHOOK_CONNECTION_FAILED' };
}

