/**
 * F7-K2: leitura, trava e gravação das permissões da conexão, sempre na transação de quem chama e no escopo da empresa.
 *
 * Ordem fixa das travas, para duas operações nunca se esperarem em círculo: configurações da empresa → conexão → autorização ou chave.
 */
import { sql } from 'drizzle-orm';

import { groupOfScope, isPublicScope } from '../../../shared/src/public-scopes.js';
import { COMPANY_DAY_CENTS, DEFAULT_LIMITS, type CompanySettings, type ConnectionPermission, type ConnectionScope, type ConnectionState, type DayUsage } from './types.js';
import { isConnectionPair } from './policy.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/index.js';

type Row = Record<string, unknown>;

const inScope = ({ tenantId, companyId }: ConnectionScope): SQL => sql`tenant_id = ${tenantId} AND company_id = ${companyId}`;
const PERMISSION = sql.raw('owner_id, allowed, catalog_version, per_action_cents, per_day_cents, invoices_per_day, messages_per_day, deletions_per_day, bulk_items, paused_at, paused_by');

export async function rowsOf(tx: DatabaseTransaction, query: SQL): Promise<Row[]> {
  return (await tx.execute(query)).rows as Row[];
}
const first = async (tx: DatabaseTransaction, query: SQL): Promise<Row | undefined> => (await rowsOf(tx, query))[0];

/** Inteiro do banco (o `bigint` chega como texto). */
export function integerOf(value: unknown): number {
  const number = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(number)) throw new Error('CONNECTION_ROW_INVALID');
  return number;
}
const dateOf = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(String(value)));

/** `lock`: trava a conexão até o fim da transação, e a autorização ou chave contra ser desfeita no meio. `undefined` = não existe nesta empresa. */
export async function readConnection(tx: DatabaseTransaction, scope: ConnectionScope, id: string, lock: boolean): Promise<ConnectionState | undefined> {
  const row = await first(tx, sql`${permissionQuery(scope, id)} ${lock ? sql`FOR UPDATE` : sql``}`);
  const share = lock ? sql`FOR SHARE` : sql``;
  const grant = await first(tx, sql`${grantQuery(scope, id)} ${share}`);
  const key = grant ? undefined : await first(tx, sql`${keyQuery(scope, id)} ${share}`);
  return stateOf(scope, id, row, grant, key);
}

const permissionQuery = (scope: ConnectionScope, id: string): SQL => sql`SELECT ${PERMISSION} FROM public.connection_permissions WHERE ${inScope(scope)} AND id = ${id}::uuid`;
const grantQuery = (scope: ConnectionScope, id: string): SQL => sql`SELECT user_id, scopes, resource, revoked_at IS NOT NULL AS closed,
      (SELECT client.name FROM public.oauth_clients AS client WHERE client.tenant_id = oauth_grants.tenant_id AND client.company_id = oauth_grants.company_id AND client.id = oauth_grants.client_ref) AS name
    FROM public.oauth_grants WHERE ${inScope(scope)} AND id = ${id}::uuid`;
const keyQuery = (scope: ConnectionScope, id: string): SQL => sql`SELECT name, created_by, NOT active OR (expires_at IS NOT NULL AND expires_at <= pg_catalog.clock_timestamp()) AS closed
    FROM public.developer_api_keys WHERE ${inScope(scope)} AND id = ${id}::uuid`;
const settingsQuery = (scope: ConnectionScope): SQL => sql`SELECT mcp_enabled, day_cents FROM public.connection_company_settings WHERE ${inScope(scope)}`;
const stoppedQuery = (scope: ConnectionScope): SQL => sql`SELECT disabled FROM public.agent_tool_kill_switches WHERE ${inScope(scope)}`;

/**
 * F7-FIX-K4F: tudo o que diz se a conexão pode, num comando só e no mesmo retrato do banco. É lido duas vezes em cada consulta; em cinco comandos, a ida e
 * volta era quase todo o tempo que o despacho somava à tela. São as mesmas consultas de `readConnection` e das vizinhas, sem trava.
 */
export async function readConnectionNow(tx: DatabaseTransaction, scope: ConnectionScope, id: string): Promise<{ state: ConnectionState | undefined; company: CompanySettings; stopped: boolean }> {
  const one = (query: SQL): SQL => sql`(SELECT pg_catalog.to_jsonb(found) FROM (${query}) AS found)`;
  const row = await first(tx, sql`SELECT ${one(permissionQuery(scope, id))} AS permission, ${one(grantQuery(scope, id))} AS grant_row, ${one(keyQuery(scope, id))} AS key_row, ${one(settingsQuery(scope))} AS settings, ${one(stoppedQuery(scope))} AS stop`);
  if (!row) throw new Error('CONNECTION_ROW_INVALID');
  const [permission, grant, key, settings, stop] = [row.permission, row.grant_row, row.key_row, row.settings, row.stop].map((value) => (value ?? undefined) as Row | undefined);
  return { state: stateOf(scope, id, permission, grant, key), company: toSettings(settings), stopped: stop?.disabled === true };
}

function stateOf(scope: ConnectionScope, id: string, row: Row | undefined, grant: Row | undefined, key: Row | undefined): ConnectionState | undefined {
  const origin = originOf(grant, key);
  if (!origin) return undefined;
  const base = { tenantId: scope.tenantId, companyId: scope.companyId, id, ...origin };
  if (!row) return { ...base, configured: false, allowed: [], catalogVersion: 1, limits: { ...DEFAULT_LIMITS }, pausedAt: null, pausedBy: null };
  // A chave trocou de responsável: o que o anterior ligou não vale para o novo, que escolhe de novo.
  const same = row.owner_id === origin.ownerId;
  return {
    ...base, configured: same, allowed: same && Array.isArray(row.allowed) ? row.allowed.map(String).filter(isConnectionPair) : [], catalogVersion: integerOf(row.catalog_version),
    limits: {
      perActionCents: integerOf(row.per_action_cents), perDayCents: integerOf(row.per_day_cents), invoicesPerDay: integerOf(row.invoices_per_day), messagesPerDay: integerOf(row.messages_per_day),
      deletionsPerDay: integerOf(row.deletions_per_day), bulkItems: integerOf(row.bulk_items),
    },
    pausedAt: dateOf(row.paused_at), pausedBy: row.paused_by === null ? null : String(row.paused_by),
  };
}

function originOf(grant: Row | undefined, key: Row | undefined): Pick<ConnectionState, 'kind' | 'name' | 'ownerId' | 'closed' | 'resource' | 'grantGroups'> | undefined {
  if (grant) {
    const scopes = Array.isArray(grant.scopes) ? grant.scopes.map(String).filter(isPublicScope) : [];
    return {
      kind: 'aplicativo', name: String(grant.name ?? 'Aplicativo'), ownerId: String(grant.user_id), closed: grant.closed === true, resource: isMcpResource(String(grant.resource)) ? 'mcp' : 'api',
      grantGroups: scopes.flatMap((item) => groupOfScope(item) ?? []),
    };
  }
  return key && { kind: 'chave', name: String(key.name), ownerId: String(key.created_by), closed: key.closed !== false, resource: 'api', grantGroups: [] };
}

/** O recurso do assistente (MCP) termina em `/mcp`; ver `RESOURCE_PATHS`. */
export function isMcpResource(resource: string): boolean {
  return URL.canParse(resource) && new URL(resource).pathname === '/mcp';
}

export type NewConnection = ConnectionScope & Pick<ConnectionState, 'id' | 'kind' | 'ownerId'> & ConnectionPermission;

/**
 * Cria a permissão. Vai na MESMA transação que cria a autorização ou a chave. Sem escolha de ninguém, `allowed` é o "Só consultar" do que a
 * pessoa alcança; `[]` = catálogo fechado.
 */
export async function insertConnection(tx: DatabaseTransaction, record: NewConnection, actorId: string): Promise<void> {
  const { limits } = record;
  await tx.execute(sql`INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, api_key_id, owner_id, allowed, catalog_version, per_action_cents, per_day_cents,
      invoices_per_day, messages_per_day, deletions_per_day, bulk_items, created_by, updated_by)
    VALUES (${record.id}::uuid, ${record.tenantId}, ${record.companyId}, ${record.kind === 'aplicativo' ? record.id : null}::uuid, ${record.kind === 'chave' ? record.id : null}::uuid, ${record.ownerId},
      ${textArray(record.allowed)}, ${record.catalogVersion}, ${limits.perActionCents}, ${limits.perDayCents}, ${limits.invoicesPerDay}, ${limits.messagesPerDay}, ${limits.deletionsPerDay}, ${limits.bulkItems},
      ${actorId}, ${actorId})`);
}

/** Conexão antiga não tem linha para travar: cria uma vazia (catálogo fechado) antes, e aí duas telas ao mesmo tempo entram em fila. */
export async function ensureConnection(tx: DatabaseTransaction, state: ConnectionState, actorId: string): Promise<void> {
  await tx.execute(sql`INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, api_key_id, owner_id, catalog_version, created_by, updated_by)
    VALUES (${state.id}::uuid, ${state.tenantId}, ${state.companyId}, ${state.kind === 'aplicativo' ? state.id : null}::uuid, ${state.kind === 'chave' ? state.id : null}::uuid, ${state.ownerId}, ${state.catalogVersion},
      ${actorId}, ${actorId}) ON CONFLICT (id) DO NOTHING`);
}

/** A linha já existe e está travada (`ensureConnection` e `readConnection(…, true)`). */
export async function saveConnection(tx: DatabaseTransaction, state: ConnectionState, next: ConnectionPermission & Pick<ConnectionState, 'pausedAt' | 'pausedBy'>, actorId: string): Promise<void> {
  await tx.execute(sql`UPDATE public.connection_permissions SET owner_id = ${state.ownerId}, allowed = ${textArray(next.allowed)}, catalog_version = ${next.catalogVersion},
      per_action_cents = ${next.limits.perActionCents}, per_day_cents = ${next.limits.perDayCents}, invoices_per_day = ${next.limits.invoicesPerDay}, messages_per_day = ${next.limits.messagesPerDay},
      deletions_per_day = ${next.limits.deletionsPerDay}, bulk_items = ${next.limits.bulkItems}, paused_at = ${next.pausedAt?.toISOString() ?? null}::timestamptz, paused_by = ${next.pausedBy},
      updated_at = pg_catalog.clock_timestamp(), updated_by = ${actorId}
    WHERE ${inScope(state)} AND id = ${state.id}::uuid`);
}

const textArray = (items: readonly string[]): SQL => (items.length === 0 ? sql`ARRAY[]::text[]` : sql`ARRAY[${sql.join(items.map((item) => sql`${item}`), sql`, `)}]::text[]`);

/* ---------------------------------------------------------------- Empresa */

const toSettings = (row: Row | undefined): CompanySettings => (row ? { mcpEnabled: row.mcp_enabled === true, dayCents: integerOf(row.day_cents) } : { mcpEnabled: false, dayCents: COMPANY_DAY_CENTS });

/** `lock`: a linha da empresa é a fila única das reservas, em todas as instâncias. */
export async function readCompanySettings(tx: DatabaseTransaction, scope: ConnectionScope, lock: boolean): Promise<CompanySettings> {
  if (lock) await tx.execute(sql`INSERT INTO public.connection_company_settings (tenant_id, company_id) VALUES (${scope.tenantId}, ${scope.companyId}) ON CONFLICT (tenant_id, company_id) DO NOTHING`);
  return toSettings(await first(tx, sql`${settingsQuery(scope)} ${lock ? sql`FOR UPDATE` : sql``}`));
}

export async function saveCompanySettings(tx: DatabaseTransaction, scope: ConnectionScope, next: CompanySettings, actorId: string): Promise<void> {
  await tx.execute(sql`UPDATE public.connection_company_settings SET mcp_enabled = ${next.mcpEnabled}, day_cents = ${next.dayCents}, updated_at = pg_catalog.clock_timestamp(), updated_by = ${actorId}
    WHERE ${inScope(scope)}`);
}

/** O desligamento geral das ações automáticas (F7-C5), que vale também para as conexões. */
export async function isCompanyStopped(tx: DatabaseTransaction, scope: ConnectionScope): Promise<boolean> {
  return (await first(tx, stoppedQuery(scope)))?.disabled === true;
}

/** Pausada agora? Só esta coluna: é lido em toda chamada de aplicativo e de chave. */
export async function isConnectionPaused(tx: DatabaseTransaction, scope: ConnectionScope, id: string): Promise<boolean> {
  return (await first(tx, sql`SELECT paused_at IS NOT NULL AS paused FROM public.connection_permissions WHERE ${inScope(scope)} AND id = ${id}::uuid`))?.paused === true;
}

/* ---------------------------------------------------------------- Gasto do dia */

/** Soma do dia: tudo menos o que foi devolvido. Precisa da empresa travada para valer como conferência de limite. */
export async function readDayUsage(tx: DatabaseTransaction, scope: ConnectionScope, connectionId: string, day: string): Promise<DayUsage> {
  const row = await first(tx, sql`SELECT COALESCE(pg_catalog.sum(amount_cents), 0) AS company_cents,
      COALESCE(pg_catalog.sum(amount_cents) FILTER (WHERE connection_id = ${connectionId}::uuid), 0) AS connection_cents,
      COALESCE(pg_catalog.sum(invoices) FILTER (WHERE connection_id = ${connectionId}::uuid), 0) AS invoices,
      COALESCE(pg_catalog.sum(messages) FILTER (WHERE connection_id = ${connectionId}::uuid), 0) AS messages,
      COALESCE(pg_catalog.sum(deletions) FILTER (WHERE connection_id = ${connectionId}::uuid), 0) AS deletions
    FROM public.connection_daily_usage WHERE ${inScope(scope)} AND business_date = ${day}::date AND status <> 'devolvida'`);
  return {
    companyCents: integerOf(row?.company_cents), connectionCents: integerOf(row?.connection_cents), invoices: integerOf(row?.invoices), messages: integerOf(row?.messages), deletions: integerOf(row?.deletions),
  };
}
