import { sql } from 'drizzle-orm';

import { ACCESS_ACTIONS, ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from './access.types.js';
import { presetKeyForMembershipRole } from './presets.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { AccessAction, AccessGrant, AccessResource, AccessScopes, PresetProfileKey } from './access.types.js';

/**
 * Leitura dos perfis de acesso gravados (F1-C3). Tudo dentro de `withTenantScope`: o RLS de
 * company_memberships e access_* só mostra a empresa do escopo, então um perfil de outra empresa
 * nunca é lido, nem por engano de parâmetro.
 */
export type AccessScope = { tenantId: string; companyId: string };

export type StoredAccessProfile = {
  id: string;
  name: string;
  presetKey: PresetProfileKey | null;
  isSystem: boolean;
  grants: AccessGrant[];
  scopes: AccessScopes;
};

export interface AccessRepository {
  /** Perfil gravado no vínculo ATIVO do usuário com a empresa; null quando não há perfil gravado. */
  findMemberProfile(scope: AccessScope, userId: string): Promise<StoredAccessProfile | null>;
  /** Perfil pronto da empresa; null quando a empresa não tem o preset gravado. */
  findPresetProfile(scope: AccessScope, presetKey: PresetProfileKey): Promise<StoredAccessProfile | null>;
}

type ExecuteClient = { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }> };

type ProfileRow = { id: string; name: string; preset_key: string | null; is_system: boolean };
type GrantRow = { resource: string; actions: string[]; own_only: boolean };
type ScopeRow = { scope_type: string; scope_id: string };

export type DatabaseAccessRepositoryOptions = {
  /**
   * Fora de produção, sem banco (testes de rota sem Postgres), responde "sem perfil gravado" e o
   * serviço usa o perfil pronto do papel, como o membership em memória. Em produção, sem banco
   * a consulta falha (nunca libera acesso por falta de dado).
   */
  fallbackWhenDisconnected?: boolean;
};

export class DatabaseAccessRepository implements AccessRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly options: DatabaseAccessRepositoryOptions = {},
  ) {}

  async findMemberProfile(scope: AccessScope, userId: string): Promise<StoredAccessProfile | null> {
    if (await this.disconnected()) return null;
    return this.database.withTenantScope(scope, (transaction) => accessRepositoryIn(transaction).findMemberProfile(scope, userId));
  }

  async findPresetProfile(scope: AccessScope, presetKey: PresetProfileKey): Promise<StoredAccessProfile | null> {
    if (await this.disconnected()) return null;
    return this.database.withTenantScope(scope, (transaction) => accessRepositoryIn(transaction).findPresetProfile(scope, presetKey));
  }

  private async disconnected(): Promise<boolean> {
    if (!this.options.fallbackWhenDisconnected) return false;
    try {
      return (await this.database.health()).status !== 'connected';
    } catch {
      return true;
    }
  }
}

/** FIX-F7-W2C: a mesma leitura dentro da transação de quem chama (uma conexão por transação). A transação já está no escopo da empresa. */
export function accessRepositoryIn(transaction: DatabaseTransaction): AccessRepository {
  return {
    async findMemberProfile(scope, userId) {
      const result = await transaction.execute(sql`
        SELECT profile.id::text AS id, profile.name, profile.preset_key, profile.is_system
          FROM public.company_memberships AS membership
          JOIN public.access_profiles AS profile
            ON profile.tenant_id = membership.tenant_id
           AND profile.company_id = membership.company_id
           AND profile.id = membership.access_profile_id
         WHERE membership.tenant_id = ${scope.tenantId}
           AND membership.company_id = ${scope.companyId}
           AND membership.user_id::text = ${userId}
           AND membership.status = 'active'
         LIMIT 1
      `);
      return loadProfile(transaction, result.rows[0] as ProfileRow | undefined);
    },
    async findPresetProfile(scope, presetKey) {
      const result = await transaction.execute(sql`
        SELECT profile.id::text AS id, profile.name, profile.preset_key, profile.is_system
          FROM public.access_profiles AS profile
         WHERE profile.tenant_id = ${scope.tenantId}
           AND profile.company_id = ${scope.companyId}
           AND profile.is_system
           AND profile.preset_key = ${presetKey}
         LIMIT 1
      `);
      return loadProfile(transaction, result.rows[0] as ProfileRow | undefined);
    },
  };
}

export async function loadProfile(transaction: DatabaseTransaction, row: ProfileRow | undefined): Promise<StoredAccessProfile | null> {
  if (!row) return null;
  const client = transaction as unknown as ExecuteClient;
  const grants = await client.execute(sql`
    SELECT resource, actions, own_only
      FROM public.access_profile_grants
     WHERE profile_id = ${row.id}::uuid
     ORDER BY resource
  `);
  const scopes = await client.execute(sql`
    SELECT scope_type, scope_id
      FROM public.access_profile_scopes
     WHERE profile_id = ${row.id}::uuid
     ORDER BY scope_type, scope_id
  `);
  return toStoredProfile(row, grants.rows as GrantRow[], scopes.rows as ScopeRow[]);
}

export function toStoredProfile(row: ProfileRow, grants: GrantRow[], scopes: ScopeRow[]): StoredAccessProfile {
  const presetKey = (PRESET_PROFILE_KEYS as readonly string[]).includes(row.preset_key ?? '') ? row.preset_key as PresetProfileKey : null;
  return {
    id: row.id,
    name: row.name,
    presetKey,
    isSystem: row.is_system === true,
    grants: grants
      .filter((grant) => (ACCESS_RESOURCES as readonly string[]).includes(grant.resource))
      .map((grant) => ({
        resource: grant.resource as AccessResource,
        actions: (grant.actions ?? []).filter((action): action is AccessAction => (ACCESS_ACTIONS as readonly string[]).includes(action)),
        ownOnly: grant.own_only === true,
      })),
    scopes: toScopes(scopes),
  };
}

function toScopes(rows: ScopeRow[]): AccessScopes {
  const bank = rows.filter((row) => row.scope_type === 'bank_account').map((row) => row.scope_id);
  const cost = rows.filter((row) => row.scope_type === 'cost_center').map((row) => row.scope_id);
  return { bankAccountIds: bank.length > 0 ? bank : 'all', costCenterIds: cost.length > 0 ? cost : 'all' };
}

/**
 * Empresa nova (F1-C3, migração 20261201160000): grava os 8 perfis prontos e as concessões pela
 * função `dz23_private.provision_company_access_presets`, na MESMA transação que criou a empresa.
 * A transação precisa estar no escopo da empresa (dz23.tenant_id/dz23.company_id), senão a função
 * recusa. Funciona dentro ou fora de SAVEPOINT; chamar de novo não duplica.
 */
export async function provisionCompanyAccessPresets(client: unknown, scope: AccessScope): Promise<void> {
  await (client as ExecuteClient).execute(sql`
    SELECT dz23_private.provision_company_access_presets(${scope.tenantId}, ${scope.companyId})
  `);
}

/**
 * Liga o vínculo do membro ao perfil pronto do papel (presetKeyForMembershipRole), só quando ele
 * ainda não tem perfil gravado. Sem o preset na empresa, nada muda e o serviço usa o do papel.
 */
export async function assignMemberPresetProfile(
  client: unknown,
  input: AccessScope & { userId: string; tenantRole: string | null; companyRole: string },
): Promise<void> {
  const presetKey = presetKeyForMembershipRole(input.tenantRole, input.companyRole);
  await (client as ExecuteClient).execute(sql`
    UPDATE public.company_memberships AS membership
       SET access_profile_id = profile.id
      FROM public.access_profiles AS profile
     WHERE membership.tenant_id = ${input.tenantId}
       AND membership.company_id = ${input.companyId}
       AND membership.user_id::text = ${input.userId}
       AND membership.access_profile_id IS NULL
       AND profile.tenant_id = membership.tenant_id
       AND profile.company_id = membership.company_id
       AND profile.is_system
       AND profile.preset_key = ${presetKey}
  `);
}

/**
 * F1-FIX5 item 2.1: o papel da pessoa na empresa mudou. Lê, na transação recebida (escopo da
 * empresa), o papel ATUAL (empresa e inquilino ativo) para que, depois da troca, o chamador ligue o
 * perfil pronto novo com `reassignMemberPresetAfterRoleChange`.
 */
export async function readMemberPresetKey(
  client: unknown,
  input: AccessScope & { userId: string },
): Promise<PresetProfileKey | null> {
  const result = await (client as ExecuteClient).execute(sql`
    SELECT membership.role AS company_role,
           CASE WHEN tenant.status = 'active' THEN tenant.role END AS tenant_role
      FROM public.company_memberships AS membership
      LEFT JOIN public.tenant_memberships AS tenant
        ON tenant.tenant_id = membership.tenant_id
       AND tenant.user_id = membership.user_id
     WHERE membership.tenant_id = ${input.tenantId}
       AND membership.company_id = ${input.companyId}
       AND membership.user_id::text = ${input.userId}
     LIMIT 1
  `);
  const row = result.rows[0] as { company_role?: string | null; tenant_role?: string | null } | undefined;
  if (!row?.company_role) return null;
  return presetKeyForMembershipRole(row.tenant_role ?? null, row.company_role);
}

/**
 * F1-FIX5 item 2.1: depois da troca de papel, se o perfil gravado é o perfil PRONTO do papel
 * anterior (ou não há perfil), passa a ser o pronto do papel novo — rebaixar um administrador
 * para vendedor tira o acesso de administrador. Perfil próprio da empresa, ou pronto de outro
 * papel atribuído à mão, fica como está. Mesma transação da troca.
 */
export async function reassignMemberPresetAfterRoleChange(
  client: unknown,
  input: AccessScope & { userId: string; previousPresetKey: PresetProfileKey | null },
): Promise<void> {
  const nextPresetKey = await readMemberPresetKey(client, input);
  if (!nextPresetKey || nextPresetKey === input.previousPresetKey) return;
  if (await linkMemberToNextPreset(client, input, nextPresetKey)) return;
  // Nada mudou. Se o perfil pronto do papel novo existe, foi de propósito (perfil próprio da
  // empresa ou pronto de outro papel atribuído à mão): fica como está.
  if (await systemPresetExists(client, input, nextPresetKey)) return;
  // F1-FIX9 item 6: a empresa não tem o perfil pronto do papel novo (empresa antiga ou
  // provisionamento que falhou). Provisiona na mesma transação (idempotente) e tenta de novo.
  await provisionCompanyAccessPresets(client, input);
  if (await linkMemberToNextPreset(client, input, nextPresetKey)) return;
  if (await systemPresetExists(client, input, nextPresetKey)) return;
  // Falha fechada: deixar o perfil do papel anterior valendo daria acesso que o papel novo não tem.
  throw new AccessPresetMissingError();
}

/**
 * F1-FIX12 item 4: a empresa não tem o perfil pronto do papel novo nem depois do provisionamento.
 * Erro tratado (409, código estável, mensagem em português, sem id da empresa): a troca de papel
 * foi desfeita inteira e quem chamou recebe a explicação, não um 500 genérico.
 */
export class AccessPresetMissingError extends Error {
  readonly code = 'ACCESS_PRESET_MISSING';
  readonly statusCode = 409;

  constructor() {
    super('Não foi possível trocar o papel: a empresa ainda não tem o perfil de acesso pronto para ele. Nada foi alterado; tente de novo em instantes ou fale com o suporte.');
    this.name = 'AccessPresetMissingError';
  }
}

/** UPDATE da troca: devolve verdadeiro quando o vínculo passou para o perfil pronto novo. */
async function linkMemberToNextPreset(
  client: unknown,
  input: AccessScope & { userId: string; previousPresetKey: PresetProfileKey | null },
  nextPresetKey: PresetProfileKey,
): Promise<boolean> {
  const result = await (client as ExecuteClient).execute(sql`
    UPDATE public.company_memberships AS membership
       SET access_profile_id = next_profile.id
      FROM public.access_profiles AS next_profile
     WHERE membership.tenant_id = ${input.tenantId}
       AND membership.company_id = ${input.companyId}
       AND membership.user_id::text = ${input.userId}
       AND next_profile.tenant_id = membership.tenant_id
       AND next_profile.company_id = membership.company_id
       AND next_profile.is_system
       AND next_profile.preset_key = ${nextPresetKey}
       AND (
         membership.access_profile_id IS NULL
         OR membership.access_profile_id IN (
           SELECT previous_profile.id
             FROM public.access_profiles AS previous_profile
            WHERE previous_profile.tenant_id = membership.tenant_id
              AND previous_profile.company_id = membership.company_id
              AND previous_profile.is_system
              AND previous_profile.preset_key = ${input.previousPresetKey ?? ''}
         )
       )
    RETURNING membership.user_id
  `);
  return result.rows.length > 0;
}

async function systemPresetExists(client: unknown, scope: AccessScope, presetKey: PresetProfileKey): Promise<boolean> {
  const result = await (client as ExecuteClient).execute(sql`
    SELECT profile.id
      FROM public.access_profiles AS profile
     WHERE profile.tenant_id = ${scope.tenantId}
       AND profile.company_id = ${scope.companyId}
       AND profile.is_system
       AND profile.preset_key = ${presetKey}
     LIMIT 1
  `);
  return result.rows.length > 0;
}

export type TenantMemberPresetSnapshot = { companyId: string; previousPresetKey: PresetProfileKey | null };

/**
 * F1-FIX6 item 4: antes de trocar o papel da pessoa no INQUILINO, guarda o preset atual dela em
 * cada empresa do inquilino. Roda no escopo de inquilino (`dz23.company_id` vazio), em que a
 * leitura de `company_memberships` e `tenant_memberships` cobre o inquilino inteiro.
 */
export async function readTenantMemberPresetKeys(
  client: unknown,
  input: { tenantId: string; userId: string },
): Promise<TenantMemberPresetSnapshot[]> {
  const result = await (client as ExecuteClient).execute(sql`
    SELECT membership.company_id::text AS company_id
      FROM public.company_memberships AS membership
     WHERE membership.tenant_id = ${input.tenantId}
       AND membership.user_id::text = ${input.userId}
     ORDER BY membership.company_id
  `);
  const snapshots: TenantMemberPresetSnapshot[] = [];
  for (const row of result.rows as Array<{ company_id: string }>) {
    snapshots.push({
      companyId: row.company_id,
      previousPresetKey: await readMemberPresetKey(client, { tenantId: input.tenantId, companyId: row.company_id, userId: input.userId }),
    });
  }
  return snapshots;
}

/**
 * F1-FIX6 item 4: depois da troca de papel no inquilino, aplica em CADA empresa a regra da FIX5
 * (`reassignMemberPresetAfterRoleChange`), na mesma transação. A RLS de `access_profiles` e do
 * UPDATE de `company_memberships` exige a empresa em `dz23.company_id`: ela é ligada (SET LOCAL)
 * só para a troca daquela empresa e volta ao valor anterior logo depois, para o resto da
 * transação seguir no escopo de inquilino.
 */
export async function reassignTenantMemberPresetsAfterRoleChange(
  client: unknown,
  input: { tenantId: string; userId: string; snapshots: readonly TenantMemberPresetSnapshot[] },
): Promise<void> {
  const executor = client as ExecuteClient;
  const current = await executor.execute(sql`SELECT pg_catalog.current_setting('dz23.company_id', true) AS company_id`);
  const previousCompany = (current.rows[0] as { company_id?: string | null } | undefined)?.company_id ?? '';
  // Sem finally: se algo falhar, a transação já está perdida e é desfeita inteira.
  for (const snapshot of input.snapshots) {
    await executor.execute(sql`SELECT pg_catalog.set_config('dz23.company_id', ${snapshot.companyId}, true)`);
    await reassignMemberPresetAfterRoleChange(client, {
      tenantId: input.tenantId,
      companyId: snapshot.companyId,
      userId: input.userId,
      previousPresetKey: snapshot.previousPresetKey,
    });
  }
  await executor.execute(sql`SELECT pg_catalog.set_config('dz23.company_id', ${previousCompany}, true)`);
}
