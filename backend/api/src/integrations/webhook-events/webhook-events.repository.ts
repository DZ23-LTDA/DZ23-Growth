import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';

/**
 * F3-D3: eventos de aviso dos provedores (`provider_webhook_events`, migração 20261203000500). Serve ao
 * Open Finance (D3) e aos pagamentos (E5).
 *
 *   record  → grava o evento ANTES de saber a empresa, pela função SECURITY DEFINER
 *             `dz23_private.record_provider_webhook_event`. Repetido (mesmo provedor + id) → `inserted:
 *             false` e quem chama responde 200 sem efeito. Exceção: evento que FALHOU, com o mesmo
 *             corpo, volta a `recebido` (`inserted: true`) para a retentativa do provedor funcionar.
 *             F3-FIX2 (migração 20261203000650): o evento PRESO em `recebido` há mais de 15 min (o
 *             processo caiu entre gravar e fechar), com o mesmo corpo, também volta (`inserted: true`).
 *   finish  → fecha (`processado`, `ignorado` ou `falhou`) e liga à empresa do `scope` (a função lê a
 *             empresa da transação). `finishInTransaction` fecha na transação de quem já está no escopo,
 *             junto com a mudança que o evento causou (tudo ou nada).
 * O app nunca grava a tabela direto (só SELECT, das linhas da própria empresa).
 */
export type WebhookEventScope = { tenantId: string; companyId: string };
export type WebhookEventStatus = 'recebido' | 'processado' | 'ignorado' | 'falhou';
export type WebhookEventFinalStatus = Exclude<WebhookEventStatus, 'recebido'>;

export interface WebhookEventsRepository {
  record(provider: string, eventId: string, payloadSha256: string): Promise<{ inserted: boolean }>;
  finish(provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string, scope?: WebhookEventScope): Promise<void>;
  /** Fecha na transação de quem chama (já com o escopo da empresa); `tx` do repositório em memória é ignorado. */
  finishInTransaction(tx: unknown, provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string, scope?: WebhookEventScope): Promise<void>;
}

/** F3-FIX2: depois disso, um evento ainda em `recebido` é tido como abandonado e a repetição reprocessa. */
export const WEBHOOK_EVENT_STUCK_MS = 15 * 60_000;

const PROVIDER = /^[a-z0-9_]{2,40}$/u;
const SHA = /^[0-9a-f]{64}$/u;
const ERROR_CODE = /^[A-Z0-9_]{2,80}$/u;

function validate(provider: string, eventId: string): void {
  // eslint-disable-next-line no-control-regex -- o id do evento não aceita caractere de controle (igual ao CHECK do banco)
  if (!PROVIDER.test(provider) || typeof eventId !== 'string' || eventId.length === 0 || eventId.length > 255 || /[\u0000-\u001f\u007f]/u.test(eventId)) {
    throw new Error('PROVIDER_WEBHOOK_EVENT_INVALID');
  }
}

function safeErrorCode(errorCode: string | undefined): string | null {
  if (errorCode === undefined) return null;
  return ERROR_CODE.test(errorCode) ? errorCode : 'WEBHOOK_PROCESSING_FAILED';
}

export class DrizzleWebhookEventsRepository implements WebhookEventsRepository {
  constructor(private readonly database: DatabaseService) {}

  async record(provider: string, eventId: string, payloadSha256: string): Promise<{ inserted: boolean }> {
    validate(provider, eventId);
    if (!SHA.test(payloadSha256)) throw new Error('PROVIDER_WEBHOOK_EVENT_INVALID');
    const result = await this.database.getClient().execute(sql`SELECT dz23_private.record_provider_webhook_event(${provider}, ${eventId}, ${payloadSha256}) AS inserted`);
    return { inserted: (result.rows[0] as { inserted?: unknown } | undefined)?.inserted === true };
  }

  async finish(provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string, scope?: WebhookEventScope): Promise<void> {
    if (scope) {
      await this.database.withTenantScope(scope, (tx) => this.finishInTransaction(tx, provider, eventId, status, errorCode));
      return;
    }
    validate(provider, eventId);
    await this.database.getClient().execute(sql`SELECT dz23_private.finish_provider_webhook_event(${provider}, ${eventId}, ${status}, ${safeErrorCode(errorCode)})`);
  }

  async finishInTransaction(tx: unknown, provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string): Promise<void> {
    validate(provider, eventId);
    await (tx as DatabaseTransaction).execute(sql`SELECT dz23_private.finish_provider_webhook_event(${provider}, ${eventId}, ${status}, ${safeErrorCode(errorCode)})`);
  }
}

export interface StoredWebhookEvent {
  provider: string;
  eventId: string;
  payloadSha256: string;
  status: WebhookEventStatus;
  errorCode: string | null;
  attempts: number;
  scope: WebhookEventScope | null;
  receivedAt: string;
  lastAttemptAt: string | null;
}

/** Mesmo contrato, em memória (app de teste e testes de serviço). */
export class InMemoryWebhookEventsRepository implements WebhookEventsRepository {
  readonly events = new Map<string, StoredWebhookEvent>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async record(provider: string, eventId: string, payloadSha256: string): Promise<{ inserted: boolean }> {
    validate(provider, eventId);
    const key = `${provider}\u0000${eventId}`;
    const existing = this.events.get(key);
    const now = this.now();
    if (!existing) {
      this.events.set(key, { provider, eventId, payloadSha256, status: 'recebido', errorCode: null, attempts: 1, scope: null, receivedAt: now.toISOString(), lastAttemptAt: null });
      return { inserted: true };
    }
    const stuck = existing.status === 'recebido'
      && now.getTime() - Date.parse(existing.lastAttemptAt ?? existing.receivedAt) > WEBHOOK_EVENT_STUCK_MS;
    if ((existing.status === 'falhou' || stuck) && existing.payloadSha256 === payloadSha256 && existing.attempts < 1000) {
      Object.assign(existing, { status: 'recebido', errorCode: null, attempts: existing.attempts + 1, lastAttemptAt: now.toISOString() });
      return { inserted: true };
    }
    return { inserted: false };
  }

  async finish(provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string, scope?: WebhookEventScope): Promise<void> {
    const existing = this.events.get(`${provider}\u0000${eventId}`);
    if (!existing || existing.status !== 'recebido') return;
    Object.assign(existing, { status, errorCode: safeErrorCode(errorCode), scope: existing.scope ?? scope ?? null });
  }

  async finishInTransaction(_tx: unknown, provider: string, eventId: string, status: WebhookEventFinalStatus, errorCode?: string, scope?: WebhookEventScope): Promise<void> {
    await this.finish(provider, eventId, status, errorCode, scope);
  }
}
