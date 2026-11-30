import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';

import { companySettings } from './company-settings.schema.js';

import type { DatabaseService } from '../../database/index.js';
import type { CompanySettings, CompanySettingsLookup, CompanySettingsUpsertInput } from './company-settings.types.js';
import type { CompanySettingsRow } from './company-settings.schema.js';

type ExecuteRows<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): ExecuteRows<TRow>;
};

type ReturningExecutor<TRow> = {
  returning(): ExecuteRows<TRow>;
};

type InsertBuilder<TRow> = {
  values(value: Record<string, unknown>): ReturningExecutor<TRow>;
};

type UpdateBuilder<TRow> = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor<TRow>;
  };
};

type CompanySettingsDrizzleClient = {
  select(): {
    from(table: typeof companySettings): SelectFromBuilder<CompanySettingsRow>;
  };
  insert(table: typeof companySettings): InsertBuilder<CompanySettingsRow>;
  update(table: typeof companySettings): UpdateBuilder<CompanySettingsRow>;
};

export interface CompanySettingsRepositoryContract {
  get(input: CompanySettingsLookup): Promise<CompanySettings | undefined>;
  upsert(input: CompanySettingsUpsertInput): Promise<CompanySettings>;
}

export class CompanySettingsRepository implements CompanySettingsRepositoryContract {
  constructor(private readonly database: DatabaseService) {}

  async get(input: CompanySettingsLookup): Promise<CompanySettings | undefined> {
    return this.scoped(input, (client) => this.find(client, input));
  }

  async upsert(input: CompanySettingsUpsertInput): Promise<CompanySettings> {
    return this.scoped(input, (client) => this.save(client, input));
  }

  private async find(client: CompanySettingsDrizzleClient, input: CompanySettingsLookup): Promise<CompanySettings | undefined> {
    const rows = await client
      .select()
      .from(companySettings)
      .where(and(
        eq(companySettings.tenantId, input.tenantId),
        eq(companySettings.companyId, input.companyId),
        isNull(companySettings.deletedAt),
      ))
      .execute();

    return rows[0] ? toCompanySettings(rows[0]) : undefined;
  }

  private async save(client: CompanySettingsDrizzleClient, input: CompanySettingsUpsertInput): Promise<CompanySettings> {
    const current = await this.find(client, input);
    const now = new Date();

    if (current?.id) {
      const rows = await client
        .update(companySettings)
        .set({
          ...toDatabasePatch(input.patch),
          updatedBy: input.actorId,
          updatedAt: now,
        })
        .where(and(
          eq(companySettings.id, current.id),
          eq(companySettings.tenantId, input.tenantId),
          eq(companySettings.companyId, input.companyId),
          isNull(companySettings.deletedAt),
        ))
        .returning()
        .execute();

      return toCompanySettings(requiredRow(rows));
    }

    const rows = await client
      .insert(companySettings)
      .values({
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId,
        ...toDatabasePatch(input.patch),
        createdBy: input.actorId,
        updatedBy: input.actorId,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .execute();

    return toCompanySettings(requiredRow(rows));
  }

  private scoped<T>(scope: CompanySettingsLookup, handler: (client: CompanySettingsDrizzleClient) => Promise<T>): Promise<T> {
    return this.database.withTenantScope(
      { tenantId: scope.tenantId, companyId: scope.companyId },
      (transaction) => handler(transaction as unknown as CompanySettingsDrizzleClient),
    );
  }
}

function toCompanySettings(row: CompanySettingsRow): CompanySettings {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    ...(row.cnpj ? { cnpj: row.cnpj } : {}),
    ...(row.legalName ? { legalName: row.legalName } : {}),
    ...(row.tradeName ? { tradeName: row.tradeName } : {}),
    ...(row.stateRegistration ? { stateRegistration: row.stateRegistration } : {}),
    ...(row.municipalRegistration ? { municipalRegistration: row.municipalRegistration } : {}),
    ...(row.taxRegime ? { taxRegime: row.taxRegime } : {}),
    ...(row.legalNature ? { legalNature: row.legalNature } : {}),
    ...(row.cnae ? { cnae: row.cnae } : {}),
    ...(row.registrationStatus ? { registrationStatus: row.registrationStatus } : {}),
    ...(row.segment ? { segment: row.segment } : {}),
    ...(row.phone ? { phone: row.phone } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.website ? { website: row.website } : {}),
    ...(row.address ? { address: row.address } : {}),
    ...(row.addressNumber ? { addressNumber: row.addressNumber } : {}),
    ...(row.complement ? { complement: row.complement } : {}),
    ...(row.neighborhood ? { neighborhood: row.neighborhood } : {}),
    ...(row.postalCode ? { postalCode: row.postalCode } : {}),
    ...(row.city ? { city: row.city } : {}),
    ...(row.municipalityCode ? { municipalityCode: row.municipalityCode } : {}),
    ...(row.state ? { state: row.state } : {}),
    ...(row.country ? { country: row.country } : {}),
    ...(row.businessHours ? { businessHours: row.businessHours } : {}),
    ...(row.whatsappOutboundProvider ? { whatsappOutboundProvider: row.whatsappOutboundProvider as 'meta_whatsapp' | 'evolution' } : {}),
    // Fiscal só pela Focus NFe (D4): valor antigo de outro provedor é ignorado até a limpeza da C1.
    ...(row.fiscalProvider === 'focus_nfe' ? { fiscalProvider: 'focus_nfe' as const } : {}),
    ...(row.inboxMode ? { inboxMode: row.inboxMode as 'sofia' | 'human' | 'hybrid' } : {}),
    ...(row.serviceSettings ? { serviceSettings: row.serviceSettings } : {}),
    ...(row.createdBy ? { createdBy: row.createdBy } : {}),
    ...(row.updatedBy ? { updatedBy: row.updatedBy } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toDatabasePatch(patch: CompanySettingsUpsertInput['patch']) {
  return {
    ...(patch.cnpj !== undefined ? { cnpj: patch.cnpj } : {}),
    ...(patch.legalName !== undefined ? { legalName: patch.legalName } : {}),
    ...(patch.tradeName !== undefined ? { tradeName: patch.tradeName } : {}),
    ...(patch.stateRegistration !== undefined ? { stateRegistration: patch.stateRegistration } : {}),
    ...(patch.municipalRegistration !== undefined ? { municipalRegistration: patch.municipalRegistration } : {}),
    ...(patch.taxRegime !== undefined ? { taxRegime: patch.taxRegime } : {}),
    ...(patch.legalNature !== undefined ? { legalNature: patch.legalNature } : {}),
    ...(patch.cnae !== undefined ? { cnae: patch.cnae } : {}),
    ...(patch.registrationStatus !== undefined ? { registrationStatus: patch.registrationStatus } : {}),
    ...(patch.segment !== undefined ? { segment: patch.segment } : {}),
    ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
    ...(patch.email !== undefined ? { email: patch.email } : {}),
    ...(patch.website !== undefined ? { website: patch.website } : {}),
    ...(patch.address !== undefined ? { address: patch.address } : {}),
    ...(patch.addressNumber !== undefined ? { addressNumber: patch.addressNumber } : {}),
    ...(patch.complement !== undefined ? { complement: patch.complement } : {}),
    ...(patch.neighborhood !== undefined ? { neighborhood: patch.neighborhood } : {}),
    ...(patch.postalCode !== undefined ? { postalCode: patch.postalCode } : {}),
    ...(patch.city !== undefined ? { city: patch.city } : {}),
    ...(patch.municipalityCode !== undefined ? { municipalityCode: patch.municipalityCode } : {}),
    ...(patch.state !== undefined ? { state: patch.state } : {}),
    ...(patch.country !== undefined ? { country: patch.country } : {}),
    ...(patch.businessHours !== undefined ? { businessHours: patch.businessHours } : {}),
    ...(patch.whatsappOutboundProvider !== undefined ? { whatsappOutboundProvider: patch.whatsappOutboundProvider } : {}),
    ...(patch.fiscalProvider !== undefined ? { fiscalProvider: patch.fiscalProvider } : {}),
    ...(patch.inboxMode !== undefined ? { inboxMode: patch.inboxMode } : {}),
    ...(patch.serviceSettings !== undefined ? { serviceSettings: patch.serviceSettings } : {}),
  };
}

function requiredRow<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new Error('COMPANY_SETTINGS_WRITE_FAILED');
  }

  return rows[0];
}
