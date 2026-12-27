import { sql } from 'drizzle-orm';

import type { DatabaseService } from '../../database/index.js';
import type { EncryptedCredentialEnvelope } from '../../integration-connections/integration-connection.types.js';
import type { IssuerAccount, IssuerAccountPatch, IssuerCompanyState, IssuerConnectionState, IssuerErrorCode, IssuerProductionReading, IssuerScope } from './issuer-account.types.js';

export interface IssuerAccountStore {
  load(scope: IssuerScope): Promise<IssuerCompanyState>;
  /** Cria a linha da empresa uma única vez; quem chega depois recebe a que já existe. */
  begin(scope: IssuerScope, input: { slug: string; connectionId: string; now: Date }): Promise<IssuerAccount>;
  patch(scope: IssuerScope, patch: IssuerAccountPatch, now: Date): Promise<void>;
  /** Grava a conexão e marca pronto, tudo ou nada. Se a pessoa já conectou, a dela fica e a chave da conta continua guardada. */
  activate(scope: IssuerScope, input: { account: IssuerAccount; accountId: string; envelope: EncryptedCredentialEnvelope; now: Date }): Promise<void>;
  /** A MESMA chave, cifrada de novo com o segredo atual do servidor. O aviso é refeito: o endereço e o segredo dele saem do mesmo segredo. */
  reseal(scope: IssuerScope, input: { connection: IssuerConnectionState; envelope: EncryptedCredentialEnvelope; now: Date }): Promise<void>;
}

type Row = Record<string, unknown>;
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string));

function accountOf(row: Row): IssuerAccount {
  return {
    tenantId: String(row.tenant_id), companyId: String(row.company_id), slug: String(row.slug), connectionId: String(row.connection_id),
    status: row.status as IssuerAccount['status'], attempts: Number(row.attempts), nextAttemptAt: date(row.next_attempt_at)!,
    lastErrorCode: (row.last_error_code ?? null) as IssuerErrorCode | null, accountId: (row.account_id ?? null) as string | null,
    firstKeyEnvelope: (row.first_key_envelope ?? null) as EncryptedCredentialEnvelope | null,
    noticeBaseUrl: (row.notice_base_url ?? null) as string | null, noticeAttemptedAt: date(row.notice_attempted_at),
    noticeSecretEnvelope: (row.notice_secret_envelope ?? null) as EncryptedCredentialEnvelope | null,
    production: (row.production ?? null) as IssuerProductionReading | null, productionCheckedAt: date(row.production_checked_at),
    keyCheckedAt: date(row.key_checked_at), nextCheckAt: date(row.next_check_at), productionTriedAt: date(row.production_tried_at),
    vaultVersion: (row.vault_version ?? null) as string | null, waitingAlertAt: date(row.waiting_alert_at),
    createdAt: date(row.created_at)!, updatedAt: date(row.updated_at)!,
  };
}

const COLUMNS: Readonly<Record<keyof IssuerAccountPatch, { name: string; json?: true }>> = {
  status: { name: 'status' }, attempts: { name: 'attempts' }, nextAttemptAt: { name: 'next_attempt_at' }, lastErrorCode: { name: 'last_error_code' },
  accountId: { name: 'account_id' }, firstKeyEnvelope: { name: 'first_key_envelope', json: true }, noticeBaseUrl: { name: 'notice_base_url' },
  noticeAttemptedAt: { name: 'notice_attempted_at' }, noticeSecretEnvelope: { name: 'notice_secret_envelope', json: true },
  production: { name: 'production', json: true }, productionCheckedAt: { name: 'production_checked_at' },
  keyCheckedAt: { name: 'key_checked_at' }, nextCheckAt: { name: 'next_check_at' }, productionTriedAt: { name: 'production_tried_at' },
  vaultVersion: { name: 'vault_version' }, waitingAlertAt: { name: 'waiting_alert_at' },
};

function valueOf(value: unknown, json: boolean) {
  if (value === null) return sql`NULL`;
  if (json) return sql`${JSON.stringify(value)}::jsonb`;
  return value instanceof Date ? sql`${value.toISOString()}::timestamptz` : sql`${value}`;
}

/** Postgres, papel dz23_app no escopo da empresa (RLS). */
export function postgresIssuerAccountStore(database: DatabaseService): IssuerAccountStore {
  const scoped = <T>(scope: IssuerScope, work: Parameters<DatabaseService['withTenantScope']>[1]) =>
    database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, work) as Promise<T>;
  const mine = (scope: IssuerScope) => sql`tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid`;
  const update = (scope: IssuerScope, patch: IssuerAccountPatch, now: Date) => {
    const sets = (Object.keys(patch) as Array<keyof IssuerAccountPatch>).filter((key) => patch[key] !== undefined)
      .map((key) => sql`${sql.identifier(COLUMNS[key].name)} = ${valueOf(patch[key], COLUMNS[key].json === true)}`);
    return sql`UPDATE public.fiscal_issuer_accounts SET ${sql.join([...sets, sql`updated_at = ${now.toISOString()}::timestamptz`], sql`, `)} WHERE ${mine(scope)}`;
  };

  return {
    load: (scope) => scoped<IssuerCompanyState>(scope, async (tx) => {
      const accounts = await tx.execute(sql`SELECT * FROM public.fiscal_issuer_accounts WHERE ${mine(scope)}`);
      const connections = await tx.execute(sql`SELECT id, managed_account_id, status, credential_envelope, updated_at FROM public.integration_connections
        WHERE ${mine(scope)} AND provider_id = 'open_notas_br'`);
      const companies = await tx.execute(sql`SELECT name, created_at FROM public.companies WHERE id = ${scope.companyId}::uuid AND tenant_id = ${scope.tenantId}`);
      const offices = await tx.execute(sql`SELECT cnpj, uf, city_ibge FROM public.company_establishments
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND is_head_office AND active`);
      const connection = connections.rows[0] as Row | undefined;
      const office = offices.rows[0] as Row | undefined;
      return {
        companyName: String((companies.rows[0] as Row | undefined)?.name ?? ''),
        companyCreatedAt: date((companies.rows[0] as Row | undefined)?.created_at) ?? new Date(),
        account: accounts.rows[0] ? accountOf(accounts.rows[0] as Row) : null,
        connection: connection ? {
          id: String(connection.id), managed: connection.managed_account_id !== null, status: connection.status as IssuerConnectionState['status'],
          envelope: connection.credential_envelope as EncryptedCredentialEnvelope, updatedAt: date(connection.updated_at)!,
        } : null,
        headOffice: office ? { cnpj: String(office.cnpj), uf: (office.uf ?? null) as string | null, cityIbge: (office.city_ibge ?? null) as string | null } : null,
      };
    }),
    begin: (scope, input) => scoped<IssuerAccount>(scope, async (tx) => {
      await tx.execute(sql`INSERT INTO public.fiscal_issuer_accounts (tenant_id, company_id, slug, connection_id, next_attempt_at, created_at, updated_at)
        VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${input.slug}, ${input.connectionId}::uuid, ${input.now.toISOString()}::timestamptz,
                ${input.now.toISOString()}::timestamptz, ${input.now.toISOString()}::timestamptz)
        ON CONFLICT (tenant_id, company_id) DO NOTHING`);
      const { rows } = await tx.execute(sql`SELECT * FROM public.fiscal_issuer_accounts WHERE ${mine(scope)}`);
      return accountOf(rows[0] as Row);
    }),
    patch: (scope, patch, now) => scoped<void>(scope, async (tx) => { await tx.execute(update(scope, patch, now)); }),
    activate: (scope, { account, accountId, envelope, now }) => scoped<void>(scope, async (tx) => {
      const at = now.toISOString();
      const inserted = await tx.execute(sql`INSERT INTO public.integration_connections
          (id, tenant_id, company_id, provider_id, credential_envelope, managed_account_id, status, last_tested_at, created_at, updated_at)
        VALUES (${account.connectionId}::uuid, ${scope.tenantId}::uuid, ${scope.companyId}::uuid, 'open_notas_br', ${JSON.stringify(envelope)}::jsonb,
                ${accountId}, 'connected', ${at}::timestamptz, ${at}::timestamptz, ${at}::timestamptz)
        ON CONFLICT (tenant_id, company_id, provider_id) DO NOTHING RETURNING id`);
      const mineWon = inserted.rows.length === 1;
      if (mineWon) {
        await tx.execute(sql`INSERT INTO public.integration_connection_audit_events (tenant_id, company_id, actor_id, provider_id, operation, outcome, connection_id, occurred_at)
          VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, 'sistema:preparar-emissor', 'open_notas_br', 'save', 'success', ${account.connectionId}::uuid, ${at}::timestamptz)`);
      }
      await tx.execute(update(scope, {
        status: 'pronto', attempts: 0, lastErrorCode: null, accountId, firstKeyEnvelope: mineWon ? null : envelope,
      }, now));
    }),
    reseal: (scope, { connection, envelope, now }) => scoped<void>(scope, async (tx) => {
      const at = now.toISOString();
      const changed = await tx.execute(sql`UPDATE public.integration_connections SET credential_envelope = ${JSON.stringify(envelope)}::jsonb, updated_at = ${at}::timestamptz
        WHERE ${mine(scope)} AND id = ${connection.id}::uuid AND managed_account_id IS NOT NULL
          AND credential_envelope = ${JSON.stringify(connection.envelope)}::jsonb RETURNING id`);
      if (changed.rows.length !== 1) return;
      await tx.execute(sql`INSERT INTO public.integration_connection_audit_events (tenant_id, company_id, actor_id, provider_id, operation, outcome, connection_id, occurred_at)
        VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, 'sistema:preparar-emissor', 'open_notas_br', 'save', 'success', ${connection.id}::uuid, ${at}::timestamptz)`);
      await tx.execute(update(scope, { noticeBaseUrl: null, noticeSecretEnvelope: null, noticeAttemptedAt: null }, now));
    }),
  };
}
