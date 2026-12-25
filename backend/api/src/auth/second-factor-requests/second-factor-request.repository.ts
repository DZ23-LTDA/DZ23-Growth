import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/*
 * Pedido de quem não reconhece o segundo fator da própria conta. O pedido não libera nada: fica aberto até a
 * administração master decidir. Um pedido aberto por pessoa.
 */
export type SecondFactorRequestOrigin = 'login' | 'password_reset';
export type SecondFactorRequestDecision = 'release' | 'refuse';

export type SecondFactorRequest = {
  id: string;
  userId: string;
  origin: SecondFactorRequestOrigin;
  createdAt: string;
};

export interface SecondFactorRequestRepository {
  /** false: já havia um pedido aberto da pessoa. */
  open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<boolean>;
  /** Com id, só esse pedido. */
  listOpen(platformActorId: string, id?: string): Promise<SecondFactorRequest[]>;
  /** Fecha o pedido, só se ainda estiver aberto. */
  close(input: { id: string; platformActorId: string; decision: SecondFactorRequestDecision }): Promise<boolean>;
}

const CLOSED_STATUS = { release: 'released', refuse: 'refused' } as const;
const LIST_LIMIT = 200;

export class InMemorySecondFactorRequestRepository implements SecondFactorRequestRepository {
  private readonly openRequests = new Map<string, SecondFactorRequest>();

  async open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<boolean> {
    if ([...this.openRequests.values()].some((request) => request.userId === input.userId)) return false;
    const request = { id: randomUUID(), ...input, createdAt: new Date().toISOString() };
    this.openRequests.set(request.id, request);
    return true;
  }

  async listOpen(_platformActorId: string, id?: string): Promise<SecondFactorRequest[]> {
    return [...this.openRequests.values()].filter((request) => !id || request.id === id).slice(0, LIST_LIMIT);
  }

  async close(input: { id: string }): Promise<boolean> {
    return this.openRequests.delete(input.id);
  }
}

export class PostgresSecondFactorRequestRepository implements SecondFactorRequestRepository {
  constructor(private readonly database: DatabaseService) {}

  async open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<boolean> {
    const result = await this.database.withCredentialUserId(input.userId, (transaction) => transaction.execute(sql`
      INSERT INTO public.auth_second_factor_requests (id, user_id, origin, status)
      VALUES (${randomUUID()}::uuid, ${input.userId}::uuid, ${input.origin}, 'open')
      ON CONFLICT (user_id) WHERE status = 'open' DO NOTHING
      RETURNING id
    `));
    return result.rows.length > 0;
  }

  async listOpen(platformActorId: string, id?: string): Promise<SecondFactorRequest[]> {
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, origin, created_at
        FROM public.auth_second_factor_requests
       WHERE status = 'open' AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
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

  async close(input: { id: string; platformActorId: string; decision: SecondFactorRequestDecision }): Promise<boolean> {
    const result = await this.database.withPlatformScope(input.platformActorId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = ${CLOSED_STATUS[input.decision]}, resolved_at = now(), resolved_by = ${input.platformActorId}
       WHERE id = ${input.id}::uuid AND status = 'open'
      RETURNING id
    `));
    return result.rows.length > 0;
  }
}