import { randomUUID } from 'node:crypto';
import { and, eq, isNull, ne, or, sql } from 'drizzle-orm';

import { isBusinessBranch, isBusinessSubtype } from '../../../../shared/src/business-branch.js';
import { normalizeMenuPinned } from '../../../../shared/src/menu-modules.js';
import { companies } from '../../membership/repositories/index.js';
import { companyTypeForBranch } from '../services/companies.service.js';
import { companySettings } from './company-settings.schema.js';
import { readCompanyTimeZone } from '../business-time-zone.js';
import { CompanySettingsError } from './company-settings.service.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type {
  CompanyOnboardingState,
  CompanySettings,
  CompanySettingsLookup,
  CompanySettingsUpsertInput,
} from './company-settings.types.js';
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

type CompaniesTypeUpdateBuilder = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): { execute(): Promise<unknown> };
  };
};

type CompanySettingsDrizzleClient = {
  select(): {
    from(table: typeof companySettings): SelectFromBuilder<CompanySettingsRow>;
  };
  insert(table: typeof companySettings): InsertBuilder<CompanySettingsRow>;
  update(table: typeof companySettings): UpdateBuilder<CompanySettingsRow>;
  update(table: typeof companies): CompaniesTypeUpdateBuilder;
};

export interface CompanySettingsRepositoryContract {
  get(input: CompanySettingsLookup): Promise<CompanySettings | undefined>;
  /**
   * Grava as configurações. F1-FIX1: com `patch.businessBranch`, grava também `companies.type`
   * (o tipo que acompanha o ramo) na MESMA transação: ou as duas escritas ficam, ou nenhuma.
   * Empresa interna da plataforma não muda de tipo.
   */
  upsert(input: CompanySettingsUpsertInput): Promise<CompanySettings>;
}

export class CompanySettingsRepository implements CompanySettingsRepositoryContract {
  constructor(private readonly database: DatabaseService) {}

  async get(input: CompanySettingsLookup): Promise<CompanySettings | undefined> {
    // JUNCAO-W6: empresa que nunca gravou configurações não tem linha aqui, mas TEM fuso (mora em `companies`). Sem ele a tela não sabe
    // que dia é hoje: não sugere a data da venda nem carrega o Início.
    return this.scoped(input, async (client, transaction) => await this.findWithTimeZone(client, transaction, input)
      ?? { tenantId: input.tenantId, companyId: input.companyId, businessTimezone: await readCompanyTimeZone(transaction, input) });
  }

  /** F3-FUSO: as configurações com o fuso de negócio (`public.companies.timezone`). */
  private async findWithTimeZone(client: CompanySettingsDrizzleClient, transaction: DatabaseTransaction, input: CompanySettingsLookup): Promise<CompanySettings | undefined> {
    const found = await this.find(client, input);
    return found ? { ...found, businessTimezone: await readCompanyTimeZone(transaction, input) } : undefined;
  }

  async upsert(input: CompanySettingsUpsertInput): Promise<CompanySettings> {
    return this.scoped(input, async (client, transaction) => {
      const before = await this.findWithTimeZone(client, transaction, input);
      const written = await this.save(client, input, before);
      const timeZone = input.patch.businessTimezone;
      if (timeZone !== undefined) {
        // F3-FUSO: o fuso mora na empresa; mesma transação (o CHECK do banco recusa nome inválido e desfaz tudo).
        // R-DIN-08: com mês fechado no financeiro o banco recusa a troca, na mesma trava de fechar e reabrir o mês.
        await transaction.execute(sql`UPDATE public.companies SET timezone = ${timeZone}, updated_at = pg_catalog.now()
          WHERE tenant_id = ${input.tenantId} AND id::text = ${input.companyId}`).catch((error: unknown) => { throw timeZoneLocked(error) ?? error; });
      }
      const saved = { ...written, businessTimezone: await readCompanyTimeZone(transaction, input) };
      const branch = input.patch.businessBranch;
      if (branch !== undefined) {
        // Mesmo withTenantScope = mesma transação: falha aqui desfaz o ramo gravado acima.
        await client
          .update(companies)
          .set({ type: companyTypeForBranch(branch), updatedAt: new Date() })
          .where(and(
            eq(companies.tenantId, input.tenantId),
            eq(companies.id, input.companyId),
            or(isNull(companies.type), ne(companies.type, 'internal')),
          ))
          .execute();
      }
      // F1-D3: auditoria na mesma transação; erro aqui desfaz as configurações e o tipo.
      await input.afterWrite?.({ ...(before ? { before } : {}), after: saved }, transaction);
      return saved;
    });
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

  private async save(
    client: CompanySettingsDrizzleClient,
    input: CompanySettingsUpsertInput,
    current: CompanySettings | undefined,
  ): Promise<CompanySettings> {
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

  private scoped<T>(
    scope: CompanySettingsLookup,
    handler: (client: CompanySettingsDrizzleClient, transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return this.database.withTenantScope(
      { tenantId: scope.tenantId, companyId: scope.companyId },
      (transaction) => handler(transaction as unknown as CompanySettingsDrizzleClient, transaction),
    );
  }
}

type PgErrorLike = { hint?: string; detail?: string; cause?: PgErrorLike };
/** A recusa do banco (`trg_companies_timezone_period`), com o texto dele: até que dia está fechado e como liberar. */
function timeZoneLocked(error: unknown): CompanySettingsError | undefined {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (current.hint === 'DZ23_FINANCE_PERIOD_TIMEZONE_LOCKED') {
      return new CompanySettingsError('FINANCE_PERIOD_TIMEZONE_LOCKED', current.detail
        ?? 'Há mês fechado no financeiro, por isso o fuso horário da empresa não pode mudar. Para trocar, reabra todos os meses em Configurações do financeiro, Fechar o mês.', 409);
    }
    current = current.cause;
  }
  return undefined;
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
    // Ramo (F1-A4). Valor fora da lista (só possível por escrita direta no banco) é ignorado.
    ...(isBusinessBranch(row.businessBranch) ? { businessBranch: row.businessBranch } : {}),
    ...(isBusinessSubtype(row.businessSubtype) ? { businessSubtype: row.businessSubtype } : {}),
    ...(row.branchSource === 'cnae' || row.branchSource === 'manual' ? { branchSource: row.branchSource } : {}),
    ...(row.branchConfirmedAt ? { branchConfirmedAt: row.branchConfirmedAt.toISOString() } : {}),
    cnaeSecondary: Array.isArray(row.cnaeSecondary) ? row.cnaeSecondary.filter((code) => typeof code === 'string') : [],
    onboardingState: toOnboardingState(row.onboardingState),
    menuPinned: normalizeMenuPinned(Array.isArray(row.menuPinned) ? row.menuPinned : []),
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
    ...(patch.businessBranch !== undefined ? { businessBranch: patch.businessBranch } : {}),
    ...(patch.businessSubtype !== undefined ? { businessSubtype: patch.businessSubtype } : {}),
    ...(patch.branchSource !== undefined ? { branchSource: patch.branchSource } : {}),
    ...(patch.branchConfirmedAt !== undefined ? { branchConfirmedAt: new Date(patch.branchConfirmedAt) } : {}),
    ...(patch.menuPinned !== undefined ? { menuPinned: [...patch.menuPinned] } : {}),
  };
}

/** Só os campos conhecidos, com o tipo certo; o resto do jsonb não sai pela API. */
function toOnboardingState(value: unknown): CompanyOnboardingState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>;
  const dismissed = Array.isArray(source.dismissedMissions)
    ? source.dismissedMissions.filter((item): item is string => typeof item === 'string')
    : undefined;
  return {
    ...(dismissed ? { dismissedMissions: dismissed } : {}),
    ...(typeof source.demoBatchId === 'string' || source.demoBatchId === null ? { demoBatchId: source.demoBatchId } : {}),
  };
}

function requiredRow<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new Error('COMPANY_SETTINGS_WRITE_FAILED');
  }

  return rows[0];
}
