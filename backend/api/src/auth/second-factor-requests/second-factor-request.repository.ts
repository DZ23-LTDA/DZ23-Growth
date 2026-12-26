import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/*
 * Pedido de quem não reconhece o segundo fator da própria conta. O pedido não libera nada: fica aberto até a
 * administração master decidir, com motivo escrito. Um pedido aberto por pessoa, que vale por prazo certo. Os
 * pedidos fechados ficam: são o histórico de quem decidiu, quando e por quê.
 */
export type SecondFactorRequestOrigin = 'login' | 'password_reset';
export type SecondFactorIdentityCheck = 'phone_call' | 'video_call' | 'in_person';
/** Liberar exige dizer como quem pediu foi conferido. */
export type SecondFactorRequestResolution =
  | { decision: 'release'; reason: string; identityCheck: SecondFactorIdentityCheck }
  | { decision: 'refuse'; reason: string };

export type SecondFactorRequest = {
  id: string;
  userId: string;
  origin: SecondFactorRequestOrigin;
  createdAt: string;
};
export type SecondFactorRequestOpening = 'opened' | 'already_open' | 'recently_refused';

export interface SecondFactorRequestRepository {
  open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<SecondFactorRequestOpening>;
  /** A pessoa mostrou que controla o segundo fator, ou ele mudou: o pedido aberto deixa de valer. */
  cancelOpen(userId: string): Promise<boolean>;
  /** Só os que ainda valem. Com id, só esse pedido. */
  listOpen(platformActorId: string, id?: string): Promise<SecondFactorRequest[]>;
  /** Fecha o pedido, só se ainda estiver aberto e valendo. */
  close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean>;
}

export const SECOND_FACTOR_REQUEST_VALID_DAYS = 7;
export const SECOND_FACTOR_REQUEST_RETRY_HOURS = 24;
const VALID_MS = SECOND_FACTOR_REQUEST_VALID_DAYS * 24 * 60 * 60 * 1000;
const RETRY_MS = SECOND_FACTOR_REQUEST_RETRY_HOURS * 60 * 60 * 1000;
const CLOSED_STATUS = { release: 'released', refuse: 'refused' } as const;
const LIST_LIMIT = 200;

type StoredRequest = SecondFactorRequest & { status: 'open' | 'released' | 'refused' | 'cancelled'; resolvedAt?: number };

export class InMemorySecondFactorRequestRepository implements SecondFactorRequestRepository {
  private readonly requests: StoredRequest[] = [];

  async open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<SecondFactorRequestOpening> {
    const now = Date.now();
    const own = this.requests.filter((request) => request.userId === input.userId);
    if (own.some((request) => isValid(request, now))) return 'already_open';
    if (own.some((request) => request.status === 'refused' && (request.resolvedAt ?? 0) > now - RETRY_MS)) return 'recently_refused';
    await this.cancelOpen(input.userId);
    this.requests.push({ id: randomUUID(), ...input, createdAt: new Date(now).toISOString(), status: 'open' });
    return 'opened';
  }

  async cancelOpen(userId: string): Promise<boolean> {
    const open = this.requests.find((request) => request.userId === userId && request.status === 'open');
    if (open) Object.assign(open, { status: 'cancelled', resolvedAt: Date.now() });
    return open !== undefined;
  }

  async listOpen(_platformActorId: string, id?: string): Promise<SecondFactorRequest[]> {
    const now = Date.now();
    return this.requests.filter((request) => isValid(request, now) && (!id || request.id === id)).slice(0, LIST_LIMIT)
      .map(({ id: requestId, userId, origin, createdAt }) => ({ id: requestId, userId, origin, createdAt }));
  }

  async close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const open = this.requests.find((request) => request.id === input.id && isValid(request, Date.now()));
    if (open) Object.assign(open, { status: CLOSED_STATUS[input.decision], resolvedAt: Date.now() });
    return open !== undefined;
  }
}

function isValid(request: StoredRequest, now: number): boolean {
  return request.status === 'open' && Date.parse(request.createdAt) > now - VALID_MS;
}

export class PostgresSecondFactorRequestRepository implements SecondFactorRequestRepository {
  constructor(private readonly database: DatabaseService) {}

  async open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<SecondFactorRequestOpening> {
    return this.database.withCredentialUserId(input.userId, async (transaction) => {
      const refused = await transaction.execute(sql`
        SELECT 1 FROM public.auth_second_factor_requests
         WHERE user_id = ${input.userId}::uuid AND status = 'refused'
           AND resolved_at > now() - make_interval(hours => ${SECOND_FACTOR_REQUEST_RETRY_HOURS})
         LIMIT 1
      `);
      if (refused.rows.length > 0) return 'recently_refused';
      // O vencido sai da frente do índice que garante um aberto por pessoa.
      await transaction.execute(sql`
        UPDATE public.auth_second_factor_requests
           SET status = 'cancelled', resolved_at = now(), resolved_by = user_id::text
         WHERE user_id = ${input.userId}::uuid AND status = 'open'
           AND created_at <= now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
      `);
      const opened = await transaction.execute(sql`
        INSERT INTO public.auth_second_factor_requests (id, user_id, origin, status)
        VALUES (${randomUUID()}::uuid, ${input.userId}::uuid, ${input.origin}, 'open')
        ON CONFLICT (user_id) WHERE status = 'open' DO NOTHING
        RETURNING id
      `);
      return opened.rows.length > 0 ? 'opened' : 'already_open';
    });
  }

  async cancelOpen(userId: string): Promise<boolean> {
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = 'cancelled', resolved_at = now(), resolved_by = user_id::text
       WHERE user_id = ${userId}::uuid AND status = 'open'
      RETURNING id
    `));
    return result.rows.length > 0;
  }

  async listOpen(platformActorId: string, id?: string): Promise<SecondFactorRequest[]> {
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, origin, created_at
        FROM public.auth_second_factor_requests
       WHERE status = 'open' AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
         AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
       ORDER BY created_at
       LIMIT ${LIST_LIMIT}
    `));
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      origin: row.origin === 'login' ? 'login' : 'password_reset',
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
  }

  async close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const result = await this.database.withPlatformScope(input.platformActorId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = ${CLOSED_STATUS[input.decision]}, resolved_at = now(), resolved_by = ${input.platformActorId},
             reason = ${input.reason}, identity_check = ${input.decision === 'release' ? input.identityCheck : null}
       WHERE id = ${input.id}::uuid AND status = 'open'
         AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
      RETURNING id
    `));
    return result.rows.length > 0;
  }
}