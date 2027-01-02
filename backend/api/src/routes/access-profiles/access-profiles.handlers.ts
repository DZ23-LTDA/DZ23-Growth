import { z } from 'zod';

import { accessResourceLabel, requireAccess } from '../../access-control/require-access.js';
import { ACCESS_ACTIONS, ACCESS_RESOURCES, supportsOwnOnly } from '../../access-control/access.types.js';
import { presetKeyForMembershipRole, TENANT_ROLE_PRESETS } from '../../access-control/presets.js';
import { successResponse } from '../../core/responses.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessScope, StoredAccessProfile } from '../../access-control/access.repository.js';
import type { AccessProfileInput, AccessProfileStore, CompanyMemberAccess } from '../../access-control/access-profile.store.js';
import type { AuditEvent, AuditSink } from '../../audit-trail/index.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { AccountChangeService } from '../../auth/account-changes/account-change.service.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { EffectiveAccess } from '../../access-control/access.types.js';

/**
 * F1-C4: gestão dos perfis de acesso da empresa da sessão. Toda rota exige `users.edit`
 * (decidido pelo AccessService). Perfil pronto não muda nem sai (409); perfil em uso não sai
 * (409 PROFILE_IN_USE); a empresa nunca fica sem dono (409 LAST_OWNER); só um dono dá o perfil
 * "Dono" ou mexe em quem é dono. Toda mudança vai para a trilha (access.profile.* /
 * access.member.assign).
 *
 * F1-FIX3 item 6: o evento é gravado na MESMA transação da mudança; se a trilha falhar, nada muda.
 * F1-FIX3 item 10 (sem escalada): quem não é dono só cria/edita perfil contido no próprio acesso
 * (403 ACCESS_GRANT_EXCEEDS_OWN) e não troca o próprio perfil (403 ACCESS_SELF_ASSIGNMENT).
 * F1-FIX4 item 2: nem ATRIBUI a outro um perfil maior que o próprio acesso (403 ACCESS_GRANT_EXCEEDS_OWN).
 *
 * Mudar as permissões de alguém (editar o perfil ou trocar a pessoa de perfil) encerra as sessões dela neste grupo de
 * empresas e revoga as chaves de API que ela criou nesta empresa, na mesma transação, como a mudança de papel. Fica só
 * a sessão de quem fez a mudança. Mudar só o nome do perfil não encerra nada. Perfil com gente não sai, então a
 * exclusão não atinge ninguém.
 */
export type AccessProfileRouteDependencies = {
  store: AccessProfileStore;
  audit: AuditSink;
  /** O mesmo armazenamento, preso à transação da mudança de acesso (sem banco, o de sempre). */
  storeIn(database: DatabaseService | undefined): AccessProfileStore;
  accounts(): Pick<AccountChangeService, 'changeAccess'>;
};

export class AccessProfileRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'AccessProfileRouteError';
  }
}

const idSchema = z.string().trim().min(1).max(200);
const grantSchema = z.object({
  resource: z.enum(ACCESS_RESOURCES),
  actions: z.array(z.enum(ACCESS_ACTIONS)).min(1).max(ACCESS_ACTIONS.length),
  ownOnly: z.boolean().default(false),
}).strict();
const scopeListSchema = z.union([z.literal('all'), z.array(idSchema).min(1).max(200)]);
const profileBodySchema = z.object({
  name: z.string().trim().min(1).max(80),
  grants: z.array(grantSchema).max(ACCESS_RESOURCES.length),
  scopes: z.object({ bankAccountIds: scopeListSchema, costCenterIds: scopeListSchema }).strict()
    .default({ bankAccountIds: 'all', costCenterIds: 'all' }),
}).strict().superRefine((body, context) => {
  const resources = body.grants.map((grant) => grant.resource);
  if (new Set(resources).size !== resources.length) {
    context.addIssue({ code: 'custom', path: ['grants'], message: 'Cada recurso aparece uma vez só.' });
  }
});
const profileParamsSchema = z.object({ id: idSchema }).strict();
const memberParamsSchema = z.object({ userId: idSchema }).strict();
const memberBodySchema = z.object({ profileId: idSchema }).strict();

function normalizeInput(body: z.infer<typeof profileBodySchema>): AccessProfileInput {
  return {
    name: body.name,
    grants: body.grants.map((grant) => ({
      resource: grant.resource,
      // Ordem canônica de ACCESS_ACTIONS, sem repetição.
      actions: ACCESS_ACTIONS.filter((action) => grant.actions.includes(action)),
      ownOnly: grant.ownOnly,
    })),
    scopes: {
      bankAccountIds: body.scopes.bankAccountIds === 'all' ? 'all' : [...new Set(body.scopes.bankAccountIds)],
      costCenterIds: body.scopes.costCenterIds === 'all' ? 'all' : [...new Set(body.scopes.costCenterIds)],
    },
  };
}

/** "Só os próprios" não existe nas áreas da empresa inteira: nada ali é de uma pessoa. Recusa com os nomes das áreas. */
function assertOwnOnlySupported(input: Pick<AccessProfileInput, 'grants'>): void {
  const refused = input.grants.filter((grant) => grant.ownOnly && !supportsOwnOnly(grant.resource)).map((grant) => accessResourceLabel(grant.resource));
  if (refused.length === 0) return;
  throw new AccessProfileRouteError(
    'ACCESS_OWN_ONLY_UNSUPPORTED',
    `"Só os próprios registros" não vale para ${refused.join(', ')}: são áreas da empresa inteira. Escolha liberar a área toda ou tirar o acesso.`,
    400,
  );
}

async function authorize(request: FastifyRequest) {
  const access = await requireAccess(request, { resource: 'users', action: 'edit' });
  const membership = request.membershipContext!;
  const scope: AccessScope = { tenantId: membership.tenantId, companyId: membership.companyId! };
  return { access, scope };
}

function toJson(profile: StoredAccessProfile, memberCount?: number) {
  return {
    id: profile.id,
    name: profile.name,
    presetKey: profile.presetKey,
    isSystem: profile.isSystem,
    grants: profile.grants,
    scopes: profile.scopes,
    ...(memberCount !== undefined ? { memberCount } : {}),
  };
}

/**
 * F1-FIX3 item 6: grava o evento dentro da transação da mudança. No banco usa a gravação
 * transacional da trilha; sem transação (repositório em memória) grava antes de confirmar.
 */
function auditInTransaction(request: FastifyRequest, audit: AuditSink, event: AuditEvent) {
  return async (transaction?: DatabaseTransaction): Promise<void> => {
    if (transaction && audit.recordInTransaction) {
      await audit.recordInTransaction(request, event, transaction);
      return;
    }
    await audit.record(request, event);
  };
}

/**
 * F1-FIX3 item 10: cada concessão do perfil novo cabe no acesso de quem pede (mesmo recurso, só
 * ações que ele tem, "só os seus" se ele só vê os dele) e os escopos não passam dos dele. O dono
 * (perfil pronto "Dono": dono da empresa ou do inquilino) não tem esse limite.
 */
export function profileExceedsOwnAccess(access: EffectiveAccess, input: Pick<AccessProfileInput, 'grants' | 'scopes'>): boolean {
  if (access.isOwner) return false;
  for (const grant of input.grants) {
    const own = access.grants.find((item) => item.resource === grant.resource);
    if (!own) return true;
    if (grant.actions.some((action) => !own.actions.includes(action))) return true;
    if (own.ownOnly && !grant.ownOnly) return true;
  }
  for (const key of ['bankAccountIds', 'costCenterIds'] as const) {
    const own = access.scopes[key];
    if (own === 'all') continue;
    const wanted = input.scopes[key];
    if (wanted === 'all' || wanted.some((id) => !own.includes(id))) return true;
  }
  return false;
}

/**
 * F1-FIX5 item 2.6: conta bancária e centro de custo do escopo precisam ser DESTA empresa (id de
 * outra empresa, ou inventado, nunca entra no perfil). Senão, 400.
 */
async function assertScopeIdsOfCompany(dependencies: AccessProfileRouteDependencies, scope: AccessScope, input: AccessProfileInput): Promise<void> {
  const unknown = await dependencies.store.unknownScopeIds(scope, input.scopes);
  if (unknown.bankAccountIds.length === 0 && unknown.costCenterIds.length === 0) return;
  throw new AccessProfileRouteError(
    'ACCESS_SCOPE_UNKNOWN',
    'A conta bancária ou o centro de custo escolhido não é desta empresa. Escolha uma conta ou um centro de custo da lista.',
    400,
  );
}

const grantExceedsOwn = () => new AccessProfileRouteError(
  'ACCESS_GRANT_EXCEEDS_OWN',
  'Você só pode criar ou editar perfis com permissões e contas que você mesmo tem. Peça ao dono da empresa.',
  403,
);

function auditSnapshot(profile: StoredAccessProfile) {
  return { name: profile.name, grants: profile.grants, scopes: profile.scopes };
}

const systemImmutable = () => new AccessProfileRouteError('PROFILE_SYSTEM_IMMUTABLE', 'Perfil pronto não muda nem pode ser excluído. Crie um perfil próprio a partir dele.', 409);
const profileNotFound = () => new AccessProfileRouteError('PROFILE_NOT_FOUND', 'Perfil não encontrado nesta empresa.', 404);

export async function handleListAccessProfiles(request: FastifyRequest, dependencies: AccessProfileRouteDependencies): Promise<SuccessResponse<{ items: ReturnType<typeof toJson>[] }>> {
  const { scope } = await authorize(request);
  const profiles = await dependencies.store.listProfiles(scope);
  return successResponse({ items: profiles.map((profile) => toJson(profile, profile.memberCount)) }, request.id);
}

export async function handleCreateAccessProfile(request: FastifyRequest, reply: FastifyReply, dependencies: AccessProfileRouteDependencies) {
  const { access, scope } = await authorize(request);
  const input = normalizeInput(profileBodySchema.parse(request.body));
  assertOwnOnlySupported(input);
  if (profileExceedsOwnAccess(access, input)) throw grantExceedsOwn();
  await assertScopeIdsOfCompany(dependencies, scope, input);
  const created = await dependencies.store.createProfile(scope, input, (profile, transaction) => auditInTransaction(request, dependencies.audit, {
    action: 'access.profile.create', resource: 'access_profiles', recordId: profile.id,
    summary: `Perfil de acesso "${profile.name}" criado`, after: auditSnapshot(profile),
  })(transaction));
  return reply.code(201).send(successResponse(toJson(created), request.id));
}

export async function handleUpdateAccessProfile(request: FastifyRequest, dependencies: AccessProfileRouteDependencies) {
  const { access, scope } = await authorize(request);
  const { id } = profileParamsSchema.parse(request.params);
  const input = normalizeInput(profileBodySchema.parse(request.body));
  const before = await dependencies.store.getProfile(scope, id);
  if (!before) throw profileNotFound();
  if (before.isSystem) throw systemImmutable();
  assertOwnOnlySupported(input);
  if (profileExceedsOwnAccess(access, input)) throw grantExceedsOwn();
  await assertScopeIdsOfCompany(dependencies, scope, input);
  const holders = async (store: AccessProfileStore) => profileHolders(await store.listMembers(scope), id);
  const result = await dependencies.accounts().changeAccess({
    ...changeAuthor(request, scope),
    candidates: samePermissions(before, input) ? [] : await holders(dependencies.store),
    change: (database, endAccess) => {
      const store = dependencies.storeIn(database);
      return store.updateProfile(scope, id, input, async (profile, previous, transaction) => {
        await auditInTransaction(request, dependencies.audit, {
          action: 'access.profile.update', resource: 'access_profiles', recordId: id,
          summary: `Perfil de acesso "${profile.name}" alterado`, before: auditSnapshot(previous), after: auditSnapshot(profile),
        })(transaction);
        if (!samePermissions(previous, profile)) await endAccess(await holders(store));
      });
    },
  });
  if (result === 'not_found') throw profileNotFound();
  if (result === 'system') throw systemImmutable();
  return successResponse(toJson(result), request.id);
}

export async function handleDeleteAccessProfile(request: FastifyRequest, dependencies: AccessProfileRouteDependencies) {
  const { scope } = await authorize(request);
  const { id } = profileParamsSchema.parse(request.params);
  const before = await dependencies.store.getProfile(scope, id);
  if (!before) throw profileNotFound();
  const result = await dependencies.store.deleteProfile(scope, id, (_deleted, transaction) => auditInTransaction(request, dependencies.audit, {
    action: 'access.profile.delete', resource: 'access_profiles', recordId: id,
    summary: `Perfil de acesso "${before.name}" excluído`, before: auditSnapshot(before),
  })(transaction));
  if (result === 'not_found') throw profileNotFound();
  if (result === 'system') throw systemImmutable();
  if (result === 'in_use') {
    throw new AccessProfileRouteError('PROFILE_IN_USE', 'Este perfil está em uso. Troque o perfil dos membros que o usam antes de excluir.', 409);
  }
  return successResponse({ deleted: true as const, id }, request.id);
}

/** Perfil pronto efetivo, na mesma ordem do AccessService (papel do inquilino, perfil gravado, papel da empresa); perfil próprio = null. */
function memberPresetKey(member: CompanyMemberAccess): string | null {
  if (member.activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, member.activeTenantRole)) return TENANT_ROLE_PRESETS[member.activeTenantRole]!;
  if (member.accessProfileId) return member.accessProfilePresetKey;
  return presetKeyForMembershipRole(null, member.companyRole);
}

/** Dono efetivo: só com vínculo ativo. */
export function memberIsOwner(member: CompanyMemberAccess): boolean {
  return member.status === 'active' && memberPresetKey(member) === 'dono';
}

/** Quem recebe as permissões deste perfil: vínculo ativo que não é mandado pelo papel no grupo de empresas. */
function profileHolders(members: CompanyMemberAccess[], profileId: string): string[] {
  return members
    .filter((member) => member.status === 'active' && member.accessProfileId === profileId
      && !(member.activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, member.activeTenantRole)))
    .map((member) => member.userId);
}

type Permissions = Pick<AccessProfileInput, 'grants' | 'scopes'>;

/** O valor como texto, sem depender da ordem das listas nem dos campos. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return `{${Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).sort().join(',')}}`;
}

/** Mesmas permissões e contas, em qualquer ordem. Compara tudo o que houver nelas: campo ou lista nova já entra sozinha. */
export function samePermissions(left: Permissions, right: Permissions): boolean {
  const all = ({ grants, scopes }: Permissions) => canonical({ grants, scopes });
  return all(left) === all(right);
}

function changeAuthor(request: FastifyRequest, scope: AccessScope) {
  return { ...scope, actorId: request.actor!.id, actorSessionId: request.authContext?.sessionId, requestId: request.id };
}

export async function handleAssignMemberProfile(request: FastifyRequest, dependencies: AccessProfileRouteDependencies) {
  const { access, scope } = await authorize(request);
  const { userId } = memberParamsSchema.parse(request.params);
  const { profileId } = memberBodySchema.parse(request.body);
  // F1-FIX3 item 10: ninguém troca o próprio perfil, exceto o dono.
  if (userId === request.actor?.id && !access.isOwner) {
    throw new AccessProfileRouteError('ACCESS_SELF_ASSIGNMENT', 'Você não pode trocar o seu próprio perfil de acesso. Peça ao dono da empresa.', 403);
  }
  const profile = await dependencies.store.getProfile(scope, profileId);
  if (!profile) throw profileNotFound();
  const grantsOwner = profile.isSystem && profile.presetKey === 'dono';
  // PEND-331: o Contador registra a decisão fiscal da empresa; quem dá e quem tira o perfil é o dono.
  const grantsAccountant = profile.isSystem && profile.presetKey === 'contador';
  // F1-FIX4 item 2: dar a outro um perfil (pronto ou próprio) maior que o próprio acesso também é
  // escalada (dois gestores combinados se promoveriam). Só o dono atribui além do que tem. O perfil
  // "Dono" segue a regra própria abaixo (ACCESS_OWNER_REQUIRED).
  if (!grantsOwner && profileExceedsOwnAccess(access, profile)) {
    throw new AccessProfileRouteError(
      'ACCESS_GRANT_EXCEEDS_OWN',
      'Você só pode dar a outra pessoa um perfil com permissões e contas que você mesmo tem. Peça ao dono da empresa.',
      403,
    );
  }
  let previousProfileId: string | null = null;

  const assigned = await dependencies.accounts().changeAccess({
    ...changeAuthor(request, scope),
    candidates: [userId],
    change: (database, endAccess) => dependencies.storeIn(database).assignMemberProfile(scope, userId, profile.id, (members) => {
    const target = members.find((member) => member.userId === userId)!;
    previousProfileId = target.accessProfileId;
    if (target.activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, target.activeTenantRole)) {
      throw new AccessProfileRouteError('MEMBER_PROFILE_FROM_TENANT_ROLE', 'O acesso deste membro vem do papel dele no grupo de empresas (dono ou administrador) e não muda por perfil.', 409);
    }
    const targetIsOwner = memberIsOwner(target);
    if ((grantsOwner || targetIsOwner) && !access.isOwner) {
      throw new AccessProfileRouteError('ACCESS_OWNER_REQUIRED', 'Só um dono pode dar o perfil Dono ou mudar o perfil de outro dono.', 403);
    }
    if ((grantsAccountant || memberPresetKey(target) === 'contador') && !access.isOwner) {
      throw new AccessProfileRouteError('ACCESS_ACCOUNTANT_OWNER_REQUIRED', 'Só um dono pode dar ou tirar o perfil Contador.', 403);
    }
    if (targetIsOwner && !grantsOwner && !members.some((member) => member.userId !== userId && memberIsOwner(member))) {
      throw new AccessProfileRouteError('LAST_OWNER', 'A empresa precisa de pelo menos um dono. Dê o perfil Dono a outra pessoa antes.', 409);
    }
  }, async (_assigned, transaction) => {
    await auditInTransaction(request, dependencies.audit, {
      action: 'access.member.assign', resource: 'company_memberships', recordId: userId,
      summary: `Perfil de acesso do membro trocado para "${profile.name}"`,
      before: { profileId: previousProfileId }, after: { profileId: profile.id, profileName: profile.name },
    })(transaction);
    if (previousProfileId !== profile.id) await endAccess([userId]);
  }),
  });
  if (!assigned) throw new AccessProfileRouteError('MEMBER_NOT_FOUND', 'Membro não encontrado nesta empresa.', 404);

  return successResponse({ userId, profileId: profile.id, profileName: profile.name }, request.id);
}
