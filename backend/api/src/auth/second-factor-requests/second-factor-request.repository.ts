import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';

/*
 * Pedido de quem não reconhece o segundo fator da própria conta. O pedido não libera nada: fica aberto até a
 * administração master decidir, com motivo escrito. Um pedido aberto por pessoa, que vale por prazo certo; o que perdeu a
 * conclusão automática vale até alguém decidir. Os pedidos fechados ficam: são o histórico de quem decidiu, quando e por quê.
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
  /** Pedido feito com o link do e-mail e a senha atual: depois desta hora, a própria pessoa conclui. */
  waitUntil?: string;
  /** Quando a conclusão automática foi impedida por quem não provou o segundo fator. */
  contestedAt?: string;
};
/** O que a própria pessoa vê do pedido aberto na conta dela. */
export type OwnSecondFactorRequest = {
  createdAt: string;
  waitUntil: string | null;
  /** Alguém sem a prova do segundo fator impediu a conclusão automática: só o dono, a administração master ou a prova encerram. */
  contested: boolean;
};
export type NewSecondFactorRequest = { userId: string; origin: SecondFactorRequestOrigin; wait?: boolean };
export type SecondFactorRequestOpening = 'opened' | 'already_open' | 'recently_refused';

export interface SecondFactorRequestRepository {
  open(input: NewSecondFactorRequest): Promise<SecondFactorRequestOpening>;
  /** Hora em que o pedido aberto passa a poder ser concluído pela própria pessoa; undefined: não há espera correndo. */
  waitingUntil(userId: string): Promise<Date | undefined>;
  /** O pedido aberto da pessoa, com ou sem espera. */
  openOf(userId: string): Promise<OwnSecondFactorRequest | undefined>;
  /** Conclui o pedido, só se a espera já passou e ele ainda vale. */
  recover(userId: string): Promise<boolean>;
  /** A pessoa mostrou que controla a conta, ou o método mudou: o pedido aberto (com `before`, só se feito antes) deixa de valer. false: nenhum ainda valia. */
  cancelOpen(userId: string, before?: Date): Promise<boolean>;
  /** Sem a prova do segundo fator: o pedido em espera deixa de concluir sozinho e fica para quem decide. false: nenhum estava em espera. */
  contestWait(userId: string): Promise<boolean>;
  /** A pessoa provou o segundo fator: a recusa "não é a pessoa da conta" deixa de pesar nos pedidos seguintes. */
  trust(userId: string): Promise<void>;
  /** Só os que ainda valem, do mais antigo para o mais novo. */
  listOpen(platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]>;
  findOpen(platformActorId: string, id: string): Promise<SecondFactorRequest | undefined>;
  /** Fecha o pedido, só se ainda estiver aberto e valendo. */
  close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean>;
  /** O mesmo para o dono, só com as pessoas que estão inteiramente nas empresas dele. */
  listTeamOpen(ownerId: string): Promise<SecondFactorRequest[]>;
  closeAsOwner(input: { id: string; ownerId: string } & SecondFactorRequestResolution): Promise<boolean>;
}

export const SECOND_FACTOR_REQUEST_VALID_DAYS = 7;
export const SECOND_FACTOR_REQUEST_RETRY_HOURS = 24;
export const SECOND_FACTOR_RECOVERY_WAIT_HOURS = 72;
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

type OpenProof = { origin: SecondFactorRequestOrigin; wait: boolean; contested: boolean };
/**
 * O pedido aberto dá lugar ao de quem provou mais; nos outros casos fica o que já está aberto, e a espera dele não recomeça. O que perdeu a
 * conclusão automática também fica: outro pedido não a devolve nem tira o lugar dele na fila.
 */
const replacesOpen = (open: OpenProof, incoming: NewSecondFactorRequest) => !open.contested && (
  (open.origin === 'login' && incoming.origin !== 'login') || (!open.wait && incoming.wait === true)
);

type StoredRequest = SecondFactorRequest & {
  status: 'open' | 'released' | 'refused' | 'cancelled' | 'recovered'; resolvedAt?: number; refusal?: SecondFactorRefusal; contested?: boolean; provenAfter?: boolean;
};

export class InMemorySecondFactorRequestRepository implements SecondFactorRequestRepository {
  private readonly requests: StoredRequest[] = [];

  async open({ userId, origin, wait: asked }: NewSecondFactorRequest): Promise<SecondFactorRequestOpening> {
    const input = { userId, origin };
    const now = Date.now();
    const own = this.requests.filter((request) => request.userId === input.userId);
    const released = own.map((request) => request.status).lastIndexOf('released');
    const wait = asked === true && !own.slice(released + 1).some((request) => request.refusal === 'not_recognized' && !request.provenAfter);
    const open = own.find((request) => isValid(request, now));
    if (open && !replacesOpen({ origin: open.origin, wait: open.waitUntil !== undefined, contested: open.contested === true }, { ...input, wait })) return 'already_open';
    const refusals = own.flatMap(({ status, resolvedAt, origin, refusal }) => (
      status === 'refused' && refusal && (resolvedAt ?? 0) > now - RETRY_MS ? [{ origin, refusal }] : []
    ));
    if (mustWait(input.origin, refusals)) return 'recently_refused';
    await this.cancelOpen(input.userId);
    this.requests.push({
      id: randomUUID(), ...input, createdAt: new Date(now).toISOString(), status: 'open',
      ...(wait ? { waitUntil: new Date(now + SECOND_FACTOR_RECOVERY_WAIT_HOURS * 60 * 60 * 1000).toISOString() } : {}),
    });
    return 'opened';
  }

  async waitingUntil(userId: string): Promise<Date | undefined> {
    return waitOf(await this.openOf(userId));
  }

  async openOf(userId: string): Promise<OwnSecondFactorRequest | undefined> {
    const open = this.requests.find((request) => request.userId === userId && isValid(request, Date.now()));
    return open && { createdAt: open.createdAt, waitUntil: open.waitUntil ?? null, contested: open.contested === true };
  }

  async recover(userId: string): Promise<boolean> {
    const now = Date.now();
    const ready = this.requests.find((request) => (
      request.userId === userId && isValid(request, now) && request.waitUntil !== undefined && Date.parse(request.waitUntil) <= now
    ));
    if (ready) Object.assign(ready, { status: 'recovered', resolvedAt: now });
    return ready !== undefined;
  }

  /** Quem é dono de quem só se sabe no banco. */
  async listTeamOpen(): Promise<SecondFactorRequest[]> {
    return [];
  }

  async closeAsOwner(): Promise<boolean> {
    return false;
  }

  async cancelOpen(userId: string, before?: Date): Promise<boolean> {
    const open = this.requests.find((request) => request.userId === userId && request.status === 'open'
      && (!before || Date.parse(request.createdAt) < before.getTime()));
    const valid = open !== undefined && isValid(open, Date.now());
    if (open) Object.assign(open, { status: 'cancelled', resolvedAt: Date.now() });
    return valid;
  }

  async contestWait(userId: string): Promise<boolean> {
    const open = this.requests.find((request) => request.userId === userId && isValid(request, Date.now()) && request.waitUntil !== undefined);
    if (!open) return false;
    delete open.waitUntil;
    open.contested = true;
    open.contestedAt = new Date().toISOString();
    return true;
  }

  async trust(userId: string): Promise<void> {
    for (const request of this.requests) if (request.userId === userId && request.refusal === 'not_recognized') request.provenAfter = true;
  }

  async listOpen(_platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]> {
    const now = Date.now();
    return this.requests.filter((request) => isValid(request, now)).slice(page.offset, page.offset + page.limit)
      .map(({ id, userId, origin, createdAt, waitUntil, contestedAt }) => ({
        id, userId, origin, createdAt, ...(waitUntil ? { waitUntil } : {}), ...(contestedAt ? { contestedAt } : {}),
      }));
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
  return request.status === 'open' && (request.contested === true || Date.parse(request.createdAt) > now - VALID_MS);
}

export class PostgresSecondFactorRequestRepository implements SecondFactorRequestRepository {
  constructor(private readonly database: DatabaseService) {}

  async open(asked: NewSecondFactorRequest): Promise<SecondFactorRequestOpening> {
    return this.database.withCredentialUserId(asked.userId, async (transaction) => {
      // Depois da recusa "não é a pessoa da conta", pedido novo espera quem decide, até a prova do segundo fator (`trust`) ou a liberação.
      const distrusted = await transaction.execute(sql`
        SELECT 1 FROM public.auth_second_factor_requests refused
         WHERE refused.user_id = ${asked.userId}::uuid AND refused.status = 'refused' AND refused.refusal = 'not_recognized' AND refused.proven_after_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM public.auth_second_factor_requests released
                            WHERE released.user_id = refused.user_id AND released.status = 'released' AND released.resolved_at > refused.resolved_at)
         LIMIT 1
      `);
      const input = { ...asked, wait: asked.wait === true && distrusted.rows.length === 0 };
      const current = await transaction.execute(sql`
        SELECT origin, wait_until IS NOT NULL AS wait, contested_at IS NOT NULL AS contested FROM public.auth_second_factor_requests
         WHERE user_id = ${input.userId}::uuid AND status = 'open'
           AND (contested_at IS NOT NULL OR created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS}))
      `);
      const open = (current.rows as OpenProof[])[0];
      if (open && !replacesOpen(open, input)) return 'already_open';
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
        INSERT INTO public.auth_second_factor_requests (id, user_id, origin, status, wait_until)
        VALUES (${randomUUID()}::uuid, ${input.userId}::uuid, ${input.origin}, 'open',
          CASE WHEN ${input.wait} THEN now() + make_interval(hours => ${SECOND_FACTOR_RECOVERY_WAIT_HOURS}) END)
        ON CONFLICT (user_id) WHERE status = 'open' DO NOTHING
        RETURNING id
      `);
      return opened.rows.length > 0 ? 'opened' : 'already_open';
    });
  }

  async waitingUntil(userId: string): Promise<Date | undefined> {
    return waitOf(await this.openOf(userId));
  }

  async openOf(userId: string): Promise<OwnSecondFactorRequest | undefined> {
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(sql`
      SELECT created_at, wait_until, contested_at IS NOT NULL AS contested FROM public.auth_second_factor_requests
       WHERE user_id = ${userId}::uuid AND status = 'open'
         AND (contested_at IS NOT NULL OR created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS}))
    `));
    const row = (result.rows as Array<{ created_at: string | Date; wait_until: string | Date | null; contested: boolean }>)[0];
    return row && {
      createdAt: new Date(row.created_at).toISOString(), waitUntil: row.wait_until ? new Date(row.wait_until).toISOString() : null, contested: row.contested,
    };
  }

  async recover(userId: string): Promise<boolean> {
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = 'recovered', resolved_at = now(), resolved_by = user_id::text
       WHERE user_id = ${userId}::uuid AND status = 'open' AND wait_until <= now()
         AND created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})
      RETURNING id
    `));
    return result.rows.length > 0;
  }

  async listTeamOpen(ownerId: string): Promise<SecondFactorRequest[]> {
    const result = await this.database.getClient().execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, origin, created_at, wait_until, contested_at FROM public.list_team_second_factor_requests(${ownerId})
    `);
    return (result.rows as Array<Record<string, unknown>>).map(fromRow);
  }

  async closeAsOwner(input: { id: string; ownerId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const result = await this.database.getClient().execute(sql`
      SELECT public.close_team_second_factor_request(${input.ownerId}, ${input.id}::uuid, ${CLOSED_STATUS[input.decision]}, ${input.reason},
        ${input.decision === 'release' ? input.identityCheck : null}, ${input.decision === 'refuse' ? input.refusal : null}) AS closed
    `);
    return (result.rows as Array<{ closed: boolean }>)[0]?.closed === true;
  }

  async cancelOpen(userId: string, before?: Date): Promise<boolean> {
    const limit = before?.toISOString() ?? null;
    const result = await this.database.withCredentialUserId(userId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = 'cancelled', resolved_at = now(), resolved_by = user_id::text
       WHERE user_id = ${userId}::uuid AND status = 'open'
         AND (${limit}::timestamptz IS NULL OR created_at < ${limit}::timestamptz)
      RETURNING (contested_at IS NOT NULL OR created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS})) AS valid
    `));
    return (result.rows as Array<{ valid: boolean }>).some((row) => row.valid);
  }

  async contestWait(userId: string): Promise<boolean> {
    const result = await this.database.getClient().execute(sql`SELECT public.second_factor_contest_request(${userId}::uuid) AS contested`);
    return (result.rows as Array<{ contested: boolean }>)[0]?.contested === true;
  }

  async trust(userId: string): Promise<void> {
    await this.database.getClient().execute(sql`SELECT public.second_factor_trust_requests(${userId}::uuid)`);
  }

  async listOpen(platformActorId: string, page: { limit: number; offset: number }): Promise<SecondFactorRequest[]> {
    return this.selectOpen(platformActorId, page);
  }

  async findOpen(platformActorId: string, id: string): Promise<SecondFactorRequest | undefined> {
    return (await this.selectOpen(platformActorId, { limit: 1, offset: 0 }, id))[0];
  }

  private async selectOpen(platformActorId: string, page: { limit: number; offset: number }, id?: string): Promise<SecondFactorRequest[]> {
    const result = await this.database.withPlatformScope(platformActorId, (transaction) => transaction.execute(sql`
      SELECT id::text AS id, user_id::text AS user_id, origin, created_at, wait_until, contested_at
        FROM public.auth_second_factor_requests
       WHERE status = 'open' AND (contested_at IS NOT NULL OR created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS}))
         AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)
       ORDER BY created_at, id
       LIMIT ${page.limit} OFFSET ${page.offset}
    `));
    return (result.rows as Array<Record<string, unknown>>).map(fromRow);
  }

  async close(input: { id: string; platformActorId: string } & SecondFactorRequestResolution): Promise<boolean> {
    const result = await this.database.withPlatformScope(input.platformActorId, (transaction) => transaction.execute(sql`
      UPDATE public.auth_second_factor_requests
         SET status = ${CLOSED_STATUS[input.decision]}, resolved_at = now(), resolved_by = ${input.platformActorId},
             reason = ${input.reason}, identity_check = ${input.decision === 'release' ? input.identityCheck : null},
             refusal = ${input.decision === 'refuse' ? input.refusal : null}
       WHERE id = ${input.id}::uuid AND status = 'open'
         AND (contested_at IS NOT NULL OR created_at > now() - make_interval(days => ${SECOND_FACTOR_REQUEST_VALID_DAYS}))
      RETURNING id
    `));
    return result.rows.length > 0;
  }
}

const waitOf = (open: OwnSecondFactorRequest | undefined): Date | undefined => (open?.waitUntil ? new Date(open.waitUntil) : undefined);

function fromRow(row: Record<string, unknown>): SecondFactorRequest {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    origin: row.origin as SecondFactorRequestOrigin,
    createdAt: new Date(String(row.created_at)).toISOString(),
    ...(row.wait_until ? { waitUntil: new Date(String(row.wait_until)).toISOString() } : {}),
    ...(row.contested_at ? { contestedAt: new Date(String(row.contested_at)).toISOString() } : {}),
  };
}
