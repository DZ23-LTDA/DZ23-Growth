import { sql } from 'drizzle-orm';

import { decideAccess } from '../access-control/access-policy.js';
import { accessRepositoryIn } from '../access-control/access.repository.js';
import { AccessService } from '../access-control/access.service.js';
import { effectiveMembershipRole } from '../membership/context/effective-role.js';
import { COMPANY_ROLE_PERMISSIONS, membershipRoleToActorRole } from '../security/rbac/index.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { InboxScope } from './inbox.types.js';

/** FIX-F7-W2B: quem pode ser responsável por uma conversa. Os nomes para mostrar na tela já vêm de GET /api/users. */
export type InboxPerson = { id: string; name: string };

export interface InboxPeople {
  /** Dos ativos na empresa, quem pode ver E mexer numa conversa que seja sua. `ids` limita a busca. */
  attendants(scope: InboxScope, ids?: readonly string[]): Promise<InboxPerson[]>;
}

export type InboxPersonRow = InboxPerson & { tenantRole: string; companyRole: string };

/** Mesma regra da sessão: sem vínculo ativo no inquilino E na empresa, a pessoa não entra nesta empresa. */
export async function readActivePeople(database: DatabaseService, scope: InboxScope): Promise<InboxPersonRow[]> {
  return database.withTenantScope(scope, (tx) => activePeopleIn(tx, scope));
}

async function activePeopleIn(tx: DatabaseTransaction, scope: InboxScope): Promise<InboxPersonRow[]> {
  return (await tx.execute(sql`
    SELECT company.user_id::text AS id, COALESCE(NULLIF(pg_catalog.btrim(person.name), ''), 'Pessoa da equipe') AS name,
           tenant.role AS "tenantRole", company.role AS "companyRole"
      FROM public.company_memberships AS company
      JOIN public.tenant_memberships AS tenant
        ON tenant.tenant_id = company.tenant_id AND tenant.user_id = company.user_id AND tenant.status = 'active'
     CROSS JOIN LATERAL public.lookup_user_by_id(company.user_id::text) AS person
     WHERE company.tenant_id = ${scope.tenantId} AND company.company_id = ${scope.companyId} AND company.status = 'active' AND person.status = 'active'
     ORDER BY 2, 1`)).rows.map((row) => ({ id: String(row.id), name: String(row.name), tenantRole: String(row.tenantRole), companyRole: String(row.companyRole) }));
}

/** FIX-F7-W2C: a mesma conferência na transação de quem chama (a reabertura já tem a conversa travada). */
export function attendantsIn(tx: DatabaseTransaction, scope: InboxScope, ids: readonly string[]): Promise<InboxPerson[]> {
  return new CompanyInboxPeople((place) => activePeopleIn(tx, place), new AccessService(accessRepositoryIn(tx))).attendants(scope, ids);
}

/**
 * Quem pode ficar com uma conversa da fila. Havendo pessoas de verdade cadastradas, só elas, menos as ausentes; sem nenhuma, qualquer
 * pessoa da empresa que possa atender. Nome digitado não é pessoa. `known` = quem pode atender, entre a pessoa e os cadastrados.
 */
export function attendsQueue(actorId: string, known: ReadonlySet<string>, members: ReadonlyArray<{ actorId: string; availability: string }>): boolean {
  if (!known.has(actorId)) return false;
  const staff = members.filter((member) => known.has(member.actorId));
  return staff.length === 0 || staff.some((member) => member.actorId === actorId && member.availability !== 'offline');
}

/** O papel que só lê não atende, qualquer que seja o perfil: a sessão dele não escreve. */
function canWrite(row: InboxPersonRow): boolean {
  const role = membershipRoleToActorRole(effectiveMembershipRole<string>(row.tenantRole, row.companyRole));
  if (role === 'manager' || role === 'operator' || role === 'viewer') return COMPANY_ROLE_PERMISSIONS[role].includes('workspace:data:write');
  return role === 'tenant_owner' || role === 'tenant_admin' || role === 'platform_owner';
}

export class CompanyInboxPeople implements InboxPeople {
  constructor(
    private readonly rows: (scope: InboxScope) => Promise<InboxPersonRow[]>,
    private readonly access: Pick<AccessService, 'effectiveFor'>,
  ) {}

  async attendants(scope: InboxScope, ids?: readonly string[]): Promise<InboxPerson[]> {
    const wanted = ids && new Set(ids);
    const people: InboxPerson[] = [];
    for (const row of await this.rows(scope)) {
      if ((wanted && !wanted.has(row.id)) || !canWrite(row)) continue;
      const access = await this.access.effectiveFor(scope.tenantId, scope.companyId, row.id, { activeTenantRole: row.tenantRole, companyRole: row.companyRole });
      // A conversa passaria a ser da pessoa: quem só vê as suas também atende.
      if ((['view', 'edit'] as const).every((action) => decideAccess(row.id, access, { resource: 'inbox', action, record: { ownerId: row.id } }).allowed)) people.push({ id: row.id, name: row.name });
    }
    return people;
  }
}
