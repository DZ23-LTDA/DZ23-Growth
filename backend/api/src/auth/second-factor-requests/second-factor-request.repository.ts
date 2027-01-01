import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/*
 * Pedido de quem não reconhece o segundo fator da própria conta. O pedido não libera nada: fica aberto até a
 * administração master decidir, com motivo escrito. Um pedido aberto por pessoa, que vale por prazo certo. Os
 * pedidos fechados ficam: são o histórico de quem decidiu, quando e por quê.
 */
/** O que a pessoa provou ao pedir: só a senha (login), a conta Google ou o link do próprio e-mail. */
export type SecondFactorRequestOrigin = 'login' | 'google' | 'password_reset';
export type SecondFactorIdentityCheck = 'phone_call' | 'video_call' | 'in_person';
/** not_confirmed: não deu para conferir quem pediu. not_recognized: quem pediu não é a pessoa da conta. */
export type SecondFactorRefusal = 'not_confirmed' | 'not_recognized';
/** Liberar exige dizer como quem pediu foi conferido. */
export type SecondFactorRequestResolution =
  | { decision: 'release'; reason: string; identityCheck: SecondFactorIdentityCheck }
  | { decision: 'refuse'; reason: string; refusal: SecondFactorRefusal };

export type SecondFactorRequest = {
  id: string;
  userId: string;
  origin: SecondFactorRequestOrigin;
  createdAt: string;
};
export type SecondFactorRequestOpening = 'opened' | 'already_open' | 'recently_refused';

export interface SecondFactorRequestRepository {
  open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<SecondFactorRequestOpening>;
  /** A pessoa mostrou que controla o segundo fator, ou ele mudou: o pedido aberto (com `before`, só se feito antes) deixa de valer. */
  cancelOpen(userId: string, before?: Date): Promise<boolean>;
  /** Só os que ainda valem, do mais antigo para o mais novo. */
  listOpen(platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]>;
  findOpen(platformActorId: string, id: string): Promise<SecondFactorRequest | undefined>;
  /** Fecha o pedido, só se ainda estiver aberto e valendo. */
  close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean>;
}

export const SECOND_FACTOR_REQUEST_VALID_DAYS = 7;
export const SECOND_FACTOR_REQUEST_RETRY_HOURS = 24;
const VALID_MS = SECOND_FACTOR_REQUEST_VALID_DAYS * 24 * 60 * 60 * 1000;
const RETRY_MS = SECOND_FACTOR_REQUEST_RETRY_HOURS * 60 * 60 * 1000;
/** Recusas em 24 horas que fazem esperar qualquer que seja o motivo. */
export const SECOND_FACTOR_REQUEST_MAX_REFUSALS = 3;
const CLOSED_STATUS = { release: 'released', refuse: 'refused' } as const;

/**
 * Espera depois de recusa. Pedido feito com o Google ou com o link do e-mail só conta as recusas de pedidos assim: a
 * recusa de quem tinha apenas a senha não o segura. Pedido feito só com a senha espera já na primeira recusa, a não ser
 * que ela diga que quem pediu não era a pessoa da conta. Com três recusas em 24 horas, todos esperam.
 */
function mustWait(origin: SecondFactorRequestOrigin, refusals: Array<{ origin: SecondFactorRequestOrigin; refusal: SecondFactorRefusal }>): boolean {
  if (origin !== 'login') return refusals.filter((item) => item.origin !== 'login').length >= SECOND_FACTOR_REQUEST_MAX_REFUSALS;
  return refusals.length >= SECOND_FACTOR_REQUEST_MAX_REFUSALS || refusals.some((item) => item.refusal === 'not_confirmed');
}

/** O pedido aberto só com a senha dá lugar ao de quem provou mais; nos outros casos fica o que já está aberto. */
const replacesOpen = (open: SecondFactorRequestOrigin, incoming: SecondFactorRequestOrigin) => open === 'login' && incoming !== 'login';

type StoredRequest = SecondFactorRequest & {
  status: 'open' | 'released' | 'refused' | 'cancelled'; resolvedAt?: number; refusal?: SecondFactorRefusal;
};

export class InMemorySecondFactorRequestRepository implements SecondFactorRequestRepository {
  private readonly requests: StoredRequest[] = [];

  async open(input: { userId: string; origin: SecondFactorRequestOrigin }): Promise<SecondFactorRequestOpening> {
    const now = Date.now();
    const own = this.requests.filter((request) => request.userId === input.userId);
    const open = own.find((request) => isValid(request, now));
    if (open && !replacesOpen(open.origin, input.origin)) return 'already_open';
    const refusals = own.flatMap(({ status, resolvedAt, origin, refusal }) => (
      status === 'refused' && refusal && (resolvedAt ?? 0) > now - RETRY_MS ? [{ origin, refusal }] : []
    ));
    if (mustWait(input.origin, refusals)) return 'recently_refused';
    await this.cancelOpen(input.userId);
    this.requests.push({ id: randomUUID(), ...input, createdAt: new Date(now).toISOString(), status: 'open' });
    return 'opened';
  }

  async cancelOpen(userId: string, before?: Date): Promise<boolean> {
    const open = this.requests.find((request) => request.userId === userId && request.status === 'open'
      && (!before || Date.parse(request.createdAt) < before.getTime()));
    if (open) Object.assign(open, { status: 'cancelled', resolvedAt: Date.now() });
    return open !== undefined;
  }

  async listOpen(_platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]> {
    const now = Date.now();
    return this.requests.filter((request) => isValid(request, now)).slice(page.offset, page.offset + page.limit)
      .map(({ id, userId, origin, createdAt }) => ({ id, userId, origin, createdAt }));
  }

  async findOpen(platformActorId: string, id: string): Promise<SecondFactorRequest | undefined> {
    return (await this.listOpen(platformActorId, { limit: this.requests.length, offset: 0 })).find((request) => request.id === id);
  }

  async close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const open = this.requests.find((request) => request.id === input.id && isValid(request, Date.now()));
    if (open) {
      Object.assign(open, {
        status: CLOSED_STATUS[input.decision], resolvedAt: Date.now(), ...(input.decision === 'refuse' ? { refusal: input.refusal } : {}),
      });
    }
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
      const current = await transaction.execute(sql`
        SELECT origin FROM public.auth_second_factor_requests
         WHERE user_id = ${input.userId}::uuid AND status = 'open'
           AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
      `);
      const open = (current.rows as Array<{ origin: SecondFactorRequestOrigin }>)[0];
      if (open && !replacesOpen(open.origin, input.origin)) return 'already_open';
      const refused = await transaction.execute(sql`
        SELECT origin, refusal FROM public.auth_second_factor_requests
         WHERE user_id = ${input.userId}::uuid AND status = 'refused'
           AND resolved_at > now() - make_interval(hours => ${SECOND_FACTOR_REQUEST_RETRY_HOURS})
      `);
      if (mustWait(input.origin, refused.rows as Parameters<typeof mustWait>[1])) return 'recently_refused';
      // O vencido, ou o que dá lugar a este, sai da frente do índice que garante um aberto por pessoa.
      await transaction.execute(sql`
        UPDATE public.auth_second_factor_requests
           SET status = 'cancelled', resolved_at = now(), resolved_by = user_id::text
         WHERE user_id = ${input.userId}::uuid AND status = 'open'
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

  async cancelOpen(userId: string, before?: Date): Promise<boolean> {
    const limit = before?.toISOString() ?? null;
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = 'cancelled', resolved_at = now(), resolved_by = user_id::text
       WHERE user_id = ${userId}::uuid AND status = 'open'
         AND (${limit}::timestamptz IS NULL OR created_at < ${limit}::timestamptz)
      RETURNING id
    `));
    return result.rows.length > 0;
  }

  async listOpen(platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]> {
    return this.selectOpen(platformActorId, page);
  }

  async findOpen(platformActorId: string, id: string): Promise<SecondFactorRequest | undefined> {
    return (await this.selectOpen(platformActorId, { limit: 1, offset: 0 }, id))[0];
  }

  private async selectOpen(platformActorId: string, page: { limit: number; offset: number }, id?: string): Promise<SecondFactorRequest[]> {
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, origin, created_at
        FROM public.auth_second_factor_requests
       WHERE status = 'open' AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
         AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
       ORDER BY created_at, id
       LIMIT ${page.limit} OFFSET ${page.offset}
    `));
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      userId: String(row.user_id),
      origin: row.origin as SecondFactorRequestOrigin,
      createdAt: new Date(String(row.created_at)).toISOString(),
    }));
  }

  async close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const result = await this.database.withPlatformScope(input.platformActorId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = ${CLOSED_STATUS[input.decision]}, resolved_at = now(), resolved_by = ${input.platformActorId},
             reason = ${input.reason}, identity_check = ${input.decision === 'release' ? input.identityCheck : null},
             refusal = ${input.decision === 'refuse' ? input.refusal : null}
       WHERE id = ${input.id}::uuid AND status = 'open'
         AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
      RETURNING id
    `));
    return result.rows.length > 0;
  }
}