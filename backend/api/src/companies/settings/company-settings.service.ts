import { computeAuditChanges } from '../../audit-trail/audit-trail.service.js';
import { subtypeBelongsToBranch } from './company-settings.validation.js';

import type { AuditEvent } from '../../audit-trail/audit-trail.service.js';
import type { AuditHook } from '../../audit-trail/audit-writer.js';

import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';
import type { CompaniesService } from '../services/index.js';
import type { TenantContext } from '../../tenant/index.js';
import type {
  CompanySettings,
  CompanySettingsLookup,
  CompanySettingsPatch,
  CompanySettingsWritePatch,
} from './company-settings.types.js';
import type { CompanySettingsRepositoryContract } from './company-settings.repository.js';

export class CompanySettingsService {
  constructor(
    private readonly repository: CompanySettingsRepositoryContract,
    private readonly companies: CompaniesService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async get(tenantContext: TenantContext, input: CompanySettingsLookup): Promise<CompanySettings> {
    await this.assertCompanyExists(tenantContext, input.companyId);
    const settings = await this.repository.get(input);

    return settings ?? {
      tenantId: input.tenantId,
      companyId: input.companyId,
    };
  }

  /** JUNCAO-W1 (F7): o site cadastrado, para o filtro de links da Sofia. Lido no escopo da própria empresa. */
  async ownSites(input: CompanySettingsLookup): Promise<string[]> {
    const website = (await this.repository.get(input))?.website?.trim();
    return website ? [website] : [];
  }

  /**
   * F1-D3: com `audit`, a mudança vai para a trilha na MESMA transação da gravação
   * (`company.branch.change` quando o ramo ou o subtipo mudam; senão `company.settings.update`).
   * Nada mudou → nenhum evento. Se a auditoria falhar, nada é gravado.
   */
  async update(
    tenantContext: TenantContext,
    input: CompanySettingsLookup & { patch: CompanySettingsPatch; actorId: string },
    audit?: AuditHook,
  ): Promise<CompanySettings> {
    await this.assertCompanyExists(tenantContext, input.companyId);
    const touchesBranch = input.patch.businessBranch !== undefined || input.patch.businessSubtype !== undefined;
    const patch = touchesBranch ? await this.resolveBranchPatch(input) : input.patch;

    // companies.type acompanha o ramo gravado (F1-A4). F1-FIX1: o repositório grava o ramo e o
    // tipo na MESMA transação; se uma das escritas falhar, nenhuma fica.
    return this.repository.upsert({
      ...input,
      patch,
      ...(audit
        ? {
            afterWrite: async ({ before, after }, transaction) => {
              const event = companySettingsAuditEvent(input, before, after);
              if (event) await audit([event], transaction);
            },
          }
        : {}),
    });
  }

  /**
   * O subtipo precisa ser do ramo (DEC-63: troca de ramo é livre, mas o par fica coerente).
   * - Ramo novo sem subtipo: o subtipo antigo só fica se ainda for do mesmo ramo; senão é limpo.
   * - Subtipo sem ramo no patch: é conferido contra o ramo já gravado.
   * Gravar o ramo marca a confirmação (relógio do servidor) e a origem (manual, se não vier).
   */
  private async resolveBranchPatch(
    input: CompanySettingsLookup & { patch: CompanySettingsPatch },
  ): Promise<CompanySettingsWritePatch> {
    const current = await this.repository.get(input);
    const branch: BusinessBranch | undefined = input.patch.businessBranch ?? current?.businessBranch;
    let subtype: BusinessSubtype | null | undefined = input.patch.businessSubtype;

    if (subtype === undefined && input.patch.businessBranch !== undefined) {
      const kept = current?.businessSubtype;
      subtype = kept && subtypeBelongsToBranch(branch, kept) ? kept : null;
    }

    if (subtype && !subtypeBelongsToBranch(branch, subtype)) {
      throw new CompanySettingsError(
        'BRANCH_SUBTYPE_MISMATCH',
        branch
          ? `O subtipo "${subtype}" não é do ramo "${branch}". Escolha um subtipo deste ramo ou troque o ramo.`
          : 'Escolha o ramo da empresa antes do subtipo.',
        400,
      );
    }

    return {
      ...input.patch,
      ...(subtype !== undefined ? { businessSubtype: subtype } : {}),
      ...(input.patch.businessBranch !== undefined
        ? {
            branchSource: input.patch.branchSource ?? 'manual',
            branchConfirmedAt: this.now().toISOString(),
          }
        : {}),
    };
  }

  private async assertCompanyExists(tenantContext: TenantContext, companyId: string): Promise<void> {
    const company = await this.companies.getCompanyById(tenantContext, companyId);
    if (!company) {
      throw new CompanySettingsError('COMPANY_NOT_FOUND', 'Company was not found.', 404);
    }
  }
}

/** Campos de armazenamento ou que este PATCH não edita: não contam como alteração. */
const SETTINGS_AUDIT_IGNORED = new Set([
  'id', 'tenantId', 'companyId', 'createdAt', 'updatedAt', 'createdBy', 'updatedBy',
  'branchConfirmedAt', 'cnaeSecondary', 'onboardingState',
]);

function settingsAuditFields(settings: CompanySettings | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(settings ?? {}).filter(([key]) => !SETTINGS_AUDIT_IGNORED.has(key)));
}

/** F1-D3: o evento de uma gravação das configurações (ou null quando nada mudou). */
export function companySettingsAuditEvent(
  scope: CompanySettingsLookup,
  before: CompanySettings | undefined,
  after: CompanySettings,
): AuditEvent | null {
  const previous = settingsAuditFields(before);
  const next = settingsAuditFields(after);
  const changes = computeAuditChanges(previous, next);
  if (!changes || Object.keys(changes).length === 0) return null;
  const branchChanged = 'businessBranch' in changes || 'businessSubtype' in changes;
  return {
    action: branchChanged ? 'company.branch.change' : 'company.settings.update',
    resource: 'company',
    recordId: scope.companyId,
    scope: { tenantId: scope.tenantId, companyId: scope.companyId },
    summary: branchChanged
      ? `Trocou o ramo da empresa para ${after.businessBranch ?? 'nenhum'}${after.businessSubtype ? ` (${after.businessSubtype})` : ''}`
      : `Alterou os dados da empresa: ${Object.keys(changes).sort().join(', ')}`,
    before: previous,
    after: next,
  };
}

export class CompanySettingsError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'CompanySettingsError';
  }
}
