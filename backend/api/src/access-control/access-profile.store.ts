import { sql } from 'drizzle-orm';

import { loadProfile, toStoredProfile } from './access.repository.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AccessScope, StoredAccessProfile } from './access.repository.js';
import type { AccessGrant, AccessScopes } from './access.types.js';

/**
 * F1-C4: gravação dos perfis de acesso da empresa (perfis próprios) e do perfil de cada membro.
 * Tudo dentro de `withTenantScope` (RLS por empresa). Perfil pronto não muda nem sai (o banco
 * também recusa, gatilhos da 20261201150000/20261201160000).
 */
export type AccessProfileInput = { name: string; grants: AccessGrant[]; scopes: AccessScopes };
export type ListedAccessProfile = StoredAccessProfile & { memberCount: number };
export type CompanyMemberAccess = {
  userId: string;
  companyRole: string;
  status: string;
  /** Papel do inquilino só quando o vínculo de inquilino está ativo. */
  activeTenantRole: string | null;
  accessProfileId: string | null;
  /** Chave do perfil pronto gravado no vínculo (null se perfil próprio ou nenhum). */
  accessProfilePresetKey: string | null;
};

export type AccessProfileErrorCode = 'PROFILE_NAME_TAKEN';

export class AccessProfileConflictError extends Error {
  readonly statusCode = 409;

  constructor(readonly code: AccessProfileErrorCode, message: string) {
    super(message);
    this.name = 'AccessProfileConflictError';
  }
}

export type ProfileMutationResult = StoredAccessProfile | 'not_found' | 'system';
export type ProfileDeleteResult = 'deleted' | 'not_found' | 'system' | 'in_use';
/**
 * F1-FIX3 item 6: auditoria da mudança, chamada DENTRO da transação depois de a mudança dar certo
 * (`transaction` só no banco). Se lançar, a mudança é desfeita.
 */
export type StoreAudit<R> = (result: R, transaction?: DatabaseTransaction) => Promise<void>;

export interface AccessProfileStore {
  listProfiles(scope: AccessScope): Promise<ListedAccessProfile[]>;
  getProfile(scope: AccessScope, id: string): Promise<StoredAccessProfile | null>;
  createProfile(scope: AccessScope, input: AccessProfileInput, audit?: StoreAudit<StoredAccessProfile>): Promise<StoredAccessProfile>;
  updateProfile(scope: AccessScope, id: string, input: AccessProfileInput, audit?: StoreAudit<StoredAccessProfile>): Promise<ProfileMutationResult>;
  deleteProfile(scope: AccessScope, id: string, audit?: StoreAudit<'deleted'>): Promise<ProfileDeleteResult>;
  listMembers(scope: AccessScope): Promise<CompanyMemberAccess[]>;
  /**
   * Troca o perfil do membro numa transação que trava os vínculos da empresa; `check` recebe os
   * membros travados e lança para impedir (ex.: LAST_OWNER). false quando o membro não existe.
   */
  assignMemberProfile(scope: AccessScope, userId: string, profileId: string, check: (members: CompanyMemberAccess[]) => void | Promise<void>, audit?: StoreAudit<true>): Promise<boolean>;
  /**
   * F1-FIX5 item 2.6: dos ids pedidos no escopo do perfil, os que NÃO são desta empresa.
   * F3-B4: vale conta do cadastro do financeiro (`fin_bank_accounts`) e centro de custo do cadastro
   * (`fin_cost_centers`) desta empresa, ativos ou não. Até o corte do legado (C5) vale também o id
   * antigo do JSON: conta usada em algum registro da empresa (`bankAccountId`); centro de custo do
   * recurso `finance-cost-centers` ou usado em algum registro dela (`costCenterId`).
   */
  unknownScopeIds(scope: AccessScope, scopes: AccessScopes): Promise<{ bankAccountIds: string[]; costCenterIds: string[] }>;
}

type Client = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[]; rowCount?: number | null }> };
type ProfileRow = { id: string; name: string; preset_key: string | null; is_system: boolean };

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export class DatabaseAccessProfileStore implements AccessProfileStore {
  constructor(private readonly database: DatabaseService) {}

  async listProfiles(scope: AccessScope): Promise<ListedAccessProfile[]> {
    return this.database.withTenantScope(scope, async (transaction) => {
      const client = transaction as unknown as Client;
      const profiles = (await client.execute(sql`
        SELECT profile.id::text AS id, profile.name, profile.preset_key, profile.is_system,
               (SELECT count(*) FROM public.company_memberships AS membership
                 WHERE membership.tenant_id = profile.tenant_id AND membership.company_id = profile.company_id
                   AND membership.access_profile_id = profile.id
                   AND membership.status = 'active')::int AS member_count
          FROM public.access_profiles AS profile
         WHERE profile.tenant_id = ${scope.tenantId} AND profile.company_id = ${scope.companyId}
         ORDER BY profile.is_system DESC, profile.name
      `)).rows as Array<ProfileRow & { member_count: number }>;
      const grants = (await client.execute(sql`
        SELECT profile_id::text AS profile_id, resource, actions, own_only FROM public.access_profile_grants
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ORDER BY resource
      `)).rows as Array<{ profile_id: string; resource: string; actions: string[]; own_only: boolean }>;
      const scopes = (await client.execute(sql`
        SELECT profile_id::text AS profile_id, scope_type, scope_id FROM public.access_profile_scopes
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} ORDER BY scope_type, scope_id
      `)).rows as Array<{ profile_id: string; scope_type: string; scope_id: string }>;
      return profiles.map((row) => ({
        ...toStoredProfile(row, grants.filter((grant) => grant.profile_id === row.id), scopes.filter((item) => item.profile_id === row.id)),
        memberCount: Number(row.member_count),
      }));
    });
  }

  async unknownScopeIds(scope: AccessScope, scopes: AccessScopes): Promise<{ bankAccountIds: string[]; costCenterIds: string[] }> {
    const bank = scopes.bankAccountIds === 'all' ? [] : scopes.bankAccountIds;
    const cost = scopes.costCenterIds === 'all' ? [] : scopes.costCenterIds;
    if (bank.length === 0 && cost.length === 0) return { bankAccountIds: [], costCenterIds: [] };
    return this.database.withTenantScope(scope, async (transaction) => {
      const client = transaction as unknown as Client;
      const knownBank = bank.length === 0 ? [] : ((await client.execute(sql`
        SELECT account.id::text AS id
          FROM public.fin_bank_accounts AS account
         WHERE account.tenant_id = ${scope.tenantId} AND account.company_id = ${scope.companyId}
           AND account.id::text = ANY(${boundTextArray(bank)})
        UNION
        SELECT DISTINCT record.data->>'bankAccountId' AS id
          FROM public.workspace_records AS record
         WHERE record.tenant_id = ${scope.tenantId} AND record.company_id = ${scope.companyId}
           AND record.deleted_at IS NULL
           AND record.data->>'bankAccountId' = ANY(${boundTextArray(bank)})
      `)).rows as Array<{ id: string }>).map((row) => row.id);
      const knownCost = cost.length === 0 ? [] : ((await client.execute(sql`
        SELECT center.id::text AS id
          FROM public.fin_cost_centers AS center
         WHERE center.tenant_id = ${scope.tenantId} AND center.company_id = ${scope.companyId}
           AND center.id::text = ANY(${boundTextArray(cost)})
        UNION
        SELECT record.id::text AS id
          FROM public.workspace_records AS record
         WHERE record.tenant_id = ${scope.tenantId} AND record.company_id = ${scope.companyId}
           AND record.deleted_at IS NULL AND record.resource = 'finance-cost-centers'
           AND record.id::text = ANY(${boundTextArray(cost)})
        UNION
        SELECT DISTINCT record.data->>'costCenterId' AS id
          FROM public.workspace_records AS record
         WHERE record.tenant_id = ${scope.tenantId} AND record.company_id = ${scope.companyId}
           AND record.deleted_at IS NULL
           AND record.data->>'costCenterId' = ANY(${boundTextArray(cost)})
      `)).rows as Array<{ id: string }>).map((row) => row.id);
      return {
        bankAccountIds: bank.filter((id) => !knownBank.includes(id)),
        costCenterIds: cost.filter((id) => !knownCost.includes(id)),
      };
    });
  }

  async getProfile(scope: AccessScope, id: string): Promise<StoredAccessProfile | null> {
    if (!uuidPattern.test(id)) return null;
    return this.database.withTenantScope(scope, async (transaction) => loadProfile(transaction, await selectProfile(transaction, scope, id)));
  }

  async createProfile(scope: AccessScope, input: AccessProfileInput, audit?: StoreAudit<StoredAccessProfile>): Promise<StoredAccessProfile> {
    return this.database.withTenantScope(scope, async (transaction) => {
      const client = transaction as unknown as Client;
      const row = await nameConflictAware(async () => (await client.execute(sql`
        INSERT INTO public.access_profiles (tenant_id, company_id, name)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.name})
        RETURNING id::text AS id, name, preset_key, is_system
      `)).rows[0] as ProfileRow);
      await writeGrantsAndScopes(client, scope, row.id, input);
      const created = (await loadProfile(transaction, row))!;
      await audit?.(created, transaction);
      return created;
    });
  }

  async updateProfile(scope: AccessScope, id: string, input: AccessProfileInput, audit?: StoreAudit<StoredAccessProfile>): Promise<ProfileMutationResult> {
    if (!uuidPattern.test(id)) return 'not_found';
    return this.database.withTenantScope(scope, async (transaction) => {
      const client = transaction as unknown as Client;
      const current = await selectProfile(transaction, scope, id, true);
      if (!current) return 'not_found';
      if (current.is_system) return 'system';
      await nameConflictAware(() => client.execute(sql`
        UPDATE public.access_profiles SET name = ${input.name}, updated_at = pg_catalog.now()
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
      `));
      await client.execute(sql`DELETE FROM public.access_profile_grants WHERE profile_id = ${id}::uuid`);
      await client.execute(sql`DELETE FROM public.access_profile_scopes WHERE profile_id = ${id}::uuid`);
      await writeGrantsAndScopes(client, scope, id, input);
      const updated = (await loadProfile(transaction, { ...current, name: input.name }))!;
      await audit?.(updated, transaction);
      return updated;
    });
  }

  async deleteProfile(scope: AccessScope, id: string, audit?: StoreAudit<'deleted'>): Promise<ProfileDeleteResult> {
    if (!uuidPattern.test(id)) return 'not_found';
    try {
      return await this.database.withTenantScope(scope, async (transaction) => {
        const client = transaction as unknown as Client;
        const current = await selectProfile(transaction, scope, id, true);
        if (!current) return 'not_found';
        if (current.is_system) return 'system';
        const used = (await client.execute(sql`
          SELECT 1 FROM public.company_memberships
           WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND access_profile_id = ${id}::uuid LIMIT 1
        `)).rows.length > 0;
        if (used) return 'in_use';
        await client.execute(sql`
          DELETE FROM public.access_profiles WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
        `);
        await audit?.('deleted', transaction);
        return 'deleted';
      });
    } catch (error) {
      // Corrida: alguém ligou um membro ao perfil entre a conferência e o DELETE (FK sem cascade).
      if (pgCode(error) === '23503') return 'in_use';
      throw error;
    }
  }

  async listMembers(scope: AccessScope): Promise<CompanyMemberAccess[]> {
    return this.database.withTenantScope(scope, async (transaction) => readMembers(transaction, scope, false));
  }

  async assignMemberProfile(scope: AccessScope, userId: string, profileId: string, check: (members: CompanyMemberAccess[]) => void | Promise<void>, audit?: StoreAudit<true>): Promise<boolean> {
    return this.database.withTenantScope(scope, async (transaction) => {
      const members = await readMembers(transaction, scope, true);
      if (!members.some((member) => member.userId === userId)) return false;
      await check(members);
      const updated = await (transaction as unknown as Client).execute(sql`
        UPDATE public.company_memberships SET access_profile_id = ${profileId}::uuid, updated_at = pg_catalog.now()
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND user_id::text = ${userId}
      `);
      if ((updated.rowCount ?? 1) <= 0) return false;
      await audit?.(true, transaction);
      return true;
    });
  }
}

async function selectProfile(transaction: DatabaseTransaction, scope: AccessScope, id: string, lock = false): Promise<ProfileRow | undefined> {
  const client = transaction as unknown as Client;
  const result = lock
    ? await client.execute(sql`
        SELECT id::text AS id, name, preset_key, is_system FROM public.access_profiles
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid FOR UPDATE`)
    : await client.execute(sql`
        SELECT id::text AS id, name, preset_key, is_system FROM public.access_profiles
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid`);
  return result.rows[0] as ProfileRow | undefined;
}

async function readMembers(transaction: DatabaseTransaction, scope: AccessScope, lock: boolean): Promise<CompanyMemberAccess[]> {
  const client = transaction as unknown as Client;
  const lockClause = lock ? sql`FOR UPDATE OF membership` : sql``;
  const rows = (await client.execute(sql`
    SELECT membership.user_id::text AS user_id, membership.role AS company_role, membership.status,
           membership.access_profile_id::text AS access_profile_id,
           CASE WHEN profile.is_system THEN profile.preset_key END AS preset_key,
           (SELECT tenant_membership.role FROM public.tenant_memberships AS tenant_membership
             WHERE tenant_membership.tenant_id = membership.tenant_id
               AND tenant_membership.user_id = membership.user_id
               AND tenant_membership.status = 'active' LIMIT 1) AS tenant_role
      FROM public.company_memberships AS membership
      LEFT JOIN public.access_profiles AS profile
        ON profile.tenant_id = membership.tenant_id AND profile.company_id = membership.company_id
       AND profile.id = membership.access_profile_id
     WHERE membership.tenant_id = ${scope.tenantId} AND membership.company_id = ${scope.companyId}
     ORDER BY membership.user_id
     ${lockClause}
  `)).rows as Array<{ user_id: string; company_role: string; status: string; access_profile_id: string | null; preset_key: string | null; tenant_role: string | null }>;
  return rows.map((row) => ({
    userId: row.user_id,
    companyRole: row.company_role,
    status: row.status,
    activeTenantRole: row.tenant_role,
    accessProfileId: row.access_profile_id,
    accessProfilePresetKey: row.preset_key,
  }));
}

async function writeGrantsAndScopes(client: Client, scope: AccessScope, profileId: string, input: AccessProfileInput): Promise<void> {
  for (const grant of input.grants) {
    await client.execute(sql`
      INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
      VALUES (${profileId}::uuid, ${scope.tenantId}, ${scope.companyId}, ${grant.resource}, ${sql.raw(textArray(grant.actions))}, ${grant.ownOnly})
    `);
  }
  for (const [type, ids] of [['bank_account', input.scopes.bankAccountIds], ['cost_center', input.scopes.costCenterIds]] as const) {
    if (ids === 'all') continue;
    for (const id of ids) {
      await client.execute(sql`
        INSERT INTO public.access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id)
        VALUES (${profileId}::uuid, ${scope.tenantId}, ${scope.companyId}, ${type}, ${id})
      `);
    }
  }
}

/** As ações já vêm validadas (só `view|create|edit|delete|approve`); viram um ARRAY literal seguro. */
function textArray(values: readonly string[]): string {
  if (values.some((value) => !/^[a-z]+$/u.test(value))) throw new Error('ACCESS_ACTION_INVALID');
  return `ARRAY[${values.map((value) => `'${value}'`).join(', ')}]::text[]`;
}

async function nameConflictAware<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (pgCode(error) === '23505') throw new AccessProfileConflictError('PROFILE_NAME_TAKEN', 'Já existe um perfil com este nome nesta empresa. Escolha outro nome.');
    throw error;
  }
}

function pgCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  if (typeof value.code === 'string') return value.code;
  return typeof value.cause?.code === 'string' ? value.cause.code : undefined;
}

/** Lista de texto como parâmetro `text[]` (cada id vai como valor, nunca no SQL). */
function boundTextArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::text[]`;
}
