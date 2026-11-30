import { randomUUID } from 'node:crypto';

import type {
  CompanySettings,
  CompanySettingsLookup,
  CompanySettingsUpsertInput,
} from './company-settings.types.js';
import type { CompanySettingsRepositoryContract } from './company-settings.repository.js';

export type InMemoryCompanySettingsRepositoryData = {
  settings?: CompanySettings[];
};

export class InMemoryCompanySettingsRepository implements CompanySettingsRepositoryContract {
  private readonly settings = new Map<string, CompanySettings>();

  constructor(data: InMemoryCompanySettingsRepositoryData = {}) {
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
    const next: CompanySettings = {
      ...(current ?? {
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId,
        createdBy: input.actorId,
        createdAt: now,
      }),
      ...input.patch,
      updatedBy: input.actorId,
      updatedAt: now,
    };

    this.settings.set(key(input), next);

    return next;
  }
}

function key(input: CompanySettingsLookup): string {
  return `${input.tenantId}:${input.companyId}`;
}
