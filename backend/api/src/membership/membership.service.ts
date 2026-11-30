import type {
  CompanyMembership,
  MembershipResolutionResult,
  MembershipRole,
  TenantMembership,
} from './context/index.js';
import { MembershipUnavailableError } from './repositories/membership.persistence.js';

import type {
  CompanyAdminGuard,
  CompanyMembershipLookup,
  TenantMembershipLookup,
  UpdateCompanyMembershipInput,
  UpdateTenantMembershipInput,
} from './repositories/index.js';
import type {
  MembershipHealthStatus,
  MembershipRepositoryFactory,
} from './repositories/index.js';
import { MembershipResolver } from './resolver/index.js';
import type {
  ResolveMembershipInput,
} from './resolver/index.js';
import type { TenantContext } from '../tenant/index.js';

export class MembershipService {
  constructor(private readonly factory: MembershipRepositoryFactory) {}

  async getTenantMembership(
    tenantContext: TenantContext,
    input: TenantMembershipLookup,
  ): Promise<TenantMembership | undefined> {
    return (await this.factory.create(tenantContext)).repository.getTenantMembership(input);
  }

  async getCompanyMembership(
    tenantContext: TenantContext,
    input: CompanyMembershipLookup,
  ): Promise<CompanyMembership | undefined> {
    return (await this.factory.create(tenantContext)).repository.getCompanyMembership(input);
  }

  async listCompanies(
    tenantContext: TenantContext,
    input: TenantMembershipLookup,
  ): Promise<CompanyMembership[]> {
    return (await this.factory.create(tenantContext)).repository.listCompanies(input);
  }

  async listCompanyMembers(
    tenantContext: TenantContext,
    input: Omit<CompanyMembershipLookup, 'actorId'>,
  ): Promise<CompanyMembership[]> {
    return (await this.factory.create(tenantContext)).repository.listCompanyMembers(input);
  }

  async listRoles(
    tenantContext: TenantContext,
    input: TenantMembershipLookup,
  ): Promise<MembershipRole[]> {
    return (await this.factory.create(tenantContext)).repository.listRoles(input);
  }

  async updateCompanyMembership(
    tenantContext: TenantContext,
    input: UpdateCompanyMembershipInput,
  ): Promise<CompanyMembership | undefined> {
    return (await this.factory.create(tenantContext)).repository.updateCompanyMembership(input);
  }

  /** F0-G2 itens 4 e 5: altera garantindo, sob trava, que a empresa continua com dono/admin ativo. */
  async updateCompanyMembershipKeepingAdmin(
    tenantContext: TenantContext,
    input: UpdateCompanyMembershipInput,
    guard: CompanyAdminGuard,
  ): Promise<CompanyMembership | undefined> {
    const { repository } = await this.factory.create(tenantContext);
    if (!repository.updateCompanyMembershipKeepingAdmin) throw new MembershipUnavailableError();
    return repository.updateCompanyMembershipKeepingAdmin(input, guard);
  }

  /**
   * F0-G3 item 3: altera o vínculo de INQUILINO. Rebaixar ou suspender um dono/admin de
   * inquilino pega a mesma trava por inquilino da troca na empresa e recusa (409
   * USER_LAST_ADMIN_REQUIRED) se alguma empresa ficaria sem dono/admin ativo.
   */
  async updateTenantMembership(
    tenantContext: TenantContext,
    input: UpdateTenantMembershipInput,
  ): Promise<TenantMembership | undefined> {
    return (await this.factory.create(tenantContext)).repository.updateTenantMembership(input);
  }

  /**
   * Aceite do convite. F0-D6c (auditoria DeepSeek O1): só ativa o que está
   * 'invited' (o que já está ativo fica como está). Revogado, desativado ou
   * suspenso não volta por um link antigo: o reconvite passa pelo limite do
   * plano e põe a associação em 'invited' antes (reinviteMemberships).
   */
  async activateInvitedMemberships(
    tenantContext: TenantContext,
    input: { tenantId: string; companyId: string; actorId: string },
  ): Promise<{
    tenantMembership: TenantMembership | undefined;
    companyMembership: CompanyMembership | undefined;
    /**
     * F0-D6f (BAIXO): por que não ativou, para quem chama responder certo — convite sem
     * associação na empresa (convite inválido), acesso à empresa revogado/desativado/suspenso
     * (não adianta tentar de novo) ou falha momentânea (outra requisição mudou no meio).
     */
    reason?: 'company_membership_not_found' | 'company_membership_inactive' | 'membership_unavailable';
  }> {
    const repository = (await this.factory.create(tenantContext)).repository;
    // F0-D6e (item 9): a empresa vem primeiro. Se a associação da empresa não ficou ativa
    // (revogada, desativada, suspensa), o tenant não é ativado: senão o link antigo deixava
    // um tenant ativo sem nenhuma empresa ativa.
    const currentCompany = await repository.getCompanyMembership(input);
    const companyMembership = currentCompany?.status === 'active'
      ? currentCompany
      : await repository.updateCompanyMembership({
        tenantId: input.tenantId,
        companyId: input.companyId,
        actorId: input.actorId,
        status: 'active',
        onlyFromStatus: 'invited',
      });
    if (companyMembership?.status !== 'active') {
      const reason = !currentCompany
        ? 'company_membership_not_found'
        : currentCompany.status === 'invited' ? 'membership_unavailable' : 'company_membership_inactive';
      return { tenantMembership: undefined, companyMembership: undefined, reason };
    }
    const currentTenant = await repository.getTenantMembership(input);
    const tenantMembership = currentTenant?.status === 'active'
      ? currentTenant
      : await repository.updateTenantMembership({
        tenantId: input.tenantId,
        actorId: input.actorId,
        status: 'active',
        onlyFromStatus: 'invited',
      });

    return tenantMembership
      ? { tenantMembership, companyMembership }
      : { tenantMembership, companyMembership, reason: 'membership_unavailable' };
  }

  /**
   * Reconvite de quem saiu (revogado, desativado, suspenso): volta a 'invited'
   * com o papel pedido. Quem chama já conferiu o limite do plano.
   */
  async reinviteMemberships(
    tenantContext: TenantContext,
    input: { tenantId: string; companyId: string; actorId: string; role: MembershipRole },
  ): Promise<{ tenantMembership: TenantMembership | undefined; companyMembership: CompanyMembership | undefined }> {
    const repository = (await this.factory.create(tenantContext)).repository;
    const currentTenant = await repository.getTenantMembership(input);
    // F0-D6e (item 9): quem saiu do tenant volta a 'invited' com o papel pedido (alinhado ao
    // da empresa). Comparar e trocar: se outra requisição mudou no meio, fica o que está.
    const tenantMembership = currentTenant && currentTenant.status !== 'active' && currentTenant.status !== 'invited'
      ? await repository.updateTenantMembership({
        tenantId: input.tenantId,
        actorId: input.actorId,
        role: input.role,
        status: 'invited',
        onlyFromStatus: currentTenant.status,
      }) ?? await repository.getTenantMembership(input)
      : currentTenant;
    // F0-D6d (Qwen G): o serviço protege por conta própria — membro ativo ou já
    // convidado nunca é rebaixado nem tem o papel trocado por reconvite. A troca só
    // vale se o status ainda for o que foi lido (comparar e trocar): se outra
    // requisição ativou no meio, nada muda e volta a associação atual.
    const currentCompany = await repository.getCompanyMembership(input);
    if (!currentCompany || currentCompany.status === 'active' || currentCompany.status === 'invited') {
      return { tenantMembership, companyMembership: currentCompany };
    }
    const companyMembership = await repository.updateCompanyMembership({
      tenantId: input.tenantId,
      companyId: input.companyId,
      actorId: input.actorId,
      role: input.role,
      status: 'invited',
      onlyFromStatus: currentCompany.status,
    }) ?? await repository.getCompanyMembership(input);
    return { tenantMembership, companyMembership };
  }

  async findOrCreateInvitedTenantMembership(
    tenantContext: TenantContext,
    input: { tenantId: string; actorId: string; role: MembershipRole },
  ): Promise<TenantMembership> {
    const repository = (await this.factory.create(tenantContext)).repository;
    const existing = await repository.getTenantMembership(input);
    if (existing) {
      return existing;
    }

    return repository.createTenantMembership({
      ...input,
      status: 'invited',
    });
  }

  async findOrCreateInvitedCompanyMembership(
    tenantContext: TenantContext,
    input: { tenantId: string; companyId: string; actorId: string; role: MembershipRole },
  ): Promise<CompanyMembership> {
    const repository = (await this.factory.create(tenantContext)).repository;
    const existing = await repository.getCompanyMembership(input);
    if (existing) {
      return existing;
    }

    return repository.createCompanyMembership({
      ...input,
      status: 'invited',
    });
  }

  async resolveMembership(
    tenantContext: TenantContext,
    input: ResolveMembershipInput,
  ): Promise<MembershipResolutionResult> {
    const repository = (await this.factory.create(tenantContext)).repository;

    return new MembershipResolver(repository).resolve(input);
  }

  async health(): Promise<MembershipHealthStatus> {
    return this.factory.health();
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
