/**
 * F4-M7: leitura do ramo e do subtipo da empresa (company_settings, F1-A4) para o catálogo de modelos. É só leitura;
 * quem grava é `PATCH /api/companies/:id/settings`.
 */
import { CompanySettingsRepository } from '../../companies/settings/company-settings.repository.js';

import type { BusinessBranch, BusinessSubtype } from '../../../../shared/src/business-branch.js';
import type { DatabaseService } from '../../database/index.js';

export interface FiscalBranchScope {
  tenantId: string;
  companyId: string;
}

export interface FiscalCompanyBranch {
  /** null = a empresa ainda não escolheu o ramo. */
  branch: BusinessBranch | null;
  subtype: BusinessSubtype | null;
}

export interface FiscalBranchReader {
  current(scope: FiscalBranchScope): Promise<FiscalCompanyBranch>;
}

export const NO_BRANCH: Readonly<FiscalCompanyBranch> = Object.freeze({ branch: null, subtype: null });

/** Lê o ramo gravado em `company_settings` da empresa da sessão (RLS por empresa, dz23_app). */
export function postgresFiscalBranchReader(database: DatabaseService): FiscalBranchReader {
  const repository = new CompanySettingsRepository(database);
  return {
    async current(scope) {
      const settings = await repository.get({ tenantId: scope.tenantId, companyId: scope.companyId });
      return { branch: settings?.businessBranch ?? null, subtype: settings?.businessSubtype ?? null };
    },
  };
}
