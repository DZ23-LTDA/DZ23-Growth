import { randomUUID } from 'node:crypto';

import type { BusinessBranch } from '../../../../shared/src/business-branch.js';
import type {
  CompanySettings,
  CompanySettingsLookup,
  CompanySettingsUpsertInput,
} from './company-settings.types.js';
import type { CompanySettingsRepositoryContract } from './company-settings.repository.js';

export type InMemoryCompanySettingsRepositoryData = {
  settings?: CompanySettings[];
};

export type InMemoryCompanySettingsRepositoryOptions = {
  /**
   * F1-FIX1: grava o tipo da empresa que acompanha o ramo. Roda ANTES de gravar as configurações:
   * se falhar, nada muda (o mesmo "tudo ou nada" da transação do repositório Drizzle).
   */
  syncCompanyType?: (input: { tenantId: string; companyId: string; branch: BusinessBranch }) => Promise<void>;
};

export class InMemoryCompanySettingsRepository implements CompanySettingsRepositoryContract {
  private readonly settings = new Map<string, CompanySettings>();

  constructor(
    data: InMemoryCompanySettingsRepositoryData = {},
    private readonly options: InMemoryCompanySettingsRepositoryOptions = {},
  ) {
    for (const settings of data.settings ?? []) {
      this.settings.set(key(settings), settings);
    }
  }

  async get(input: CompanySettingsLookup): Promise<CompanySettings | undefined> {
    return this.settings.get(key(input));
  }

  async upsert(input: CompanySettingsUpsertInput): Promise<CompanySettings> {
    const current = this.settings.get(key(input));
    const now = new Date().toISOString();
    const { businessSubtype, ...patch } = input.patch;
    const next: CompanySettings = {
      ...(current ?? {
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId,
        createdBy: input.actorId,
        createdAt: now,
      }),
      ...patch,
      updatedBy: input.actorId,
      updatedAt: now,
    };
    // Como no banco: null limpa o subtipo, e a leitura omite o campo vazio.
    if (businessSubtype === null) delete next.businessSubtype;
    else if (businessSubtype !== undefined) next.businessSubtype = businessSubtype;

    // F1-D3: a auditoria e o tipo da empresa rodam ANTES de gravar: se falharem, nada muda.
    await input.afterWrite?.({ ...(current ? { before: { ...current } } : {}), after: { ...next } });
    if (input.patch.businessBranch !== undefined && this.options.syncCompanyType) {
      await this.options.syncCompanyType({
        tenantId: input.tenantId,
        companyId: input.companyId,
        branch: input.patch.businessBranch,
      });
    }
    this.settings.set(key(input), next);

    return next;
  }
}

function key(input: CompanySettingsLookup): string {
  return `${input.tenantId}:${input.companyId}`;
}
