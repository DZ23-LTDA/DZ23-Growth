import { randomUUID } from 'node:crypto';

import { and, eq, sql } from 'drizzle-orm';

import { provisionCompanyAccessPresets } from '../../access-control/access.repository.js';
import { provisionFinanceDefaults } from '../../finance/setup/setup.repository.js';
import { workspaces } from '../../billing/provisioning/provisioning.schema.js';
import { companies, companyMemberships } from '../../membership/index.js';
import { resolveBusinessNichePackage } from '../../operational-onboarding/business-niche-packages.js';
import { operationalNichePackageView, requestedOperationalModuleIds } from '../../operational-onboarding/operational-onboarding.types.js';
import { workspaceRecords } from '../../workspace-records/workspace-records.schema.js';
import { PRESET_PROFILE_KEYS } from '../../../../shared/src/access-control.js';
import { normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { companyTypeForBranch } from '../services/companies.service.js';
import { companySettings } from '../settings/company-settings.schema.js';
import { AdditionalCompanyError } from '../use-cases/create-additional-company.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type {
  AdditionalCompanyCreatedHook,
  AdditionalCompanyRepository,
  AdditionalCompanyWrite,
} from '../use-cases/create-additional-company.js';

/**
 * F2-H1: gravação da empresa adicional (ver `create-additional-company.ts`).
 *
 * Uma transação só, como dz23_app:
 *   1. escopo do inquilino (dz23.company_id = '') e trava por inquilino (pg_advisory_xact_lock), para a
 *      checagem de chave e de CNPJ não correr com outro pedido;
 *   2. a chave já criou a empresa (mesmo slug)? Devolve a mesma;
 *   3. CNPJ: lê as configurações de cada empresa do inquilino (RLS por empresa: troca o escopo a cada
 *      uma, sempre na mesma transação) e recusa duplicado;
 *   4. escopo da empresa nova: empresa, 8 perfis prontos, vínculo do dono (perfil "dono"),
 *      configurações, workspace e plano operacional (módulos do nicho + layout com o cadastro);
 *   5. gancho da trilha na mesma transação; se falhar, nada fica.
 */
export class DrizzleAdditionalCompanyRepository implements AdditionalCompanyRepository {
  constructor(private readonly database: DatabaseService, private readonly now: () => Date = () => new Date()) {}

  async create(input: AdditionalCompanyWrite, onCreated: AdditionalCompanyCreatedHook) {
    return this.database.getClient().transaction(async (transaction) => {
      const tx = transaction as DatabaseTransaction;
      await setScope(tx, input.tenantId, '');
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`dz23:additional-company:${input.tenantId}`}))`);

      const tenantCompanies = await tx.select({ id: companies.id, slug: companies.slug })
        .from(companies)
        .where(eq(companies.tenantId, input.tenantId));
      const existing = tenantCompanies.find((row) => row.slug === input.slug);
      if (existing) {
        const [membership] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
          eq(companyMemberships.tenantId, input.tenantId),
          eq(companyMemberships.companyId, existing.id),
          eq(companyMemberships.userId, input.ownerUserId),
        )).limit(1);
        if (!membership) throw idempotencyConflict();
        return { companyId: existing.id, created: false, companiesInTenant: tenantCompanies.length };
      }

      if (input.cnpjKey) {
        for (const company of tenantCompanies) {
          await setScope(tx, input.tenantId, company.id);
          const rows = await tx.select({ cnpj: companySettings.cnpj }).from(companySettings).where(and(
            eq(companySettings.tenantId, input.tenantId),
            eq(companySettings.companyId, company.id),
            sql`${companySettings.deletedAt} IS NULL`,
          ));
          if (rows.some((row) => cnpjKeyOf(row.cnpj) === input.cnpjKey)) throw cnpjDuplicate();
        }
      }

      const companyId = randomUUID();
      const now = this.now();
      await setScope(tx, input.tenantId, companyId);
      await tx.insert(companies).values({
        id: companyId,
        tenantId: input.tenantId,
        slug: input.slug,
        name: input.name,
        status: 'active',
        type: input.businessBranch ? companyTypeForBranch(input.businessBranch) : null,
        createdAt: now,
        updatedAt: now,
      });
      await provisionCompanyAccessPresets(tx, { tenantId: input.tenantId, companyId });
      // F3-B1: plano de categorias, "Caixa da empresa" e configurações do financeiro, na mesma transação.
      await provisionFinanceDefaults(tx, { tenantId: input.tenantId, companyId });
      await tx.insert(companyMemberships).values({
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId,
        userId: input.ownerUserId,
        role: 'company_owner',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      // Quem cria é o dono da empresa nova (perfil "dono"), mesmo sendo administrador do inquilino.
      const linked = await tx.execute(sql`
        UPDATE public.company_memberships AS membership
           SET access_profile_id = profile.id
          FROM public.access_profiles AS profile
         WHERE membership.tenant_id = ${input.tenantId}
           AND membership.company_id = ${companyId}
           AND membership.user_id = ${input.ownerUserId}
           AND profile.tenant_id = membership.tenant_id
           AND profile.company_id = membership.company_id
           AND profile.is_system
           AND profile.preset_key = 'dono'
      `);
      if ((linked as { rowCount?: number | null }).rowCount !== 1) {
        throw new AdditionalCompanyError('COMPANY_OWNER_PROFILE_MISSING', 'Não foi possível ligar você como dono da empresa nova. Nada foi criado; tente de novo.', 500);
      }
      await tx.insert(companySettings).values({
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId,
        cnpj: input.cnpj,
        legalName: input.legalName,
        tradeName: input.tradeName,
        ...input.details,
        segment: operationalNichePackageView(input.businessType).familyName,
        businessBranch: input.businessBranch,
        businessSubtype: input.businessSubtype,
        branchSource: input.branchSource,
        branchConfirmedAt: input.businessBranch ? now : null,
        createdBy: input.ownerUserId,
        updatedBy: input.ownerUserId,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(workspaces).values({
        id: randomUUID(),
        tenantId: input.tenantId,
        companyId,
        slug: input.slug,
        name: input.name,
        status: 'active',
        metadata: { createdVia: 'additional_company', createdBy: input.ownerUserId },
        createdAt: now,
        updatedAt: now,
      });
      for (const data of operationalPlanRecords(input, now)) {
        await tx.insert(workspaceRecords).values({
          id: randomUUID(),
          tenantId: input.tenantId,
          companyId,
          resource: 'modules',
          data,
          createdBy: input.ownerUserId,
          updatedBy: input.ownerUserId,
          createdAt: now,
          updatedAt: now,
        });
      }
      const companiesInTenant = tenantCompanies.length + 1;
      await onCreated({ companyId, companiesInTenant }, tx);
      return { companyId, created: true, companiesInTenant };
    });
  }
}

/**
 * Plano operacional da empresa nova: os módulos do nicho do ramo ligados e o layout com o cadastro
 * inicial já concluído (o mesmo formato do OperationalOnboardingRepository, sem canal nem Sofia:
 * canais, cobrança e atendimento viram missões do Início).
 */
export function operationalPlanRecords(input: AdditionalCompanyWrite, now: Date): Record<string, unknown>[] {
  const activatedModules = requestedOperationalModuleIds([], input.businessType);
  const manifest = resolveBusinessNichePackage(input.businessType);
  const nichePackage = operationalNichePackageView(input.businessType);
  const moduleStates = activatedModules.map((moduleId) => ({
    recordType: 'module_state',
    moduleId,
    enabled: true,
    status: 'INSTALLED',
    installedAt: now.toISOString(),
    settings: {
      configuredBy: 'additional_company',
      segment: nichePackage.familyName,
      ...(moduleId === 'sofia-ai' ? { nicheIntelligence: manifest.intelligence } : {}),
      attendance: 'humano',
      teamSize: 'solo',
      channels: [],
      billingMethods: [],
    },
  }));
  const initialOnboarding = {
    profileSavedAt: now.toISOString(),
    activationStatus: 'profile_complete',
    completedAt: now.toISOString(),
    company: { name: input.name, ...(input.cnpj ? { cnpj: input.cnpj } : {}), segment: nichePackage.familyName },
    businessType: input.businessType,
    nichePackage,
    requestedModules: [],
    wantsSofia: false,
    skill: nichePackage.variationName,
    offeringDescription: '',
    teamSize: 'solo',
    channels: [],
    billingMethods: [],
    attendance: 'humano',
    hours: 'Seg-Sex 09h-18h',
  };
  return [
    ...moduleStates,
    { recordType: 'workspace_layout', layout: { favorites: activatedModules, recents: [], preferences: { initialOnboarding } } },
  ];
}

async function setScope(tx: DatabaseTransaction, tenantId: string, companyId: string): Promise<void> {
  await tx.execute(sql`
    SELECT
      set_config('dz23.tenant_id', ${tenantId}, true),
      set_config('dz23.company_id', ${companyId}, true),
      set_config('dz23.business_unit_ids', '', true)
  `);
}

/** CNPJ gravado → chave de comparação (14 posições); gravado fora do formato, só sem máscara. */
function cnpjKeyOf(stored: string | null | undefined): string | null {
  if (!stored?.trim()) return null;
  return normalizeCnpj(stored) ?? stored.replace(/[.\-/\s]/gu, '').toUpperCase();
}

function cnpjDuplicate(): AdditionalCompanyError {
  return new AdditionalCompanyError(
    'COMPANY_CNPJ_DUPLICATE',
    'Este CNPJ já está cadastrado em outra empresa desta conta. Troque para ela no seletor de empresas ou confira o número.',
    409,
  );
}

function idempotencyConflict(): AdditionalCompanyError {
  return new AdditionalCompanyError(
    'IDEMPOTENCY_KEY_CONFLICT',
    'Esta chave de pedido já foi usada para outra empresa. Recarregue a página e tente de novo.',
    409,
  );
}

type MemoryCompany = { id: string; tenantId: string; slug: string; name: string; status: string };
type MemoryMembership = { userId: string; role: string; status: string; presetKey: string };
type MemorySettings = Partial<AdditionalCompanyWrite['details']> & {
  cnpj: string | null;
  legalName: string | null;
  tradeName: string | null;
  businessBranch: string | null;
  businessSubtype: string | null;
  branchSource: string | null;
};

/**
 * Em memória (testes e desenvolvimento sem banco): mesmas regras, pedidos em fila (a trava por
 * inquilino do banco), o gancho da trilha roda ANTES de aplicar (tudo ou nada).
 */
export class InMemoryAdditionalCompanyRepository implements AdditionalCompanyRepository {
  private readonly companies = new Map<string, MemoryCompany>();
  private readonly settings = new Map<string, MemorySettings>();
  private readonly memberships = new Map<string, MemoryMembership[]>();
  private readonly presets = new Map<string, string[]>();
  private readonly plans = new Map<string, Record<string, unknown>>();
  private queue: Promise<unknown> = Promise.resolve();

  seedCompany(input: { tenantId: string; companyId: string; name: string; cnpj?: string | null }): void {
    this.companies.set(input.companyId, { id: input.companyId, tenantId: input.tenantId, slug: input.companyId, name: input.name, status: 'active' });
    this.settings.set(input.companyId, {
      cnpj: input.cnpj ?? null, legalName: input.name, tradeName: null, businessBranch: null, businessSubtype: null, branchSource: null,
    });
  }

  companiesOf(tenantId: string): MemoryCompany[] {
    return [...this.companies.values()].filter((company) => company.tenantId === tenantId);
  }

  company(companyId: string): MemoryCompany | undefined { return this.companies.get(companyId); }
  settingsOf(companyId: string): MemorySettings | undefined { return this.settings.get(companyId); }
  membershipsOf(companyId: string): MemoryMembership[] { return this.memberships.get(companyId) ?? []; }
  presetsOf(companyId: string): string[] { return [...(this.presets.get(companyId) ?? [])]; }
  operationalPlanOf(companyId: string): Record<string, unknown> | undefined { return this.plans.get(companyId); }

  async create(input: AdditionalCompanyWrite, onCreated: AdditionalCompanyCreatedHook) {
    const run = this.queue.then(() => this.createNow(input, onCreated));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async createNow(input: AdditionalCompanyWrite, onCreated: AdditionalCompanyCreatedHook) {
    const tenantCompanies = this.companiesOf(input.tenantId);
    const existing = tenantCompanies.find((company) => company.slug === input.slug);
    if (existing) {
      if (!this.membershipsOf(existing.id).some((member) => member.userId === input.ownerUserId)) throw idempotencyConflict();
      return { companyId: existing.id, created: false, companiesInTenant: tenantCompanies.length };
    }
    if (input.cnpjKey && tenantCompanies.some((company) => cnpjKeyOf(this.settings.get(company.id)?.cnpj) === input.cnpjKey)) {
      throw cnpjDuplicate();
    }
    const companyId = randomUUID();
    const companiesInTenant = tenantCompanies.length + 1;
    await onCreated({ companyId, companiesInTenant });
    this.companies.set(companyId, { id: companyId, tenantId: input.tenantId, slug: input.slug, name: input.name, status: 'active' });
    this.presets.set(companyId, [...PRESET_PROFILE_KEYS]);
    this.memberships.set(companyId, [{ userId: input.ownerUserId, role: 'company_owner', status: 'active', presetKey: 'dono' }]);
    this.settings.set(companyId, {
      cnpj: input.cnpj,
      legalName: input.legalName,
      tradeName: input.tradeName,
      ...input.details,
      businessBranch: input.businessBranch,
      businessSubtype: input.businessSubtype,
      branchSource: input.branchSource,
    });
    const layout = operationalPlanRecords(input, new Date()).at(-1) as { layout: { preferences: { initialOnboarding: Record<string, unknown> } } };
    this.plans.set(companyId, layout.layout.preferences.initialOnboarding);
    return { companyId, created: true, companiesInTenant };
  }
}
