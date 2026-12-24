/**
 * F7-A5: guarda do servidor OAuth — a porta e o Postgres.
 *
 * Antes de saber a empresa, código e token são achados só pelo SHA-256 (`dz23.oauth_code_hash` / `dz23.oauth_token_hash`,
 * o mesmo padrão de `dz23.developer_api_key_digest`): a política mostra a linha daquele resumo e nenhuma outra. Essa leitura
 * só localiza; toda decisão acontece em `withFamily`, na transação da empresa e com a autorização TRAVADA (`FOR UPDATE`).
 * Uma trava por família põe em fila a troca do código, a renovação e a revogação: duas trocas ao mesmo tempo não passam
 * juntas e nenhum token nasce depois de a família cair.
 */
import { sql, type SQL } from 'drizzle-orm';

import { isPublicScope } from '../../../shared/src/public-scopes.js';
import { insertConnection, isConnectionPaused, type NewConnection } from '../connection-permissions/index.js';
import { scopeDenial } from './scope-situation.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { OAuthDenial, ScopeSituation } from './scope-situation.js';
import type {
  OAuthAuditEvent,
  OAuthClientRecord,
  OAuthCodeRecord,
  OAuthGrantRecord,
  OAuthRevocationReason,
  OAuthScope,
  OAuthTokenRecord,
} from './types.js';

export interface OAuthGrantSummary {
  grant: OAuthGrantRecord;
  clientName: string;
}

/** O que se pode fazer com a família travada. */
export interface OAuthFamily {
  readonly grant: OAuthGrantRecord;
  readonly client: OAuthClientRecord;
  /** A pessoa da autorização ainda tem vínculo ativo, com a conta e a empresa em uso? Lido na transação, na hora. */
  personActive(): Promise<boolean>;
  /** Por que a autorização não pode ser usada agora; `null` = pode. Quem saiu da empresa vem antes da situação dela. */
  denial(): Promise<OAuthDenial | null>;
  /** Motivo do último registro da trilha desta autorização, se ele foi uma recusa. */
  lastRefusal(): Promise<string | null>;
  code(codeHash: string): Promise<OAuthCodeRecord | undefined>;
  token(tokenHash: string): Promise<OAuthTokenRecord | undefined>;
  markCodeUsed(codeId: string, at: Date): Promise<void>;
  markRefreshUsed(tokenId: string, at: Date): Promise<void>;
  /** Revoga os tokens de acesso ainda de pé (a renovação troca os dois). */
  revokeAccessTokens(at: Date, reason: OAuthRevocationReason): Promise<void>;
  revokeToken(tokenId: string, at: Date, reason: OAuthRevocationReason): Promise<void>;
  insertToken(token: OAuthTokenRecord): Promise<void>;
  touch(at: Date): Promise<void>;
  /** Derruba a autorização e todos os tokens dela. */
  revoke(at: Date, reason: OAuthRevocationReason): Promise<void>;
  audit(event: OAuthAuditEvent): Promise<void>;
}

export interface OAuthRepository {
  findClient(scope: OAuthScope, clientId: string): Promise<OAuthClientRecord | undefined>;
  createClient(client: OAuthClientRecord, event: OAuthAuditEvent): Promise<void>;
  /**
   * Desativa e derruba as autorizações de pé, tudo na mesma transação: se o processo cair no meio, nada mudou e a pessoa tenta
   * de novo; nunca fica um aplicativo "desativado" com acesso valendo. `false` = não existe nesta empresa.
   */
  disableClient(scope: OAuthScope, id: string, input: {
    at: Date; actorId: string; event: (client: OAuthClientRecord) => OAuthAuditEvent; revoke: (family: OAuthFamily) => Promise<void>;
  }): Promise<boolean>;
  /**
   * Grava o aplicativo (CIMD: cria ou atualiza), a autorização, o código, o evento e o que a conexão pode (F7-K2), tudo junto ou nada.
   * `false` = aplicativo desativado.
   */
  authorize(input: {
    client: OAuthClientRecord; grant: OAuthGrantRecord; code: OAuthCodeRecord; event: OAuthAuditEvent;
    connection?: { record: NewConnection; audit: (transaction?: DatabaseTransaction) => Promise<void> } | undefined;
  }): Promise<boolean>;
  /** A pessoa ou quem administra pausou esta conexão? Lido a cada chamada, de aplicativo e de chave de API. */
  connectionPaused(scope: OAuthScope, connectionId: string): Promise<boolean>;
  findCode(codeHash: string): Promise<OAuthCodeRecord | undefined>;
  findToken(tokenHash: string): Promise<OAuthTokenRecord | undefined>;
  listGrants(scope: OAuthScope, userId?: string): Promise<OAuthGrantSummary[]>;
  /** A conta e a empresa existem e estão em uso? Conferido a cada chamada do aplicativo. */
  scopeActive(scope: OAuthScope): Promise<boolean>;
  /** Por que a conta ou a empresa não aceita aplicativos agora; `null` = aceita. */
  scopeDenial(scope: OAuthScope): Promise<OAuthDenial | null>;
  /** `undefined` = a autorização não existe nesta empresa. Erro em `work` desfaz tudo. */
  withFamily<T>(scope: OAuthScope, grantId: string, work: (family: OAuthFamily) => Promise<T>): Promise<T | undefined>;
}

type Row = Record<string, unknown>;

const CLIENT = sql.raw('id::text AS id, tenant_id, company_id, kind, client_id, name, redirect_uris, secret_hash, refresh_allowed, disabled_at, created_by, created_at');
const GRANT = sql.raw('id::text AS id, tenant_id, company_id, user_id, client_ref::text AS client_ref, client_id, scopes, resource, refresh_allowed, created_at, last_used_at, revoked_at');
const CODE = sql.raw('id::text AS id, tenant_id, company_id, grant_id::text AS grant_id, code_hash, code_challenge, redirect_uri, expires_at, used_at, created_at');
const TOKEN = sql.raw('id::text AS id, tenant_id, company_id, family_id::text AS family_id, kind, token_hash, user_id, client_id, scopes, resource, expires_at, used_at, revoked_at, created_at');

const inScope = (scope: OAuthScope) => sql`tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}`;
const iso = (value: Date) => value.toISOString();

/** A situação das duas linhas; sem a linha vem nulo, e a regra (`scopeDenial`) recusa. */
const situationOf = (scope: OAuthScope) => sql`(SELECT status FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId}) AS company_status,
  (SELECT status FROM public.tenants WHERE id::text = ${scope.tenantId}) AS account_status`;
const toSituation = (row: Row | undefined): ScopeSituation => ({
  company: typeof row?.company_status === 'string' ? row.company_status : undefined, account: typeof row?.account_status === 'string' ? row.account_status : undefined,
});

export class PostgresOAuthRepository implements OAuthRepository {
  constructor(private readonly database: Pick<DatabaseService, 'withTenantScope' | 'withRlsContext'>) {}

  findClient(scope: OAuthScope, clientId: string): Promise<OAuthClientRecord | undefined> {
    return this.database.withTenantScope(scope, async (tx) => {
      const row = await first(tx, sql`SELECT ${CLIENT} FROM public.oauth_clients WHERE ${inScope(scope)} AND client_id = ${clientId}`);
      return row && toClient(row);
    });
  }

  async createClient(client: OAuthClientRecord, event: OAuthAuditEvent): Promise<void> {
    await this.database.withTenantScope(client, async (tx) => {
      await tx.execute(insertClient(client));
      await insertEvent(tx, event);
    });
  }

  disableClient(scope: OAuthScope, id: string, input: Parameters<OAuthRepository['disableClient']>[2]): Promise<boolean> {
    return this.database.withTenantScope(scope, async (tx) => {
      const row = await first(tx, sql`UPDATE public.oauth_clients SET disabled_at = COALESCE(disabled_at, ${iso(input.at)}::timestamptz), updated_at = ${iso(input.at)}, updated_by = ${input.actorId}
        WHERE ${inScope(scope)} AND id = ${id}::uuid RETURNING ${CLIENT}`);
      if (!row) return false;
      const client = toClient(row);
      await insertEvent(tx, input.event(client));
      // A linha do aplicativo já está travada: nenhuma autorização nova nasce. A troca ou renovação em andamento termina antes e cai aqui.
      for (const grant of await rows(tx, sql`SELECT ${GRANT} FROM public.oauth_grants WHERE ${inScope(scope)} AND client_ref = ${id}::uuid AND revoked_at IS NULL ORDER BY id FOR UPDATE`)) {
        await input.revoke(new PostgresFamily(tx, toGrant(grant), client));
      }
      return true;
    });
  }

  authorize(input: Parameters<OAuthRepository['authorize']>[0]): Promise<boolean> {
    const { client, grant, code, event, connection } = input;
    return this.database.withTenantScope(client, async (tx) => {
      // CIMD: o aplicativo é o endereço; o nome e os retornos são os do documento de agora. Quem foi desativado continua.
      const row = client.kind === 'cimd'
        ? await first(tx, sql`${insertClient(client)} ON CONFLICT (tenant_id, company_id, client_id) DO UPDATE
            SET name = EXCLUDED.name, redirect_uris = EXCLUDED.redirect_uris, refresh_allowed = EXCLUDED.refresh_allowed, updated_at = EXCLUDED.created_at, updated_by = EXCLUDED.created_by
            RETURNING ${CLIENT}`)
        : await first(tx, sql`SELECT ${CLIENT} FROM public.oauth_clients WHERE ${inScope(client)} AND id = ${client.id}::uuid FOR UPDATE`);
      if (!row || row.disabled_at) return false;
      await tx.execute(sql`INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_at, created_by)
        VALUES (${grant.id}, ${grant.tenantId}, ${grant.companyId}, ${grant.userId}, ${String(row.id)}, ${grant.clientId}, ${JSON.stringify(grant.scopes)}::jsonb, ${grant.resource},
          ${grant.refreshAllowed}, ${iso(grant.createdAt)}, ${grant.userId})`);
      await tx.execute(sql`INSERT INTO public.oauth_codes (id, tenant_id, company_id, grant_id, code_hash, code_challenge, redirect_uri, expires_at, created_at, created_by)
        VALUES (${code.id}, ${code.tenantId}, ${code.companyId}, ${code.grantId}, ${code.codeHash}, ${code.codeChallenge}, ${code.redirectUri}, ${iso(code.expiresAt)},
          ${iso(code.createdAt)}, ${grant.userId})`);
      await insertEvent(tx, event);
      if (connection) {
        await insertConnection(tx, connection.record, grant.userId);
        await connection.audit(tx);
      }
      return true;
    });
  }

  connectionPaused(scope: OAuthScope, connectionId: string): Promise<boolean> {
    return this.database.withTenantScope(scope, (tx) => isConnectionPaused(tx, scope, connectionId));
  }

  findCode(codeHash: string): Promise<OAuthCodeRecord | undefined> {
    const context: { keys: Record<string, string> } = { keys: { 'dz23.oauth_code_hash': codeHash } };
    return this.database.withRlsContext(context, async (tx) => {
      const row = await first(tx, sql`SELECT ${CODE} FROM public.oauth_codes WHERE code_hash = ${codeHash}`);
      return row && toCode(row);
    });
  }

  findToken(tokenHash: string): Promise<OAuthTokenRecord | undefined> {
    const context: { keys: Record<string, string> } = { keys: { 'dz23.oauth_token_hash': tokenHash } };
    return this.database.withRlsContext(context, async (tx) => {
      const row = await first(tx, sql`SELECT ${TOKEN} FROM public.oauth_tokens WHERE token_hash = ${tokenHash}`);
      return row && toToken(row);
    });
  }

  listGrants(scope: OAuthScope, userId?: string): Promise<OAuthGrantSummary[]> {
    return this.database.withTenantScope(scope, async (tx) => {
      const found = await rows(tx, sql`SELECT ${GRANT}, (SELECT c.name FROM public.oauth_clients c
          WHERE c.tenant_id = oauth_grants.tenant_id AND c.company_id = oauth_grants.company_id AND c.id = oauth_grants.client_ref) AS client_name
        FROM public.oauth_grants WHERE ${inScope(scope)} AND revoked_at IS NULL AND last_used_at IS NOT NULL ${userId === undefined ? sql`` : sql`AND user_id = ${userId}`}
        ORDER BY last_used_at DESC, id LIMIT 200`);
      return found.map((row) => ({ grant: toGrant(row), clientName: String(row.client_name) }));
    });
  }

  async scopeActive(scope: OAuthScope): Promise<boolean> {
    return await this.scopeDenial(scope) === null;
  }

  scopeDenial(scope: OAuthScope): Promise<OAuthDenial | null> {
    return this.database.withTenantScope(scope, async (tx) => scopeDenial(toSituation(await first(tx, sql`SELECT ${situationOf(scope)}`))));
  }

  withFamily<T>(scope: OAuthScope, grantId: string, work: (family: OAuthFamily) => Promise<T>): Promise<T | undefined> {
    return this.database.withTenantScope(scope, async (tx) => {
      const grantRow = await first(tx, sql`SELECT ${GRANT} FROM public.oauth_grants WHERE ${inScope(scope)} AND id = ${grantId}::uuid FOR UPDATE`);
      if (!grantRow) return undefined;
      const grant = toGrant(grantRow);
      const clientRow = await first(tx, sql`SELECT ${CLIENT} FROM public.oauth_clients WHERE ${inScope(scope)} AND id = ${grant.clientRef}::uuid`);
      if (!clientRow) return undefined;
      return work(new PostgresFamily(tx, grant, toClient(clientRow)));
    });
  }
}

class PostgresFamily implements OAuthFamily {
  constructor(private readonly tx: DatabaseTransaction, readonly grant: OAuthGrantRecord, readonly client: OAuthClientRecord) {}

  private get tokens(): SQL {
    return sql`${inScope(this.grant)} AND family_id = ${this.grant.id}::uuid`;
  }

  /** A mesma regra do acesso: os dois vínculos ativos, com a conta e a empresa em uso. */
  async personActive(): Promise<boolean> {
    return await this.denial() === null;
  }

  async denial(): Promise<OAuthDenial | null> {
    const row = await first(this.tx, sql`SELECT EXISTS (SELECT 1 FROM public.company_memberships AS company
        JOIN public.tenant_memberships AS account ON account.tenant_id = company.tenant_id AND account.user_id = company.user_id AND account.status = 'active'
        WHERE company.tenant_id = ${this.grant.tenantId} AND company.company_id = ${this.grant.companyId} AND company.user_id = ${this.grant.userId} AND company.status = 'active') AS member,
      ${situationOf(this.grant)}`);
    return row?.member === true ? scopeDenial(toSituation(row)) : { ends: true, reason: 'pessoa_sem_acesso' };
  }

  async lastRefusal(): Promise<string | null> {
    const row = await first(this.tx, sql`SELECT outcome, reason_code FROM public.oauth_audit_events WHERE ${inScope(this.grant)} AND grant_id = ${this.grant.id}::uuid ORDER BY created_at DESC, id DESC LIMIT 1`);
    return row?.outcome === 'recusado' ? String(row.reason_code) : null;
  }

  async code(codeHash: string): Promise<OAuthCodeRecord | undefined> {
    const row = await first(this.tx, sql`SELECT ${CODE} FROM public.oauth_codes WHERE ${inScope(this.grant)} AND grant_id = ${this.grant.id}::uuid AND code_hash = ${codeHash}`);
    return row && toCode(row);
  }

  async token(tokenHash: string): Promise<OAuthTokenRecord | undefined> {
    const row = await first(this.tx, sql`SELECT ${TOKEN} FROM public.oauth_tokens WHERE ${this.tokens} AND token_hash = ${tokenHash}`);
    return row && toToken(row);
  }

  async markCodeUsed(codeId: string, at: Date): Promise<void> {
    await one(this.tx, sql`UPDATE public.oauth_codes SET used_at = ${iso(at)} WHERE ${inScope(this.grant)} AND id = ${codeId}::uuid AND used_at IS NULL RETURNING id`);
  }

  async markRefreshUsed(tokenId: string, at: Date): Promise<void> {
    await one(this.tx, sql`UPDATE public.oauth_tokens SET used_at = ${iso(at)} WHERE ${this.tokens} AND id = ${tokenId}::uuid AND kind = 'renovacao' AND used_at IS NULL AND revoked_at IS NULL RETURNING id`);
  }

  async revokeAccessTokens(at: Date, reason: OAuthRevocationReason): Promise<void> {
    await this.tx.execute(sql`UPDATE public.oauth_tokens SET revoked_at = ${iso(at)}, revoked_reason = ${reason} WHERE ${this.tokens} AND kind = 'acesso' AND revoked_at IS NULL`);
  }

  async revokeToken(tokenId: string, at: Date, reason: OAuthRevocationReason): Promise<void> {
    await this.tx.execute(sql`UPDATE public.oauth_tokens SET revoked_at = ${iso(at)}, revoked_reason = ${reason} WHERE ${this.tokens} AND id = ${tokenId}::uuid AND revoked_at IS NULL`);
  }

  async insertToken(token: OAuthTokenRecord): Promise<void> {
    await this.tx.execute(sql`INSERT INTO public.oauth_tokens (id, tenant_id, company_id, family_id, kind, token_hash, user_id, client_id, scopes, resource, expires_at, created_at, created_by)
      VALUES (${token.id}, ${token.tenantId}, ${token.companyId}, ${token.familyId}, ${token.kind}, ${token.tokenHash}, ${token.userId}, ${token.clientId},
        ${JSON.stringify(token.scopes)}::jsonb, ${token.resource}, ${iso(token.expiresAt)}, ${iso(token.createdAt)}, ${token.userId})`);
  }

  async touch(at: Date): Promise<void> {
    await this.tx.execute(sql`UPDATE public.oauth_grants SET last_used_at = ${iso(at)} WHERE ${inScope(this.grant)} AND id = ${this.grant.id}::uuid`);
  }

  async revoke(at: Date, reason: OAuthRevocationReason): Promise<void> {
    await this.tx.execute(sql`UPDATE public.oauth_grants SET revoked_at = ${iso(at)}, revoked_reason = ${reason} WHERE ${inScope(this.grant)} AND id = ${this.grant.id}::uuid AND revoked_at IS NULL`);
    await this.tx.execute(sql`UPDATE public.oauth_tokens SET revoked_at = ${iso(at)}, revoked_reason = ${reason} WHERE ${this.tokens} AND revoked_at IS NULL`);
  }

  audit(event: OAuthAuditEvent): Promise<void> {
    return insertEvent(this.tx, event);
  }
}

function insertClient(client: OAuthClientRecord): SQL {
  return sql`INSERT INTO public.oauth_clients (id, tenant_id, company_id, kind, client_id, name, redirect_uris, secret_hash, refresh_allowed, created_at, created_by)
    VALUES (${client.id}, ${client.tenantId}, ${client.companyId}, ${client.kind}, ${client.clientId}, ${client.name}, ${JSON.stringify(client.redirectUris)}::jsonb, ${client.secretHash},
      ${client.refreshAllowed}, ${iso(client.createdAt)}, ${client.createdBy})`;
}

async function insertEvent(tx: DatabaseTransaction, event: OAuthAuditEvent): Promise<void> {
  await tx.execute(sql`INSERT INTO public.oauth_audit_events (id, tenant_id, company_id, action, outcome, reason_code, grant_id, client_id, user_id, request_id, created_at, created_by)
    VALUES (${event.id}, ${event.tenantId}, ${event.companyId}, ${event.action}, ${event.outcome}, ${event.reasonCode}, ${event.grantId}, ${event.clientId}, ${event.userId}, ${event.requestId},
      ${iso(event.occurredAt)}, ${event.userId})`);
}

async function rows(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)).rows as Row[];
}

async function first(tx: DatabaseTransaction, query: SQL): Promise<Row | undefined> {
  return (await rows(tx, query))[0];
}

/** Marca de uso único: com a família travada, não mudar exatamente uma linha é defeito e desfaz a transação. */
async function one(tx: DatabaseTransaction, query: SQL): Promise<void> {
  if ((await rows(tx, query)).length !== 1) throw new Error('OAUTH_STATE_CONFLICT');
}

const date = (value: unknown): Date => (value instanceof Date ? value : new Date(String(value)));
const optionalDate = (value: unknown): Date | null => (value === null || value === undefined ? null : date(value));
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

function toClient(row: Row): OAuthClientRecord {
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), kind: row.kind === 'cimd' ? 'cimd' : 'cadastrado',
    clientId: String(row.client_id), name: String(row.name), redirectUris: strings(row.redirect_uris), secretHash: row.secret_hash === null ? null : String(row.secret_hash),
    refreshAllowed: row.refresh_allowed === true, disabledAt: optionalDate(row.disabled_at), createdBy: String(row.created_by), createdAt: date(row.created_at),
  };
}

function toGrant(row: Row): OAuthGrantRecord {
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), userId: String(row.user_id), clientRef: String(row.client_ref), clientId: String(row.client_id),
    scopes: strings(row.scopes).filter(isPublicScope), resource: String(row.resource), refreshAllowed: row.refresh_allowed === true, createdAt: date(row.created_at),
    lastUsedAt: optionalDate(row.last_used_at), revokedAt: optionalDate(row.revoked_at),
  };
}

function toCode(row: Row): OAuthCodeRecord {
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), grantId: String(row.grant_id), codeHash: String(row.code_hash),
    codeChallenge: String(row.code_challenge), redirectUri: String(row.redirect_uri), expiresAt: date(row.expires_at), usedAt: optionalDate(row.used_at), createdAt: date(row.created_at),
  };
}

function toToken(row: Row): OAuthTokenRecord {
  return {
    id: String(row.id), tenantId: String(row.tenant_id), companyId: String(row.company_id), familyId: String(row.family_id), kind: row.kind === 'renovacao' ? 'renovacao' : 'acesso',
    tokenHash: String(row.token_hash), userId: String(row.user_id), clientId: String(row.client_id), scopes: strings(row.scopes).filter(isPublicScope), resource: String(row.resource),
    expiresAt: date(row.expires_at), usedAt: optionalDate(row.used_at), revokedAt: optionalDate(row.revoked_at), createdAt: date(row.created_at),
  };
}
