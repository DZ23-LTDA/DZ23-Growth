import { createDatabaseClient } from './connection/client.js';
import { checkDatabaseHealth } from './health/database-health.js';
import { HELD_IDLE_MS, releaseHeld, whileHeld } from './held-connection.js';
import { HoldSlots } from './hold-slots.js';
import { createDatabasePoolConfig } from './pool/pool.config.js';
import { DatabasePoolManager } from './pool/pool.manager.js';
import { TransactionManager } from './transaction/transaction.manager.js';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';

import type { PoolClient } from 'pg';
import type { ConfigService } from '../config/config.service.js';
import type { DatabaseClient, DatabaseTransaction } from './connection/client.js';
import type { WhileLocked } from './held-connection.js';
import type { DatabaseHealthStatus } from './health/database-health.js';

export type DatabaseRetryConfig = {
  attempts: number;
  backoffMs: number;
};

export type DatabaseTenantScope = {
  tenantId: string;
  companyId: string;
  /** Quem grava. O banco o confere onde o autor do registro precisa ser quem está na sessão. */
  actorId?: string;
  businessUnitId?: string;
  businessUnitIds?: string[];
};

export type DatabaseSessionScope = {
  sessionId?: string;
  userId?: string;
  tenantId?: string;
};

export type DatabaseAuthSessionAuditScope = {
  sessionId?: string;
  userId?: string;
  tenantId?: string;
};

/**
 * F0-C4b item 8: chaves de busca pré-inquilino aceitas por withRlsContext — LISTA FECHADA.
 * O escopo de inquilino/empresa/unidade vem só de withTenantScope/withTenantCompanyScope, o de
 * sessão/credencial dos métodos próprios e o de plataforma só de withPlatformScope.
 */
export const RLS_LOOKUP_KEYS = [
  'dz23.channel_route_provider',
  'dz23.channel_route_key',
  'dz23.developer_api_key_digest',
  'dz23.document_share_token_hash',
  'dz23.external_grant_token_hash',
  'dz23.external_session_token_hash',
  'dz23.integration_connection_id',
  'dz23.privacy_user_id',
  'dz23.sofia_message_id',
  'dz23.stripe_subscription_id',
  'dz23.checkout_session_id',
  'dz23.trial_claim_id',
  'dz23.trial_document_hmac',
  'dz23.trial_domain_hmac',
  'dz23.trial_email_hmac',
  'dz23.trial_origin_hmac',
] as const;

export type RlsLookupKey = (typeof RLS_LOOKUP_KEYS)[number];

const rlsLookupKeys = new Set<string>(RLS_LOOKUP_KEYS);

/** Quantas ações externas esperam ao mesmo tempo com uma trava na mão, por processo. Por empresa, `HoldSlots`. */
const HOLD_POOL_MAX = 8;

/** Pede a trava consultiva que continua valendo DEPOIS do COMMIT, até a ação terminar. */
export type HoldLock = (key: string, mode: 'shared' | 'exclusive') => Promise<void>;

export class DatabaseService {
  private readonly startedAt = Date.now();
  private readonly poolManager: DatabasePoolManager;
  private readonly schedulerPoolManager: DatabasePoolManager | null;
  /** Conexões que só seguram uma trava depois do COMMIT (`withTenantScopeThen`): separadas, para não esgotar o pool de quem trabalha. */
  private readonly holdPoolManager: DatabasePoolManager;
  private readonly holdSlots = new HoldSlots();
  private client: DatabaseClient | null = null;
  private schedulerClient: DatabaseClient | null = null;

  constructor(private readonly config: ConfigService) {
    this.poolManager = new DatabasePoolManager(createDatabasePoolConfig(config.env));
    this.holdPoolManager = new DatabasePoolManager({ ...createDatabasePoolConfig(config.env), min: 0, max: Math.min(HOLD_POOL_MAX, config.env.DATABASE_POOL_MAX) });
    const schedulerUrl = config.env.DATABASE_SCHEDULER_URL;
    this.schedulerPoolManager = schedulerUrl
      ? new DatabasePoolManager({
          ...createDatabasePoolConfig(config.env),
          connectionString: schedulerUrl,
          min: 0,
          max: Math.min(2, config.env.DATABASE_POOL_MAX),
        })
      : null;
  }

  open(): DatabaseClient {
    if (!this.client) {
      this.client = createDatabaseClient(this.poolManager);
    }

    return this.client;
  }

  getClient(): DatabaseClient {
    return this.open();
  }

  /** Tamanho máximo do pool principal (F0-D6d: o portão das travas de limite fica abaixo dele). */
  poolMax(): number {
    return this.config.env.DATABASE_POOL_MAX;
  }

  getSchedulerClient(): DatabaseClient {
    if (!this.schedulerPoolManager) {
      throw new Error('DATABASE_SCHEDULER_URL_REQUIRED');
    }
    if (!this.schedulerClient) {
      this.schedulerClient = createDatabaseClient(this.schedulerPoolManager);
    }
    return this.schedulerClient;
  }

  transactions(): TransactionManager {
    return new TransactionManager(this.getClient());
  }

  async withTenantScope<T>(
    scope: DatabaseTenantScope,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const tenantId = scope.tenantId.trim();
    const companyId = scope.companyId.trim();
    const businessUnitIds = [...new Set(
      scope.businessUnitIds
        ?? (scope.businessUnitId ? [scope.businessUnitId] : []),
    )]
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (!tenantId || !companyId) {
      throw new Error('DATABASE_TENANT_SCOPE_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT
          set_config('dz23.tenant_id', ${tenantId}, true),
          set_config('dz23.company_id', ${companyId}, true),
          set_config('dz23.business_unit_ids', ${businessUnitIds.join(',')}, true),
          set_config('dz23.actor_id', ${scope.actorId?.trim() ?? ''}, true)
      `);
      return handler(transaction);
    });
  }

  /**
   * Decide numa transação e age DEPOIS dela: nenhum terceiro (provedor, armazenamento, e-mail) é chamado com transação aberta.
   *
   * O que a decisão precisa que continue verdade até a ação acabar (ninguém registrar um processo, ninguém pedir a mesma consulta paga) ela
   * segura com `hold`: trava consultiva da conexão, que vale depois do COMMIT e cai sozinha se o processo morrer ou a máquina congelar
   * (held-connection.ts). O que não tem volta, `act` faz dentro de `whileLocked`. `act` grava o resultado em transações próprias e não pode pedir, de outra conexão, uma trava que dependa desta.
   */
  async withTenantScopeThen<C, T>(
    scope: { tenantId: string; companyId?: string | undefined },
    decide: (transaction: DatabaseTransaction, hold: HoldLock) => Promise<C>,
    act: (decision: C, whileLocked: WhileLocked) => Promise<T>,
  ): Promise<T> {
    const tenantId = scope.tenantId.trim();
    const companyId = scope.companyId?.trim() ?? '';
    if (!tenantId || (scope.companyId !== undefined && !companyId)) throw new Error('DATABASE_TENANT_SCOPE_REQUIRED');
    const release = await this.holdSlots.take(`${tenantId}\u0000${companyId}`);
    let connection: PoolClient | undefined;
    try {
      connection = await this.holdPoolManager.getPool().connect();
      const decision = await drizzle(connection).transaction(async (transaction) => {
        await transaction.execute(sql`
          SELECT
            set_config('dz23.tenant_id', ${tenantId}, true),
            set_config('dz23.company_id', ${companyId}, true),
            set_config('dz23.business_unit_ids', '', true),
            set_config('idle_session_timeout', ${String(HELD_IDLE_MS)}, false)
        `);
        return decide(transaction as unknown as DatabaseTransaction, async (key, mode) => {
          await transaction.execute(mode === 'shared'
            ? sql`SELECT pg_catalog.pg_advisory_lock_shared(pg_catalog.hashtextextended(${key}, 0))`
            : sql`SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended(${key}, 0))`);
        });
      });
      return await whileHeld(connection, (whileLocked) => act(decision, whileLocked));
    } finally {
      if (connection) await releaseHeld(connection);
      release();
    }
  }

  /**
   * Um de cada vez, entre processos, SEM transação aberta: a trava é da conexão, pedida fora de transação. `work` lê e grava pelas transações
   * dele, e pode falar com um terceiro no meio. Se o processo ou a conexão cai, ou a máquina congela, o banco solta a trava
   * (held-connection.ts) e outro entra, às vezes com este `work` ainda em curso: o que não pode acontecer duas vezes, `work` garante no banco.
   * Quem chama limita quantas destas ficam abertas (cada uma ocupa uma conexão do pool).
   */
  async withSessionLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const connection = await this.poolManager.getPool().connect();
    let held = false;
    try {
      await connection.query("SELECT pg_catalog.set_config('idle_session_timeout', $2, false), pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))", [key, String(HELD_IDLE_MS)]);
      held = true;
      return await whileHeld(connection, work);
    } finally {
      await releaseHeld(connection, held);
    }
  }

  async withTenantReadScope<T>(
    tenantId: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const normalizedTenantId = tenantId.trim();
    if (!normalizedTenantId) {
      throw new Error('DATABASE_TENANT_SCOPE_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT
          set_config('dz23.tenant_id', ${normalizedTenantId}, true),
          set_config('dz23.company_id', '', true),
          set_config('dz23.business_unit_ids', '', true)
      `);
      return handler(transaction);
    });
  }

  /**
   * Escopo de inquilino com empresa opcional (F0-C4): com empresa, igual a withTenantScope;
   * sem empresa, a leitura do inquilino inteiro de withTenantReadScope (dz23.company_id = '').
   */
  async withTenantCompanyScope<T>(
    scope: { tenantId: string; companyId?: string | null | undefined },
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const companyId = scope.companyId?.trim();
    return companyId
      ? this.withTenantScope({ tenantId: scope.tenantId, companyId }, handler)
      : this.withTenantReadScope(scope.tenantId, handler);
  }

  /**
   * Contexto RLS por chave de busca (F0-C4): para caminhos que ainda não conhecem o inquilino
   * (webhook, link com token, callback OAuth), a política só mostra a linha cuja chave está na
   * transação. Com tenantId, soma o escopo de inquilino/empresa de withTenantCompanyScope.
   */
  async withRlsContext<T>(
    // F0-B7 (auditoria Qwen da C4b): as chaves são tipadas pela lista fechada; a checagem em
    // tempo de execução abaixo continua (defesa para chamada sem tipo).
    context: { tenantId?: string | undefined; companyId?: string | null | undefined; keys?: Partial<Record<RlsLookupKey, string>> },
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const keys = Object.entries(context.keys ?? {}) as Array<[string, string]>;
    for (const [name] of keys) {
      if (!rlsLookupKeys.has(name)) throw new Error('DATABASE_RLS_KEY_NOT_ALLOWED');
    }
    const run = async (transaction: DatabaseTransaction): Promise<T> => {
      for (const [name, value] of keys) {
        await transaction.execute(sql`SELECT set_config(${name}, ${value}, true)`);
      }
      return handler(transaction);
    };
    const tenantId = context.tenantId?.trim();
    return tenantId
      ? this.withTenantCompanyScope({ tenantId, companyId: context.companyId }, run)
      : this.getClient().transaction(run);
  }

  /**
   * F0-C4b item 11: escopo de plataforma (Admin Master). As funções SECURITY DEFINER de leitura
   * entre inquilinos recusam chamada sem dz23.platform_actor_id na transação; só o handler de
   * plataforma, depois de requirePermission('platform:read') e da autenticação forte, chama isto.
   */
  async withPlatformScope<T>(
    platformActorId: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const actorId = platformActorId.trim();
    if (!actorId) {
      throw new Error('DATABASE_PLATFORM_SCOPE_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`SELECT set_config('dz23.platform_actor_id', ${actorId}, true)`);
      return handler(transaction);
    });
  }

  async withLoginEmailHash<T>(
    emailHash: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const normalizedHash = emailHash.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/u.test(normalizedHash)) {
      throw new Error('DATABASE_LOGIN_EMAIL_HASH_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT set_config('dz23.login_email_hash', ${normalizedHash}, true)
      `);
      return handler(transaction);
    });
  }

  async withCredentialUserId<T>(
    userId: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const normalizedUserId = userId.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(normalizedUserId)) {
      throw new Error('DATABASE_CREDENTIAL_USER_ID_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT set_config('dz23.credential_user_id', ${normalizedUserId}, true)
      `);
      return handler(transaction);
    });
  }

  async withFederatedSubject<T>(
    subject: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const normalizedSubject = subject.trim();
    const hasControlCharacter = [...normalizedSubject].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    });
    if (!normalizedSubject || normalizedSubject.length > 255 || hasControlCharacter) {
      throw new Error('DATABASE_FEDERATED_SUBJECT_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT set_config('dz23.federated_subject', ${normalizedSubject}, true)
      `);
      return handler(transaction);
    });
  }

  async withWebhookEventId<T>(
    webhookEventId: string,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const normalizedEventId = webhookEventId.trim();
    if (!normalizedEventId || normalizedEventId.length > 255) {
      throw new Error('DATABASE_WEBHOOK_EVENT_ID_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT set_config('dz23.webhook_event_id', ${normalizedEventId}, true)
      `);
      return handler(transaction);
    });
  }

  async withSessionScope<T>(
    scope: DatabaseSessionScope,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const sessionId = scope.sessionId?.trim() ?? '';
    const userId = scope.userId?.trim() ?? '';
    const tenantId = scope.tenantId?.trim() ?? '';
    if (!sessionId && !userId) {
      throw new Error('DATABASE_SESSION_SCOPE_REQUIRED');
    }
    if (tenantId && !userId) {
      throw new Error('DATABASE_SESSION_USER_SCOPE_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT
          set_config('dz23.session_id', ${sessionId}, true),
          set_config('dz23.session_user_id', ${userId}, true),
          set_config('dz23.session_tenant_id', ${tenantId}, true)
      `);
      return handler(transaction);
    });
  }

  async withAuthSessionAuditScope<T>(
    scope: DatabaseAuthSessionAuditScope,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const sessionId = scope.sessionId?.trim() ?? '';
    const userId = scope.userId?.trim() ?? '';
    const tenantId = scope.tenantId?.trim() ?? '';
    if (!sessionId && !userId && !tenantId) {
      throw new Error('DATABASE_AUTH_SESSION_AUDIT_SCOPE_REQUIRED');
    }

    return this.getClient().transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT
          set_config('dz23.audit_session_id', ${sessionId}, true),
          set_config('dz23.audit_user_id', ${userId}, true),
          set_config('dz23.audit_tenant_id', ${tenantId}, true)
      `);
      return handler(transaction);
    });
  }

  /**
   * Cached for a second, and de-duplicated while in flight.
   *
   * Every repository factory calls this before handing back a repository, and
   * `checkDatabaseHealth` runs `select 1`. That meant an extra round trip in
   * front of every business operation in the product — four of them, in
   * sequence, on the authentication path that every authenticated request goes
   * through — to answer a question the following query answers by failing.
   *
   * A second of staleness cannot mislead anyone: a database that drops within
   * that window would have been reported as connected by the probe anyway, since
   * the probe ran before the query either way.
   */
  private healthCache?: { at: number; value: DatabaseHealthStatus };
  private healthInFlight: Promise<DatabaseHealthStatus> | undefined;
  private static readonly HEALTH_TTL_MS = 1_000;

  async health(): Promise<DatabaseHealthStatus> {
    const now = Date.now();
    const cached = this.healthCache;
    if (cached && now - cached.at < DatabaseService.HEALTH_TTL_MS) {
      return cached.value;
    }
    if (this.healthInFlight) {
      return this.healthInFlight;
    }

    this.healthInFlight = this.withRetry(async () => checkDatabaseHealth({
      client: this.getClient(),
      uptime: this.uptime(),
      pool: this.poolManager.metrics(),
    }))
      .then((value) => {
        this.healthCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => {
        this.healthInFlight = undefined;
      });

    return this.healthInFlight;
  }

  metrics(): DatabaseHealthStatus['pool'] & { uptime: number } {
    return {
      ...this.poolManager.metrics(),
      uptime: this.uptime(),
    };
  }

  async shutdown(): Promise<void> {
    await this.poolManager.close();
    await this.holdPoolManager.close();
    await this.schedulerPoolManager?.close();
    this.client = null;
    this.schedulerClient = null;
  }

  private uptime(): number {
    return Math.round((Date.now() - this.startedAt) / 1000);
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    const retry = this.retryConfig();
    let lastError: unknown;

    for (let attempt = 1; attempt <= retry.attempts; attempt += 1) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;

        if (attempt < retry.attempts) {
          await this.delay(retry.backoffMs * attempt);
        }
      }
    }

    throw lastError;
  }

  private retryConfig(): DatabaseRetryConfig {
    return {
      attempts: this.config.get('DATABASE_RETRY_ATTEMPTS'),
      backoffMs: this.config.get('DATABASE_RETRY_BACKOFF'),
    };
  }

  private async delay(ms: number): Promise<void> {
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  }
}
