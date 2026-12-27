import { randomUUID } from 'node:crypto';

import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../../api/src/access-control/access.types.js';
import { AccessProfileConflictError } from '../../api/src/access-control/access-profile.store.js';

import type { AccessScope, StoredAccessProfile } from '../../api/src/access-control/access.repository.js';
import type {
  AccessProfileInput,
  AccessProfileStore,
  CompanyMemberAccess,
  ListedAccessProfile,
  ProfileDeleteResult,
  ProfileMutationResult,
  StoreAudit,
  UpdateAudit,
} from '../../api/src/access-control/access-profile.store.js';
import type { AccessGrant, AccessScopes, PresetProfileKey } from '../../api/src/access-control/access.types.js';

/*
 * F1-C3/C4: repositório de perfis em memória para os testes de handler (sem banco). Mesmo contrato
 * do DatabaseAccessRepository: perfis por empresa, vínculo do membro com o perfil gravado e os
 * 8 perfis prontos criados por `seedPresets`.
 */
export type MemoryMember = {
  userId: string;
  companyRole: string;
  status: string;
  tenantRole: string | null;
  tenantStatus: string;
  accessProfileId: string | null;
};

type ProfileRow = StoredAccessProfile & AccessScope;

export class InMemoryAccessRepository {
  readonly profiles: ProfileRow[] = [];
  readonly members: Array<MemoryMember & AccessScope> = [];
  readonly calls: string[] = [];

  seedPresets(scope: AccessScope): Record<PresetProfileKey, string> {
    const ids = {} as Record<PresetProfileKey, string>;
    for (const key of PRESET_PROFILE_KEYS) {
      const preset = PRESET_PROFILES[key];
      const id = randomUUID();
      ids[key] = id;
      this.profiles.push({
        ...scope,
        id,
        name: preset.name,
        presetKey: key,
        isSystem: true,
        grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
        scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
      });
    }
    return ids;
  }

  addProfile(scope: AccessScope, input: { name: string; grants: AccessGrant[]; scopes?: AccessScopes }): string {
    const id = randomUUID();
    this.profiles.push({
      ...scope,
      id,
      name: input.name,
      presetKey: null,
      isSystem: false,
      grants: input.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
      scopes: input.scopes ?? { bankAccountIds: 'all', costCenterIds: 'all' },
    });
    return id;
  }

  addMember(scope: AccessScope, member: Partial<MemoryMember> & { userId: string; companyRole: string }): void {
    this.members.push({
      ...scope,
      status: 'active',
      tenantRole: null,
      tenantStatus: 'active',
      accessProfileId: null,
      ...member,
    });
  }

  async findMemberProfile(scope: AccessScope, userId: string): Promise<StoredAccessProfile | null> {
    this.calls.push(`findMemberProfile:${userId}`);
    const member = this.members.find((item) => sameScope(item, scope) && item.userId === userId && item.status === 'active');
    if (!member?.accessProfileId) return null;
    return this.copy(this.profiles.find((profile) => sameScope(profile, scope) && profile.id === member.accessProfileId));
  }

  async findPresetProfile(scope: AccessScope, presetKey: PresetProfileKey): Promise<StoredAccessProfile | null> {
    this.calls.push(`findPresetProfile:${presetKey}`);
    return this.copy(this.profiles.find((profile) => sameScope(profile, scope) && profile.isSystem && profile.presetKey === presetKey));
  }

  protected copy(profile: ProfileRow | undefined): StoredAccessProfile | null {
    if (!profile) return null;
    return {
      id: profile.id,
      name: profile.name,
      presetKey: profile.presetKey,
      isSystem: profile.isSystem,
      grants: profile.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
      scopes: {
        bankAccountIds: profile.scopes.bankAccountIds === 'all' ? 'all' : [...profile.scopes.bankAccountIds],
        costCenterIds: profile.scopes.costCenterIds === 'all' ? 'all' : [...profile.scopes.costCenterIds],
      },
    };
  }
}

export function sameScope(left: AccessScope, right: AccessScope): boolean {
  return left.tenantId === right.tenantId && left.companyId === right.companyId;
}

/** F1-C4: mesmo contrato do DatabaseAccessProfileStore, em memória. */
export class InMemoryAccessStore extends InMemoryAccessRepository implements AccessProfileStore {
  /** F1-FIX5 item 2.6: contas e centros de custo que existem em cada empresa. */
  private readonly scopeIds: Array<AccessScope & { bankAccountIds: string[]; costCenterIds: string[] }> = [];

  seedScopeIds(scope: AccessScope, ids: { bankAccountIds?: string[]; costCenterIds?: string[] }): void {
    this.scopeIds.push({ ...scope, bankAccountIds: ids.bankAccountIds ?? [], costCenterIds: ids.costCenterIds ?? [] });
  }

  async unknownScopeIds(scope: AccessScope, scopes: AccessScopes): Promise<{ bankAccountIds: string[]; costCenterIds: string[] }> {
    const known = this.scopeIds.filter((item) => sameScope(item, scope));
    const has = (key: 'bankAccountIds' | 'costCenterIds', id: string) => known.some((item) => item[key].includes(id));
    return {
      bankAccountIds: scopes.bankAccountIds === 'all' ? [] : scopes.bankAccountIds.filter((id) => !has('bankAccountIds', id)),
      costCenterIds: scopes.costCenterIds === 'all' ? [] : scopes.costCenterIds.filter((id) => !has('costCenterIds', id)),
    };
  }

  async listProfiles(scope: AccessScope): Promise<ListedAccessProfile[]> {
    return this.profiles
      .filter((profile) => sameScope(profile, scope))
      .map((profile) => ({
        ...this.copy(profile)!,
        memberCount: this.members.filter((member) => sameScope(member, scope) && member.accessProfileId === profile.id && member.status === 'active').length,
      }));
  }

  async getProfile(scope: AccessScope, id: string): Promise<StoredAccessProfile | null> {
    return this.copy(this.profiles.find((profile) => sameScope(profile, scope) && profile.id === id));
  }

  // F1-FIX3 item 6: como no banco, a auditoria roda "dentro da transação": se lançar, nada muda.
  async createProfile(scope: AccessScope, input: AccessProfileInput, audit?: StoreAudit<StoredAccessProfile>): Promise<StoredAccessProfile> {
    if (this.profiles.some((profile) => sameScope(profile, scope) && profile.name === input.name)) {
      throw new AccessProfileConflictError('PROFILE_NAME_TAKEN', 'Já existe um perfil com este nome nesta empresa. Escolha outro nome.');
    }
    const id = this.addProfile(scope, input);
    const created = (await this.getProfile(scope, id))!;
    try {
      await audit?.(created);
    } catch (error) {
      this.profiles.splice(this.profiles.findIndex((profile) => profile.id === id), 1);
      throw error;
    }
    return created;
  }

  async updateProfile(scope: AccessScope, id: string, input: AccessProfileInput, audit?: UpdateAudit): Promise<ProfileMutationResult> {
    const profile = this.profiles.find((item) => sameScope(item, scope) && item.id === id);
    if (!profile) return 'not_found';
    if (profile.isSystem) return 'system';
    if (this.profiles.some((item) => sameScope(item, scope) && item.id !== id && item.name === input.name)) {
      throw new AccessProfileConflictError('PROFILE_NAME_TAKEN', 'Já existe um perfil com este nome nesta empresa. Escolha outro nome.');
    }
    const before = this.copy(profile)!;
    const previous = { name: profile.name, grants: profile.grants, scopes: profile.scopes };
    profile.name = input.name;
    profile.grants = input.grants.map((grant) => ({ ...grant, actions: [...grant.actions] }));
    profile.scopes = input.scopes;
    const updated = (await this.getProfile(scope, id))!;
    try {
      await audit?.(updated, before);
    } catch (error) {
      Object.assign(profile, previous);
      throw error;
    }
    return updated;
  }

  async deleteProfile(scope: AccessScope, id: string, audit?: StoreAudit<'deleted'>): Promise<ProfileDeleteResult> {
    const index = this.profiles.findIndex((item) => sameScope(item, scope) && item.id === id);
    if (index < 0) return 'not_found';
    if (this.profiles[index]!.isSystem) return 'system';
    if (this.members.some((member) => sameScope(member, scope) && member.accessProfileId === id)) return 'in_use';
    await audit?.('deleted');
    this.profiles.splice(index, 1);
    return 'deleted';
  }

  async listMembers(scope: AccessScope): Promise<CompanyMemberAccess[]> {
    return this.members.filter((member) => sameScope(member, scope)).map((member) => {
      const profile = this.profiles.find((item) => item.id === member.accessProfileId);
      return {
        userId: member.userId,
        companyRole: member.companyRole,
        status: member.status,
        activeTenantRole: member.tenantStatus === 'active' ? member.tenantRole : null,
        accessProfileId: member.accessProfileId,
        accessProfilePresetKey: profile?.isSystem ? profile.presetKey : null,
      };
    });
  }

  async assignMemberProfile(scope: AccessScope, userId: string, profileId: string, check: (members: CompanyMemberAccess[]) => void | Promise<void>, audit?: StoreAudit<true>): Promise<boolean> {
    const member = this.members.find((item) => sameScope(item, scope) && item.userId === userId);
    if (!member) return false;
    await check(await this.listMembers(scope));
    await audit?.(true);
    member.accessProfileId = profileId;
    return true;
  }
}
