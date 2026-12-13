import { existsSync, readFileSync } from 'node:fs';

import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';

import { BRANCH_SUBTYPES, BUSINESS_BRANCHES, BUSINESS_SUBTYPES } from '../shared/src/business-branch.js';
import { companyTypeForBranch } from '../api/src/companies/services/companies.service.js';
import {
  BRANCH_SUBTYPES as VALIDATION_BRANCH_SUBTYPES,
  normalizeCompanySettingsPatch,
} from '../api/src/companies/settings/company-settings.validation.js';
import { buildTestApp } from './helpers/app.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-A4: ramo da empresa gravado e editável. O ramo vive em company_settings (fonte da verdade);
 * companies.type acompanha o ramo (comercio/industria → commerce, servicos → services,
 * misto → services_and_commerce). Troca livre (DEC-63): o ramo nunca bloqueia nada.
 */

const secret = 'placeholder-jwt-secret-at-least-32-chars';

async function token(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1',
    // F1-FIX14: gravar dados da empresa exige settings.edit; o gerente tem o perfil de administrador.
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
  } as Partial<JwtClaimsPayload>)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(secret));
}

type TestContext = Awaited<ReturnType<typeof buildTestApp>>;

async function withApp(run: (context: TestContext, auth: { authorization: string }) => Promise<void>): Promise<void> {
  const context = await buildTestApp();
  try {
    await run(context, { authorization: `Bearer ${await token()}` });
  } finally {
    await context.close();
  }
}

function patchSettings(context: TestContext, auth: { authorization: string }, payload: Record<string, unknown>) {
  return context.app.inject({ method: 'PATCH', url: '/api/companies/company-1/settings', headers: auth, payload });
}

async function companyType(context: TestContext, auth: { authorization: string }): Promise<string> {
  const response = await context.app.inject({ method: 'GET', url: '/api/companies/company-1', headers: auth });
  expect(response.statusCode).toBe(200);
  return (response.json() as { data: { type: string } }).data.type;
}

describe('F1-A4: subtipos por ramo e tipo da empresa', () => {
  it('todo subtipo pertence a exatamente um ramo, e só a ramos que existem', () => {
    // F1-FIX3 item 8: fonte única em backend/shared; a validação do backend usa a MESMA tabela.
    expect(VALIDATION_BRANCH_SUBTYPES).toBe(BRANCH_SUBTYPES);
    expect(Object.keys(BRANCH_SUBTYPES).sort()).toEqual([...BUSINESS_BRANCHES].sort());
    const all = Object.values(BRANCH_SUBTYPES).flat();
    expect([...all].sort()).toEqual([...BUSINESS_SUBTYPES].sort());
    expect(new Set(all).size).toBe(all.length);
    expect(BRANCH_SUBTYPES.misto).toEqual([]);
  });

  it('mapeia o ramo para companies.type', () => {
    expect(companyTypeForBranch('comercio')).toBe('commerce');
    expect(companyTypeForBranch('industria')).toBe('commerce');
    expect(companyTypeForBranch('servicos')).toBe('services');
    expect(companyTypeForBranch('misto')).toBe('services_and_commerce');
  });

  it('a validação aceita os campos do ramo e recusa valor fora da lista', () => {
    expect(normalizeCompanySettingsPatch({ businessBranch: 'comercio', businessSubtype: 'varejo', branchSource: 'cnae' }))
      .toEqual({ businessBranch: 'comercio', businessSubtype: 'varejo', branchSource: 'cnae' });
    expect(normalizeCompanySettingsPatch({ businessSubtype: null })).toEqual({ businessSubtype: null });
    expect(() => normalizeCompanySettingsPatch({ businessBranch: 'agro' })).toThrow();
    expect(() => normalizeCompanySettingsPatch({ businessSubtype: 'padaria' })).toThrow();
    expect(() => normalizeCompanySettingsPatch({ businessBranch: 'comercio', branchSource: 'chute' })).toThrow();
    // A data de confirmação é do servidor; o cliente não a escreve.
    expect(() => normalizeCompanySettingsPatch({ businessBranch: 'comercio', branchConfirmedAt: '2026-12-01T00:00:00Z' })).toThrow();
    // Origem sem ramo não diz nada.
    expect(() => normalizeCompanySettingsPatch({ branchSource: 'manual' })).toThrow();
    // Lista de CNAEs secundários e estado do onboarding não entram por este PATCH.
    expect(() => normalizeCompanySettingsPatch({ cnaeSecondary: ['4712100'] })).toThrow();
    expect(() => normalizeCompanySettingsPatch({ onboardingState: {} })).toThrow();
  });
});

describe('F1-A4: PATCH /api/companies/:id/settings grava o ramo', () => {
  it('subtipo de outro ramo é 400 BRANCH_SUBTYPE_MISMATCH e nada é gravado', async () => {
    await withApp(async (context, auth) => {
      const response = await patchSettings(context, auth, { businessBranch: 'servicos', businessSubtype: 'varejo' });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ code: 'BRANCH_SUBTYPE_MISMATCH' });

      const read = await context.app.inject({ method: 'GET', url: '/api/companies/company-1/settings', headers: auth });
      expect((read.json() as { data: Record<string, unknown> }).data.businessBranch).toBeUndefined();
      expect(await companyType(context, auth)).toBe('services_and_commerce');
    });
  });

  it('comercio/varejo grava, marca a confirmação e sincroniza companies.type; trocar para misto é livre', async () => {
    await withApp(async (context, auth) => {
      const before = Date.now();
      const saved = await patchSettings(context, auth, { businessBranch: 'comercio', businessSubtype: 'varejo' });
      expect(saved.statusCode).toBe(200);
      const data = (saved.json() as { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({ businessBranch: 'comercio', businessSubtype: 'varejo', branchSource: 'manual' });
      expect(typeof data.branchConfirmedAt).toBe('string');
      expect(Date.parse(data.branchConfirmedAt as string)).toBeGreaterThanOrEqual(before - 1000);
      expect(await companyType(context, auth)).toBe('commerce');

      const switched = await patchSettings(context, auth, { businessBranch: 'misto' });
      expect(switched.statusCode).toBe(200);
      const switchedData = (switched.json() as { data: Record<string, unknown> }).data;
      expect(switchedData.businessBranch).toBe('misto');
      // O subtipo antigo era de comércio: com a troca de ramo sem subtipo, ele é limpo.
      expect(switchedData.businessSubtype).toBeUndefined();
      expect(await companyType(context, auth)).toBe('services_and_commerce');

      const services = await patchSettings(context, auth, { businessBranch: 'servicos', businessSubtype: 'assistencia_tecnica', branchSource: 'cnae' });
      expect(services.statusCode).toBe(200);
      expect((services.json() as { data: Record<string, unknown> }).data).toMatchObject({ branchSource: 'cnae', businessSubtype: 'assistencia_tecnica' });
      expect(await companyType(context, auth)).toBe('services');

      const industry = await patchSettings(context, auth, { businessBranch: 'industria' });
      expect(industry.statusCode).toBe(200);
      expect(await companyType(context, auth)).toBe('commerce');
    });
  });

  it('subtipo sozinho é conferido contra o ramo já gravado; sem ramo gravado é 400', async () => {
    await withApp(async (context, auth) => {
      const orphan = await patchSettings(context, auth, { businessSubtype: 'varejo' });
      expect(orphan.statusCode).toBe(400);
      expect(orphan.json()).toMatchObject({ code: 'BRANCH_SUBTYPE_MISMATCH' });

      expect((await patchSettings(context, auth, { businessBranch: 'comercio' })).statusCode).toBe(200);
      const same = await patchSettings(context, auth, { businessSubtype: 'atacado' });
      expect(same.statusCode).toBe(200);
      expect((same.json() as { data: Record<string, unknown> }).data).toMatchObject({ businessBranch: 'comercio', businessSubtype: 'atacado' });

      const other = await patchSettings(context, auth, { businessSubtype: 'fabricacao_leve' });
      expect(other.statusCode).toBe(400);
      expect(other.json()).toMatchObject({ code: 'BRANCH_SUBTYPE_MISMATCH' });

      const cleared = await patchSettings(context, auth, { businessSubtype: null });
      expect(cleared.statusCode).toBe(200);
      expect((cleared.json() as { data: Record<string, unknown> }).data.businessSubtype).toBeUndefined();
    });
  });

  it('o mesmo ramo de novo mantém o subtipo gravado', async () => {
    await withApp(async (context, auth) => {
      expect((await patchSettings(context, auth, { businessBranch: 'comercio', businessSubtype: 'loja_virtual' })).statusCode).toBe(200);
      const again = await patchSettings(context, auth, { businessBranch: 'comercio' });
      expect(again.statusCode).toBe(200);
      expect((again.json() as { data: Record<string, unknown> }).data.businessSubtype).toBe('loja_virtual');
    });
  });

  it('valor fora da lista é 400 de validação', async () => {
    await withApp(async (context, auth) => {
      const response = await patchSettings(context, auth, { businessBranch: 'agro' });
      expect(response.statusCode).toBe(400);
      expect(await companyType(context, auth)).toBe('services_and_commerce');
    });
  });
});

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const migrationName = '20261201100000_company_branch.sql';
const migrationPath = new URL(migrationName, scriptsDir);
const downPath = new URL(`down/${migrationName}`, scriptsDir);
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(migrationPath);
const down = read(downPath);
const c4 = read(new URL('20261128110000_rls_e_auditoria_completos.sql', scriptsDir));

function quotedList(values: readonly string[]): string {
  return values.map((value) => `'${value}'`).join(', ');
}

describe(`migração ${migrationName} (F1-A4)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/imu);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
    expect(sql).not.toMatch(/^\s*GRANT\b/imu);
  });

  it('acrescenta as colunas do ramo em company_settings com os tipos e padrões do plano', () => {
    expect(sql).toMatch(/ADD COLUMN business_branch text,/u);
    expect(sql).toMatch(/ADD COLUMN business_subtype text,/u);
    expect(sql).toMatch(/ADD COLUMN branch_source text,/u);
    expect(sql).toMatch(/ADD COLUMN branch_confirmed_at timestamp with time zone,/u);
    expect(sql).toMatch(/ADD COLUMN cnae_secondary text\[\] DEFAULT '\{\}'::text\[\] NOT NULL,/u);
    expect(sql).toMatch(/ADD COLUMN onboarding_state jsonb DEFAULT '\{\}'::jsonb NOT NULL;/u);
    expect(sql).toMatch(/ADD COLUMN type text;/u);
  });

  it('as constraints aceitam só os 4 ramos, o subtipo do próprio ramo e as duas origens', () => {
    expect(sql).toContain(`CONSTRAINT company_settings_business_branch_check CHECK ((business_branch IS NULL) OR (business_branch = ANY (ARRAY[${quotedList(BUSINESS_BRANCHES)}]::text[])))`);
    // Esta migração é histórica: ela guarda os subtipos da F1. Os subtipos fiscais da F4-M7 entram pela migração
    // 20261210000615 (f4-subtipos-de-ramo-migration.test.ts), que troca a CHECK; por isso a lista aqui é fixa.
    const f1Subtypes: Record<string, readonly string[]> = {
      comercio: ['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual'],
      servicos: ['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais'],
      industria: ['fabricacao_leve'],
    };
    for (const [branch, subtypes] of Object.entries(f1Subtypes)) {
      expect(sql, branch).toContain(`((business_branch = '${branch}') AND (business_subtype = ANY (ARRAY[${quotedList(subtypes)}]::text[])))`);
      // O que a F1 tinha continua valendo no código de hoje.
      for (const subtype of subtypes) expect(BRANCH_SUBTYPES[branch as keyof typeof BRANCH_SUBTYPES], subtype).toContain(subtype);
    }
    expect(sql).toContain('CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR');
    expect(sql).toContain("CONSTRAINT company_settings_branch_source_check CHECK ((branch_source IS NULL) OR (branch_source = ANY (ARRAY['cnae', 'manual']::text[])))");
    expect(sql).toContain("CONSTRAINT company_settings_onboarding_state_object_check CHECK (jsonb_typeof(onboarding_state) = 'object')");
    expect(sql).toContain("CONSTRAINT companies_type_check CHECK ((type IS NULL) OR (type = ANY (ARRAY['services', 'commerce', 'services_and_commerce', 'internal']::text[])))");
  });

  it('não mexe nas políticas de RLS e confere, falhando fechado, que continuam no lugar', () => {
    expect(sql).not.toMatch(/\b(CREATE|ALTER|DROP) POLICY\b/u);
    expect(sql).not.toMatch(/\b(DISABLE|NO FORCE) ROW LEVEL SECURITY\b/u);
    // A política de escopo da C4 continua lá, igual.
    expect(c4).toContain("CREATE POLICY company_settings_app_scope ON public.company_settings TO dz23_app USING ((tenant_id = current_setting('dz23.tenant_id'::text, true)) AND (company_id = current_setting('dz23.company_id'::text, true)))");
    const check = sql.slice(sql.indexOf('DO $f1a4_check$'));
    expect(sql.indexOf('DO $f1a4_check$')).toBeGreaterThan(sql.indexOf('ADD COLUMN business_branch'));
    expect(check).toContain("'company_settings_app_scope'");
    expect(check).toContain("'company_settings_migrator'");
    expect(check).toContain("'companies_app_update'");
    expect(check).toContain('relrowsecurity');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain("current_setting(''dz23.company_id''::text, true)");
    expect(check).toContain('aclexplode');
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F1A4_");
  });

  it('tem o down/ que desfaz exatamente o que a migração faz', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    for (const column of ['business_branch', 'business_subtype', 'branch_source', 'branch_confirmed_at', 'cnae_secondary', 'onboarding_state']) {
      expect(down, column).toContain(`DROP COLUMN IF EXISTS ${column}`);
    }
    expect(down).toContain('ALTER TABLE public.companies');
    expect(down).toContain('DROP COLUMN IF EXISTS type');
    for (const constraint of ['company_settings_business_branch_check', 'company_settings_business_subtype_check', 'company_settings_branch_source_check', 'company_settings_onboarding_state_object_check', 'companies_type_check']) {
      expect(down, constraint).toContain(`DROP CONSTRAINT IF EXISTS ${constraint}`);
    }
    expect(down).not.toMatch(/\b(CREATE|ALTER|DROP) POLICY\b/u);
    expect(down).not.toMatch(/\bCASCADE\b/u);
  });
});
