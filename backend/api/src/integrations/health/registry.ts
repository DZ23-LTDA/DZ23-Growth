/**
 * F3-F1: registro de saúde dos provedores (Open Finance, Pix, parceiro, cartão, mensagens, índices do
 * BCB, Serasa e rotinas do financeiro) — o "cartão de saúde" da tela de integrações.
 *
 * Regras:
 *   - A verificação NUNCA gera custo nem lê dado de cliente (Serasa só pega o token OAuth; BCB lê o
 *     último IPCA publicado; Open Finance a rota pública; Pix só o token do PSP; parceiro o saldo da
 *     subconta; Stripe o GET da conta conectada; rotinas, o que o worker gravou). Sem credencial, não
 *     toca na rede.
 *   - Listar (`list`) nunca chama o provedor: mostra o último resultado guardado (memória por 5 min,
 *     depois o banco), ou "Ainda não verificado".
 *   - Verificar (`check`) tem prazo de 5 s (passou disso → `falha`), no máximo 1 por minuto por provedor
 *     e empresa (memória desta instância + a última verificação gravada no banco, que vale entre
 *     instâncias) e grava o resultado com a auditoria na mesma transação.
 *   - `current` reaproveita o resultado por 5 min (para quem precisa saber se o provedor está de pé
 *     antes de usar) e só verifica de novo depois disso; não grava.
 * Mensagens sempre em pt-BR, sem segredo nem dado de cliente; erro de verificação vira texto genérico.
 */
import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { PartnerConnectionCredential } from '../../payments/partner/index.js';
import type { PixBcbConnectionConfig } from '../../payments/pix-bcb/index.js';
import type { ProviderHealth, ProviderHealthStatus } from '../provider-health.types.js';

export type { ProviderHealth, ProviderHealthStatus };

export type ProviderHealthScope = { tenantId: string; companyId: string };
export type ProviderHealthGroup = 'financeiro' | 'cadastros' | 'mensagens';
export type ProviderMode = 'real' | 'simulador' | 'sem_credencial' | 'desligado';

/** Guardado de uma verificação (uma linha de `provider_health_checks`). */
export interface StoredProviderHealth {
  providerId: string;
  status: ProviderHealthStatus;
  checkedAt: string;
  latencyMs: number | null;
  message: string;
  lastSuccessAt: string | null;
  consecutiveFailures: number;
}

export interface ProviderHealthEntry {
  id: string;
  name: string;
  group: ProviderHealthGroup;
  mode(scope: ProviderHealthScope): Promise<ProviderMode>;
  /** Sem custo, sem dado de cliente; o registro corta em 5 s. */
  check(scope: ProviderHealthScope): Promise<ProviderHealth>;
  /** Próxima ação para a tela (pt-BR); `null` quando nada a fazer. */
  nextAction?(mode: ProviderMode, health: ProviderHealth | null): string | null;
  /**
   * Opcional: saúde montada a partir de outras linhas guardadas (as rotinas do financeiro leem as
   * linhas `worker:<rotina>` que o worker grava). Sem ele, vale a linha com o próprio id.
   */
  fromStored?(rows: readonly StoredProviderHealth[]): { health: ProviderHealth; lastSuccessAt: string | null } | null;
}

export interface ProviderStatusCard {
  id: string;
  name: string;
  group: ProviderHealthGroup;
  mode: ProviderMode;
  health: ProviderHealth | null;
  lastSuccessAt: string | null;
  nextAction: string | null;
}

/** Recorte do ambiente que as verificações leem (nomes de config/env.ts; nunca impressos). */
export interface ProviderHealthEnv {
  NODE_ENV?: string;
  APP_PUBLIC_URL: string;
  INDEX_RATES_PROVIDER: 'bcb' | 'simulador' | 'none';
  BCB_SGS_BASE_URL: string;
  CREDIT_PROVIDER: 'none' | 'simulador' | 'serasa';
  SERASA_BASE_URL: string;
  SERASA_CLIENT_ID?: string | undefined;
  SERASA_CLIENT_SECRET?: string | undefined;
  OPEN_FINANCE_PROVIDER: 'none' | 'simulador' | 'polp';
  OPEN_FINANCE_API_BASE_URL?: string | undefined;
  OPEN_FINANCE_CLIENT_ID?: string | undefined;
  OPEN_FINANCE_CLIENT_SECRET?: string | undefined;
  OPEN_FINANCE_WEBHOOK_SECRET?: string | undefined;
  PAYMENT_PIX_PROVIDER: 'none' | 'simulador' | 'pix_bcb';
  PIX_SIMULATOR_URL: string;
  PAYMENT_BOLETO_PROVIDER: 'none' | 'simulador' | 'asaas';
  PARTNER_API_BASE_URL?: string | undefined;
  PARTNER_SIMULATOR_URL?: string | undefined;
  PARTNER_WEBHOOK_SECRET?: string | undefined;
  PAYMENT_CARD_PROVIDER?: 'none' | 'simulador' | 'stripe' | undefined;
  STRIPE_SECRET_KEY?: string | undefined;
  STRIPE_CONNECT_WEBHOOK_SECRET?: string | undefined;
  STRIPE_CARD_SIMULATOR_URL?: string | undefined;
}

/** Estado (sem segredo) de uma conexão da empresa em `integration_connections`. */
export type ProviderConnectionState = { status: 'connected' | 'pending_verification' | 'error'; lastTestedAt: Date | string; lastErrorCode?: string | undefined };

export interface ProviderHealthDeps {
  env: ProviderHealthEnv;
  now?: () => Date;
  /** Conexões da empresa (e-mail, WhatsApp). Sem ele: nenhuma conexão. */
  connections?: { find(scope: ProviderHealthScope, providerId: string): Promise<ProviderConnectionState | null> };
  /** Credencial do PSP Pix da empresa (E1 cadastra `pix_bcb`). Sem ele: nenhuma. */
  pixConnection?(scope: ProviderHealthScope): Promise<PixBcbConnectionConfig | null>;
  /** Chave da subconta do parceiro da empresa (E1 cadastra `parceiro_asaas`). Sem ele: nenhuma. */
  partnerConnection?(scope: ProviderHealthScope): Promise<PartnerConnectionCredential | undefined>;
  /** Conta Stripe conectada da empresa (acct_…; E1/D3). Sem ele: nenhuma. */
  stripeConnectedAccount?(scope: ProviderHealthScope): Promise<string | undefined>;
  /** Rotinas registradas no worker (nomes). Sem ele: as de `scheduler/finance-jobs.ts`. */
  workerJobs?: readonly string[];
  /** Linhas guardadas da empresa (as `worker:<rotina>` que o worker grava). Sem ele: nenhuma. */
  workerRows?(scope: ProviderHealthScope): Promise<StoredProviderHealth[]>;
}

/** Fábrica de entrada: cada provedor recebe as dependências (ambiente, conexões, relógio). */
export type ProviderHealthEntryFactory = (deps: ProviderHealthDeps) => ProviderHealthEntry;

export interface ProviderHealthStore {
  list(scope: ProviderHealthScope): Promise<StoredProviderHealth[]>;
  /**
   * Grava (cria ou troca) a linha do provedor na empresa; `audit` roda na MESMA transação e, se lançar,
   * nada fica gravado.
   */
  save(scope: ProviderHealthScope, record: StoredProviderHealth, options: { actorId: string; audit?: (transaction: DatabaseTransaction | undefined) => Promise<void> }): Promise<void>;
}

export const PROVIDER_HEALTH_TIMEOUT_MS = 5_000;
export const PROVIDER_CHECK_MIN_INTERVAL_MS = 60_000;
export const PROVIDER_HEALTH_REUSE_MS = 5 * 60_000;
/** Respondeu ok, mas acima disto aparece como "Lento". */
export const PROVIDER_HEALTH_SLOW_MS = 3_000;
const MAX_MESSAGE = 500;

export type ProviderHealthErrorCode = 'PROVIDER_NOT_FOUND' | 'PROVIDER_CHECK_RATE_LIMITED';

export class ProviderHealthError extends Error {
  readonly expose = true;
  readonly responseHeaders?: Record<string, string>;

  constructor(readonly code: ProviderHealthErrorCode, readonly statusCode: number, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ProviderHealthError';
    if (statusCode === 429 && typeof details.retryAfterSeconds === 'number') {
      this.responseHeaders = { 'retry-after': String(details.retryAfterSeconds) };
    }
  }
}

function clip(message: string): string {
  const text = message.trim() || 'Sem detalhe.';
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE - 1)}…` : text;
}

const DEFAULT_NEXT_ACTION: Record<ProviderMode, string | null> = {
  real: null,
  simulador: 'Simulador local, só para teste: em produção troque para o provedor real.',
  sem_credencial: 'Pronto, aguardando credencial: peça ao administrador para plugar a credencial do provedor.',
  desligado: 'Desligado neste ambiente. Peça ao administrador para ligar o provedor quando for usar.',
};

function defaultNextAction(mode: ProviderMode, health: ProviderHealth | null): string | null {
  if (health?.status === 'falha') return 'Verifique de novo em alguns minutos; se continuar, revise a credencial ou fale com o provedor.';
  if (health?.status === 'degradado' && mode !== 'simulador') return 'Funciona, mas com problema: acompanhe e verifique de novo mais tarde.';
  return DEFAULT_NEXT_ACTION[mode];
}

function toHealth(row: StoredProviderHealth): ProviderHealth {
  return { status: row.status, checkedAt: row.checkedAt, latencyMs: row.latencyMs, message: row.message };
}

type Cached = { health: ProviderHealth; lastSuccessAt: string | null; at: number };

export class ProviderHealthRegistry {
  private readonly entries: readonly ProviderHealthEntry[];
  private readonly store: ProviderHealthStore;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, Cached>();
  private readonly inFlight = new Map<string, number>();

  constructor(options: { entries: readonly ProviderHealthEntry[]; store: ProviderHealthStore; now?: () => Date; timeoutMs?: number }) {
    const ids = new Set<string>();
    for (const entry of options.entries) {
      if (ids.has(entry.id)) throw new Error(`PROVIDER_HEALTH_DUPLICATED: ${entry.id}`);
      ids.add(entry.id);
    }
    this.entries = options.entries;
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? PROVIDER_HEALTH_TIMEOUT_MS;
  }

  /** Cartões da empresa, sem chamar provedor nenhum. */
  async list(scope: ProviderHealthScope): Promise<ProviderStatusCard[]> {
    const rows = await this.store.list(scope);
    return Promise.all(this.entries.map(async (entry) => {
      const mode = await entry.mode(scope);
      const stored = this.stored(entry, rows);
      const cached = this.cache.get(this.key(scope, entry.id));
      const latest = cached && (!stored || Date.parse(cached.health.checkedAt) >= Date.parse(stored.health.checkedAt))
        ? { health: cached.health, lastSuccessAt: cached.lastSuccessAt ?? stored?.lastSuccessAt ?? null }
        : stored;
      return this.card(entry, mode, latest?.health ?? null, latest?.lastSuccessAt ?? null);
    }));
  }

  /** "Verificar agora": 1 por minuto por provedor e empresa; grava com a auditoria na mesma transação. */
  async check(scope: ProviderHealthScope, id: string, options: { actorId: string; audit?: (transaction: DatabaseTransaction | undefined, card: ProviderStatusCard) => Promise<void> }): Promise<ProviderStatusCard> {
    const entry = this.entry(id);
    const key = this.key(scope, id);
    const startedAt = this.now().getTime();
    const claimed = this.inFlight.get(key);
    if (claimed !== undefined && startedAt - claimed < PROVIDER_CHECK_MIN_INTERVAL_MS) throw this.rateLimited(claimed, startedAt);
    this.inFlight.set(key, startedAt);
    try {
      const rows = await this.store.list(scope);
      const previous = rows.find((row) => row.providerId === id);
      const previousAt = previous ? Date.parse(previous.checkedAt) : Number.NaN;
      if (Number.isFinite(previousAt) && startedAt - previousAt < PROVIDER_CHECK_MIN_INTERVAL_MS && startedAt >= previousAt) {
        throw this.rateLimited(previousAt, startedAt);
      }
      const health = await this.run(entry, scope);
      const ok = health.status === 'ok' || health.status === 'degradado';
      const lastSuccessAt = ok ? health.checkedAt : (previous?.lastSuccessAt ?? this.stored(entry, rows)?.lastSuccessAt ?? null);
      const record: StoredProviderHealth = {
        providerId: id,
        status: health.status,
        checkedAt: health.checkedAt,
        latencyMs: health.latencyMs,
        message: health.message,
        lastSuccessAt,
        consecutiveFailures: health.status === 'falha' ? (previous?.consecutiveFailures ?? 0) + 1 : 0,
      };
      const mode = await entry.mode(scope);
      const card = this.card(entry, mode, health, lastSuccessAt);
      await this.store.save(scope, record, {
        actorId: options.actorId,
        ...(options.audit ? { audit: (transaction: DatabaseTransaction | undefined) => options.audit!(transaction, card) } : {}),
      });
      this.cache.set(key, { health, lastSuccessAt, at: startedAt });
      return card;
    } catch (error) {
      // Não gravou: a próxima tentativa não espera o minuto desta instância.
      if (!(error instanceof ProviderHealthError)) this.inFlight.delete(key);
      throw error;
    }
  }

  /** Saúde reaproveitada por até 5 min; depois verifica de novo (sem gravar no banco). */
  async current(scope: ProviderHealthScope, id: string): Promise<ProviderHealth> {
    const entry = this.entry(id);
    const key = this.key(scope, id);
    const nowMs = this.now().getTime();
    const cached = this.cache.get(key);
    if (cached && nowMs - cached.at < PROVIDER_HEALTH_REUSE_MS && nowMs >= cached.at) return cached.health;
    const health = await this.run(entry, scope);
    const ok = health.status === 'ok' || health.status === 'degradado';
    this.cache.set(key, { health, lastSuccessAt: ok ? health.checkedAt : cached?.lastSuccessAt ?? null, at: nowMs });
    return health;
  }

  private entry(id: string): ProviderHealthEntry {
    const entry = this.entries.find((item) => item.id === id);
    if (!entry) throw new ProviderHealthError('PROVIDER_NOT_FOUND', 404, 'Provedor desconhecido. Atualize a página de integrações.');
    return entry;
  }

  private key(scope: ProviderHealthScope, id: string): string {
    return `${scope.tenantId}\u0000${scope.companyId}\u0000${id}`;
  }

  private rateLimited(lastAt: number, nowMs: number): ProviderHealthError {
    const retryAfterSeconds = Math.max(1, Math.ceil((PROVIDER_CHECK_MIN_INTERVAL_MS - (nowMs - lastAt)) / 1000));
    return new ProviderHealthError('PROVIDER_CHECK_RATE_LIMITED', 429, `Este provedor acabou de ser verificado. Espere ${retryAfterSeconds} segundos para verificar de novo.`, { retryAfterSeconds });
  }

  private stored(entry: ProviderHealthEntry, rows: readonly StoredProviderHealth[]): { health: ProviderHealth; lastSuccessAt: string | null } | null {
    if (entry.fromStored) return entry.fromStored(rows);
    const row = rows.find((item) => item.providerId === entry.id);
    return row ? { health: toHealth(row), lastSuccessAt: row.lastSuccessAt } : null;
  }

  private card(entry: ProviderHealthEntry, mode: ProviderMode, health: ProviderHealth | null, lastSuccessAt: string | null): ProviderStatusCard {
    const nextAction = entry.nextAction ? entry.nextAction(mode, health) : defaultNextAction(mode, health);
    return { id: entry.id, name: entry.name, group: entry.group, mode, health, lastSuccessAt, nextAction };
  }

  /** Roda a verificação com prazo; erro inesperado vira `falha` com texto genérico. */
  private async run(entry: ProviderHealthEntry, scope: ProviderHealthScope): Promise<ProviderHealth> {
    const started = this.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ProviderHealth>((resolve) => {
      timer = setTimeout(() => resolve({
        status: 'falha',
        checkedAt: started.toISOString(),
        latencyMs: this.timeoutMs,
        message: `O provedor não respondeu em ${Math.round(this.timeoutMs / 1000)} segundos.`,
      }), this.timeoutMs);
    });
    let health: ProviderHealth;
    try {
      health = await Promise.race([
        entry.check(scope).catch((): ProviderHealth => ({
          status: 'falha',
          checkedAt: started.toISOString(),
          latencyMs: null,
          message: 'A verificação deste provedor falhou. Tente de novo em alguns minutos.',
        })),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const checkedAt = Number.isNaN(Date.parse(health.checkedAt)) ? started.toISOString() : health.checkedAt;
    const latencyMs = typeof health.latencyMs === 'number' && Number.isFinite(health.latencyMs) && health.latencyMs >= 0
      ? Math.min(Math.round(health.latencyMs), 600_000)
      : null;
    const slow = health.status === 'ok' && latencyMs !== null && latencyMs > PROVIDER_HEALTH_SLOW_MS;
    return {
      status: slow ? 'degradado' : health.status,
      checkedAt,
      latencyMs,
      message: clip(slow ? `${health.message} Mas demorou ${(latencyMs / 1000).toFixed(1).replace('.', ',')} s para responder.` : health.message),
    };
  }
}

// ------------------------------------------------------------------------------------------ guarda

/** Em memória (app de teste): por empresa; a auditoria roda antes de gravar (se lançar, nada fica). */
export function inMemoryProviderHealthStore(): ProviderHealthStore & { rows: Map<string, StoredProviderHealth> } {
  const rows = new Map<string, StoredProviderHealth>();
  const prefix = (scope: ProviderHealthScope) => `${scope.tenantId}\u0000${scope.companyId}\u0000`;
  return {
    rows,
    async list(scope) {
      return [...rows.entries()]
        .filter(([key]) => key.startsWith(prefix(scope)))
        .map(([, value]) => ({ ...value }))
        .sort((left, right) => left.providerId.localeCompare(right.providerId));
    },
    async save(scope, record, options) {
      if (options.audit) await options.audit(undefined);
      rows.set(`${prefix(scope)}${record.providerId}`, { ...record });
    },
  };
}

function isoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const STATUSES: readonly ProviderHealthStatus[] = ['ok', 'degradado', 'falha', 'nao_configurado'];

/**
 * Postgres (`provider_health_checks`, migração 20261203000450): dentro de `withTenantScope` da
 * empresa da sessão (RLS forçado: o app só lê e grava a própria empresa); auditoria na mesma transação.
 */
export function postgresProviderHealthStore(database: DatabaseService): ProviderHealthStore {
  return {
    list: (scope) => database.withTenantScope(scope, async (tx) => {
      const result = await tx.execute(sql`
        SELECT provider_id, status, checked_at, latency_ms, message, last_success_at, consecutive_failures
          FROM public.provider_health_checks
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
         ORDER BY provider_id`);
      return (result.rows as Array<Record<string, unknown>>).flatMap((row): StoredProviderHealth[] => {
        const status = String(row.status) as ProviderHealthStatus;
        const checkedAt = isoOrNull(row.checked_at);
        if (!STATUSES.includes(status) || checkedAt === null) return [];
        return [{
          providerId: String(row.provider_id),
          status,
          checkedAt,
          latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
          message: String(row.message ?? ''),
          lastSuccessAt: isoOrNull(row.last_success_at),
          consecutiveFailures: Number(row.consecutive_failures ?? 0),
        }];
      });
    }),
    save: (scope, record, options) => database.withTenantScope(scope, async (tx) => {
      await tx.execute(sql`
        INSERT INTO public.provider_health_checks
          (tenant_id, company_id, provider_id, status, checked_at, latency_ms, message, last_success_at, consecutive_failures, created_by, updated_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${record.providerId}, ${record.status}, ${record.checkedAt}::timestamptz,
                ${record.latencyMs}, ${record.message}, ${record.lastSuccessAt}::timestamptz, ${record.consecutiveFailures},
                ${options.actorId}, ${options.actorId})
        ON CONFLICT (tenant_id, company_id, provider_id) DO UPDATE SET
          status = EXCLUDED.status,
          checked_at = EXCLUDED.checked_at,
          latency_ms = EXCLUDED.latency_ms,
          message = EXCLUDED.message,
          last_success_at = EXCLUDED.last_success_at,
          consecutive_failures = EXCLUDED.consecutive_failures,
          updated_by = EXCLUDED.updated_by`);
      if (options.audit) await options.audit(tx);
    }),
  };
}
