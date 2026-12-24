/**
 * F7-C2 (REQ-F7-034; R-F7-13): `Idempotency-Key` das escritas da API v1.
 *
 * Uma linha por empresa, credencial e chave, com índice único: a corrida entre dois processos é decidida pelo banco, nunca por "ler e depois
 * gravar". A linha guarda o resumo do pedido e o id do registro, nunca o corpo nem a resposta: repetir relê o registro com o acesso de agora.
 *
 *   não existe             → segue
 *   em andamento, viva     → 409 em andamento
 *   em andamento, vencida  → o processo morreu no meio: o MESMO pedido segue; outro corpo → 409
 *   concluída              → mesmo pedido: devolve o registro; outro corpo → 409
 *   liberada               → o pedido foi recusado sem gravar nada: aceita o corpo corrigido
 *
 * A chave repassada ao serviço (`serviceKey`) sai da credencial e da chave recebida: mesmo que o processo morra depois de gravar o registro e
 * antes de concluir a linha, a retomada encontra o mesmo registro em vez de criar outro.
 */
import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { PublicApiError } from './errors.js';

import type { FastifyRequest } from 'fastify';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';

/** Maior que o tempo-limite de uma escrita; depois disso o processo é dado como morto. */
export const IDEMPOTENCY_LOCK_MS = 60_000;
const PURGE_INTERVAL_MS = 3_600_000;
const PURGE_BATCH = 500;
const KEY = /^[A-Za-z0-9._:-]{8,200}$/u;

export interface IdempotencyIdentity {
  tenantId: string;
  companyId: string;
  /** `chave:<id>` ou `app:<id da autorização>`. */
  credentialRef: string;
  keyHash: string;
  requestHash: string;
  actorId: string;
}

export type IdempotencyStart =
  | { state: 'seguir'; id: string; attempt: number }
  | { state: 'repetida'; resourceId: string; responseStatus: number }
  | { state: 'outro_pedido' }
  | { state: 'em_andamento'; retryAfterSeconds: number };

export interface IdempotencyStore {
  begin(identity: IdempotencyIdentity, now: Date): Promise<IdempotencyStart>;
  /** `false` = outro processo retomou no meio; o registro dele é o mesmo (`serviceKey`). */
  complete(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, result: { resourceId: string; responseStatus: number }): Promise<boolean>;
  /** `corrigir` = recusa do pedido, aceita outro corpo; `repetir` = falha nossa, só o mesmo pedido. */
  release(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, mode: 'corrigir' | 'repetir', now: Date): Promise<void>;
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** JSON com as chaves em ordem: o mesmo pedido escrito em outra ordem é o mesmo pedido. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function idempotencyKeyOf(request: Pick<FastifyRequest, 'headers'>): string {
  const value = request.headers['idempotency-key'];
  if (typeof value !== 'string' || !KEY.test(value)) throw new PublicApiError('PUBLIC_API_IDEMPOTENCY_KEY_REQUIRED');
  return value;
}

export function idempotencyIdentity(input: { tenantId: string; companyId: string; credentialRef: string; actorId: string; key: string; route: string; recordId?: string; body: unknown }): IdempotencyIdentity & { serviceKey: string } {
  const keyHash = sha256(input.key);
  return {
    tenantId: input.tenantId, companyId: input.companyId, credentialRef: input.credentialRef, actorId: input.actorId, keyHash,
    requestHash: sha256(`${input.route}\n${input.recordId ?? ''}\n${canonicalJson(input.body)}`),
    serviceKey: `api:${sha256(`${input.credentialRef}\n${keyHash}`)}`,
  };
}

type Row = Record<string, unknown>;
const rowsOf = async (tx: DatabaseTransaction, query: ReturnType<typeof sql>): Promise<Row[]> => (await tx.execute(query)).rows as Row[];

export class PostgresIdempotencyStore implements IdempotencyStore {
  private readonly purgedAt = new Map<string, number>();

  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope'>) {}

  begin(identity: IdempotencyIdentity, now: Date): Promise<IdempotencyStart> {
    const { tenantId, companyId, credentialRef, keyHash, requestHash } = identity;
    const lockedUntil = new Date(now.getTime() + IDEMPOTENCY_LOCK_MS).toISOString();
    return this.database.withTenantScope(identity, async (tx) => {
      const id = randomUUID();
      const [created] = await rowsOf(tx, sql`INSERT INTO public.public_api_idempotency_keys
          (id, tenant_id, company_id, credential_ref, key_hash, request_hash, status, attempt, locked_until, created_by)
        VALUES (${id}::uuid, ${tenantId}, ${companyId}, ${credentialRef}, ${keyHash}, ${requestHash}, 'em_andamento', 1, ${lockedUntil}::timestamptz, ${identity.actorId})
        ON CONFLICT (tenant_id, company_id, credential_ref, key_hash) DO NOTHING RETURNING id::text AS id`);
      if (created) {
        await this.purge(tx, identity, now);
        return { state: 'seguir', id, attempt: 1 };
      }
      const [row] = await rowsOf(tx, sql`SELECT id::text AS id, request_hash, status, attempt, locked_until, response_status, resource_id::text AS resource_id
        FROM public.public_api_idempotency_keys WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND credential_ref = ${credentialRef} AND key_hash = ${keyHash} FOR UPDATE`);
      // Apagada pela limpeza entre as duas linhas: a próxima tentativa cria de novo.
      if (!row) return { state: 'em_andamento', retryAfterSeconds: 1 };
      const next = decide({
        requestHash: String(row.request_hash), status: row.status as StoredStatus, attempt: Number(row.attempt), lockedUntil: new Date(String(row.locked_until)),
        responseStatus: Number(row.response_status), resourceId: String(row.resource_id),
      }, requestHash, now);
      if (next !== 'retomar') return next;
      const attempt = Number(row.attempt) + 1;
      await tx.execute(sql`UPDATE public.public_api_idempotency_keys SET status = 'em_andamento', attempt = ${attempt}, locked_until = ${lockedUntil}::timestamptz, request_hash = ${requestHash}
        WHERE tenant_id = ${tenantId} AND company_id = ${companyId} AND id = ${String(row.id)}::uuid`);
      return { state: 'seguir', id: String(row.id), attempt };
    });
  }

  complete(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, result: { resourceId: string; responseStatus: number }): Promise<boolean> {
    return this.database.withTenantScope(identity, async (tx) => (await rowsOf(tx, sql`UPDATE public.public_api_idempotency_keys
      SET status = 'concluida', response_status = ${result.responseStatus}, resource_id = ${result.resourceId}::uuid
      WHERE tenant_id = ${identity.tenantId} AND company_id = ${identity.companyId} AND id = ${turn.id}::uuid AND attempt = ${turn.attempt} AND status = 'em_andamento' RETURNING id`)).length === 1);
  }

  async release(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, mode: 'corrigir' | 'repetir', now: Date): Promise<void> {
    await this.database.withTenantScope(identity, (tx) => tx.execute(sql`UPDATE public.public_api_idempotency_keys
      SET status = ${mode === 'corrigir' ? 'liberada' : 'em_andamento'}, locked_until = ${now.toISOString()}::timestamptz
      WHERE tenant_id = ${identity.tenantId} AND company_id = ${identity.companyId} AND id = ${turn.id}::uuid AND attempt = ${turn.attempt} AND status = 'em_andamento'`));
  }

  /** Linhas com mais de 30 dias saem aos poucos, no máximo uma vez por hora por empresa em cada processo. */
  private async purge(tx: DatabaseTransaction, { tenantId, companyId }: IdempotencyIdentity, now: Date): Promise<void> {
    if (now.getTime() - (this.purgedAt.get(companyId) ?? 0) < PURGE_INTERVAL_MS) return;
    this.purgedAt.set(companyId, now.getTime());
    await tx.execute(sql`SELECT dz23_private.public_api_purge_idempotency(${tenantId}, ${companyId}, ${PURGE_BATCH})`);
  }
}

type StoredStatus = 'em_andamento' | 'concluida' | 'liberada';
interface Stored { requestHash: string; status: StoredStatus; attempt: number; lockedUntil: Date; responseStatus: number; resourceId: string }

function decide(row: Stored, requestHash: string, now: Date): IdempotencyStart | 'retomar' {
  if (row.status === 'liberada') return 'retomar';
  if (row.requestHash !== requestHash) return { state: 'outro_pedido' };
  if (row.status === 'concluida') return { state: 'repetida', resourceId: row.resourceId, responseStatus: row.responseStatus };
  const left = row.lockedUntil.getTime() - now.getTime();
  return left > 0 ? { state: 'em_andamento', retryAfterSeconds: Math.min(5, Math.ceil(left / 1000)) } : 'retomar';
}

/** A mesma regra em memória, para o app de teste. Nunca em produção (ver `plugins/public-api-v1.ts`). */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  readonly rows = new Map<string, Stored & { id: string }>();

  async begin(identity: IdempotencyIdentity, now: Date): Promise<IdempotencyStart> {
    const name = nameOf(identity);
    const row = this.rows.get(name);
    const next = row ? decide(row, identity.requestHash, now) : 'retomar';
    if (next !== 'retomar') return next;
    const turn = { id: row?.id ?? randomUUID(), attempt: (row?.attempt ?? 0) + 1 };
    this.rows.set(name, { ...turn, requestHash: identity.requestHash, status: 'em_andamento', lockedUntil: new Date(now.getTime() + IDEMPOTENCY_LOCK_MS), responseStatus: 0, resourceId: '' });
    return { state: 'seguir', ...turn };
  }

  async complete(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, result: { resourceId: string; responseStatus: number }): Promise<boolean> {
    const row = this.rows.get(nameOf(identity));
    if (!row || row.attempt !== turn.attempt || row.status !== 'em_andamento') return false;
    Object.assign(row, result, { status: 'concluida' });
    return true;
  }

  async release(identity: IdempotencyIdentity, turn: { id: string; attempt: number }, mode: 'corrigir' | 'repetir', now: Date): Promise<void> {
    const row = this.rows.get(nameOf(identity));
    if (row && row.attempt === turn.attempt && row.status === 'em_andamento') Object.assign(row, { status: mode === 'corrigir' ? 'liberada' : 'em_andamento', lockedUntil: now });
  }
}

const nameOf = ({ tenantId, companyId, credentialRef, keyHash }: IdempotencyIdentity): string => [tenantId, companyId, credentialRef, keyHash].join('|');

export type IdempotentOutcome = { id: string; replayed: false } | { id: string; replayed: true; responseStatus: number };

/** Roda `work` uma vez por `Idempotency-Key`. `work` devolve o id do registro gravado. */
export async function runIdempotent(store: IdempotencyStore, identity: IdempotencyIdentity, status: number, now: () => Date, work: () => Promise<string>, onIssue: (error: unknown) => void): Promise<IdempotentOutcome> {
  const start = await store.begin(identity, now());
  if (start.state === 'outro_pedido') throw new PublicApiError('PUBLIC_API_IDEMPOTENCY_KEY_REUSED');
  if (start.state === 'em_andamento') throw new PublicApiError('PUBLIC_API_IDEMPOTENCY_IN_PROGRESS', { retryAfterSeconds: start.retryAfterSeconds });
  if (start.state === 'repetida') return { id: start.resourceId, replayed: true, responseStatus: start.responseStatus };
  let id: string;
  try {
    id = await work();
  } catch (error) {
    const code = (error as { statusCode?: unknown; name?: unknown } | null) ?? {};
    const refused = (typeof code.statusCode === 'number' && code.statusCode < 500) || code.name === 'ZodError';
    // Se nem isto der para gravar, a trava vence sozinha em 1 minuto; o erro que vai para quem chamou é o primeiro.
    await store.release(identity, start, refused ? 'corrigir' : 'repetir', now()).catch(onIssue);
    throw error;
  }
  // O registro já existe: falhar aqui não pode virar erro. A trava vence e a repetição acha o mesmo registro pela chave do serviço.
  await store.complete(identity, start, { resourceId: id, responseStatus: status }).catch(onIssue);
  return { id, replayed: false };
}
