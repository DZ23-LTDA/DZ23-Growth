import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  DEFAULT_OPERATION_RULES,
  FiscalProfileService,
  defaultOperationRuleId,
  postgresFiscalProfileBackend,
} from '../api/src/fiscal/profile/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FiscalProfileActorContext, FiscalProfileError } from '../api/src/fiscal/profile/index.js';

/*
 * F4-C2 no Postgres real (banco descartável dz23_f4_c2, migrações até a 20261210000500):
 *   - backfill: versão a partir de company_settings.tax_regime; empresa sem regime → sem versão + REGIME_AUSENTE no
 *     relatório do legado; regras padrão sem alíquota com o id determinístico do TS; repetir não duplica;
 *   - serviço no Postgres: mudança em 2027 não muda 2026; knownAt antigo devolve o regime antigo; prévia + confirmação;
 *     regra de operação com versão nova e a anterior fechada no mesmo instante;
 *   - banco: conteúdo imutável, fechar só uma vez, sem DELETE/TRUNCATE, sobreposição recusada, cadeia de versões,
 *     CHECK de coerência e dos tributos; RLS: a empresa B não lê nem grava perfil ou regra da A.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();

type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-C2: perfil fiscal e regras por operação no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let service: FiscalProfileService;
  let companyA: Scope;
  let companyB: Scope;
  let companyNoRegime: Scope;
  const events: AuditEvent[] = [];

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; hint?: string }) => ({ code: failure.code, constraint: failure.constraint, hint: failure.hint }));
  const rejection = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as FiscalProfileError);

  async function company(cnpj: string, taxRegime: string | null): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-C2', 'active')",
      [companyId, tenantId, `company-f4c2-${companyId}`]);
    await admin.query('INSERT INTO company_settings (id, tenant_id, company_id, cnpj, tax_regime) VALUES ($1, $2, $3, $4, $5)',
      [randomUUID(), tenantId, companyId, cnpj, taxRegime]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-c2') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  /** dz23_app no escopo da empresa, numa transação desfeita no fim. */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  const ctxOf = (scope: Scope): FiscalProfileActorContext => ({
    scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: 'contador-SINTETICO', audit: async (event) => { events.push(event); },
  });
  let seq = 0;
  const key = () => `chave-c2-int-${++seq}-${randomUUID()}`;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    // Relógio do teste um minuto à frente: o "agora" do knownAt padrão enxerga o que o banco acabou de gravar.
    service = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock: { now: () => new Date(Date.now() + 60_000) } });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-C2', 'active')", [tenantId, `tenant-f4c2-${tenantId}`]);
    companyA = await company('12345678000195', 'simples_nacional');
    companyB = await company('11222333000181', 'lucro_real');
    companyNoRegime = await company('11444777000161', null);
    await admin.query('SELECT dz23_private.f4_c2_backfill_fiscal_profiles($1)', [tenantId]);
  }, 60_000);

  afterAll(async () => {
    await admin.query('BEGIN');
    try {
      for (const table of ['fiscal_profile_versions', 'fiscal_operation_rules']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM fiscal_profile_versions WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_operation_rules WHERE tenant_id = $1', [tenantId]);
      for (const table of ['fiscal_profile_versions', 'fiscal_operation_rules']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM legacy_migration_reports WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('BEGIN');
    try {
      const { rows } = await admin.query<{ target: string; trigger: string }>(`
        SELECT format('%I.%I', n.nspname, c.relname) AS target, quote_ident(t.tgname) AS trigger
          FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
         WHERE p.proname = 'reject_audit_mutation' AND NOT t.tgisinternal AND c.relname = 'audit_trail'`);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} DISABLE TRIGGER ${row.trigger}`);
      await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]);
      for (const row of rows) await admin.query(`ALTER TABLE ${row.target} ENABLE TRIGGER ${row.trigger}`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  it('backfill cria versão a partir do tax_regime; empresa sem regime fica sem versão com aviso; repetir não duplica', async () => {
    const rows = (await admin.query(`SELECT company_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, emission_environment, fiscal_provider_override,
        valid_from::text AS valid_from, valid_to, reason, created_by FROM fiscal_profile_versions WHERE tenant_id = $1 ORDER BY regime`, [tenantId])).rows;
    expect(rows).toEqual([
      { company_id: companyB.companyId, regime: 'lucro_real', crt: '3', pis_cofins_regime: 'nao_cumulativo', ibs_cbs_regime: 'regular', emission_environment: 'homologacao',
        fiscal_provider_override: null, valid_from: '2026-01-01', valid_to: null, reason: 'migracao F4', created_by: 'system:migracao-f4-c2' },
      { company_id: companyA.companyId, regime: 'simples_nacional', crt: '1', pis_cofins_regime: 'simples', ibs_cbs_regime: 'simples', emission_environment: 'homologacao',
        fiscal_provider_override: null, valid_from: '2026-01-01', valid_to: null, reason: 'migracao F4', created_by: 'system:migracao-f4-c2' },
    ]);
    const report = (await admin.query("SELECT warnings FROM legacy_migration_reports WHERE tenant_id = $1 AND company_id = $2 AND migration = '20261210000500'",
      [tenantId, companyNoRegime.companyId])).rows[0] as { warnings: Array<{ reason: string; id: string; nextAction: string }> };
    expect(report.warnings).toEqual([{ resource: 'fiscal_profile_versions', id: companyNoRegime.establishmentId, reason: 'REGIME_AUSENTE',
      nextAction: 'Configure o regime tributário em Configurações fiscais' }]);
    expect((await rejection(service.profileAt(companyNoRegime, companyNoRegime.establishmentId, '2026-12-10', new Date())))?.code).toBe('FISCAL_PROFILE_MISSING');

    const ruleIds = (await admin.query('SELECT rule_id::text AS id FROM fiscal_operation_rules WHERE tenant_id = $1 AND company_id = $2 ORDER BY rule_id',
      [tenantId, companyA.companyId])).rows.map((row) => row.id);
    // A função de backfill é a da 000500: cria as 8 regras padrão dela (a "Venda ao consumidor" da NFC-e veio na 20261210001240).
    const rulesOf000500 = DEFAULT_OPERATION_RULES.filter((rule) => rule.key !== 'venda_consumidor');
    expect(ruleIds).toEqual(rulesOf000500.map((rule) => defaultOperationRuleId(companyA, rule.key)).sort());
    const withRate = (await admin.query(`SELECT count(*)::int AS n FROM fiscal_operation_rules WHERE tenant_id = $1
        AND (taxes #> '{icms,ratePpm}' <> 'null'::jsonb OR taxes #> '{iss,ratePpm}' <> 'null'::jsonb OR taxes #> '{icms,cst}' <> 'null'::jsonb)`, [tenantId])).rows[0];
    expect(withRate).toEqual({ n: 0 });
    const audit = (await admin.query("SELECT action, count(*)::int AS n FROM audit_trail WHERE tenant_id = $1 AND action LIKE 'fiscal_rule.%' GROUP BY action ORDER BY action",
      [tenantId])).rows;
    expect(audit).toEqual([{ action: 'fiscal_rule.operation_rule.backfill', n: 3 }, { action: 'fiscal_rule.profile.backfill', n: 2 }]);

    expect((await admin.query('SELECT dz23_private.f4_c2_backfill_fiscal_profiles($1) AS created', [tenantId])).rows[0]).toEqual({ created: 0 });
    expect((await admin.query('SELECT count(*)::int AS n FROM fiscal_operation_rules WHERE tenant_id = $1', [tenantId])).rows[0])
      .toEqual({ n: 3 * rulesOf000500.length });
  });

  it('serviço no Postgres: mudança de regime em 2027 não muda 2026; knownAt anterior à correção devolve o regime antigo', async () => {
    const ctx = ctxOf(companyA);
    const original = await service.profileAt(companyA, companyA.establishmentId, '2026-06-01', new Date(Date.now() + 30_000));
    expect(original.regime).toBe('simples_nacional');
    const future = await service.changeRegime(ctx, companyA.establishmentId, { regime: 'lucro_presumido', validFrom: '2027-01-01', reason: 'Exclusão SINTETICO' }, key());
    expect(future).toMatchObject({ regime: 'lucro_presumido', crt: '3', validFrom: '2027-01-01', validTo: null });
    expect(await service.profileAt(companyA, companyA.establishmentId, '2026-12-31', future.recordedAt))
      .toMatchObject({ regime: 'simples_nacional', validTo: '2027-01-01' });
    expect((await service.profileAt(companyA, companyA.establishmentId, '2027-01-01', future.recordedAt)).regime).toBe('lucro_presumido');
    // Antes da mudança, 2027 ainda era Simples.
    expect((await service.profileAt(companyA, companyA.establishmentId, '2027-06-01', original.recordedAt)).regime).toBe('simples_nacional');
    // Fechar e inserir na mesma transação: o fim da versão antiga = o início da nova (mesmo instante).
    const same = (await admin.query(`SELECT count(*)::int AS n FROM fiscal_profile_versions o JOIN fiscal_profile_versions n
        ON n.tenant_id = o.tenant_id AND n.establishment_id = o.establishment_id AND n.recorded_at = o.superseded_at
       WHERE o.id = $1`, [original.id])).rows[0];
    expect(same).toEqual({ n: 2 });
  });

  it('prévia + confirmação liga produção; prévia vencida → FISCAL_PREVIEW_STALE', async () => {
    const ctx = ctxOf(companyB);
    const input = { emissionEnvironment: 'producao' as const, validFrom: '2026-12-10', reason: 'Dono liga a produção SINTETICO' };
    const preview = await service.previewActivation(companyB, companyB.establishmentId, input);
    expect((await rejection(service.activate(ctx, companyB.establishmentId, { ...input, previewHash: 'e'.repeat(64) }, key())))?.code).toBe('FISCAL_PREVIEW_STALE');
    const on = await service.activate(ctx, companyB.establishmentId, { ...input, previewHash: preview.previewHash }, key());
    expect(on).toMatchObject({ emissionEnvironment: 'producao', regime: 'lucro_real', validFrom: '2026-12-10' });
    expect((await service.profileAt(companyB, companyB.establishmentId, '2026-12-09', new Date(Date.now() + 30_000))).emissionEnvironment).toBe('homologacao');
  });

  it('regra de operação: versão nova fecha a anterior no mesmo instante; nome repetido na vigência recusado', async () => {
    const ctx = ctxOf(companyA);
    const rule = { name: 'Venda SINTETICO integração', documentType: 'nfe' as const, purpose: 'normal' as const, cfopInternal: '5102', validFrom: '2026-01-01' };
    const v1 = await service.saveOperationRule(ctx, rule, key());
    const v2 = await service.saveOperationRule(ctx, { ...rule, ruleId: v1.id, expectedVersion: 1, icms: { csosn: '102' } }, key());
    expect(v2).toMatchObject({ id: v1.id, version: 2, icms: { csosn: '102' } });
    const history = await service.operationRuleHistory(companyA, v1.id);
    expect(history.map((row) => row.version)).toEqual([1, 2]);
    expect(history[0]!.supersededAt).toBe(history[1]!.recordedAt);
    expect((await service.listOperationRules(companyA, '2026-12-10', v1.recordedAt)).find((row) => row.id === v1.id)?.version).toBe(1);
    expect((await rejection(service.saveOperationRule(ctx, { ...rule, name: 'venda sintetico INTEGRAÇÃO' }, key())))?.code).toBe('FISCAL_OPERATION_RULE_NAME_TAKEN');
  });

  it('banco: conteúdo imutável, fechar uma vez, sem DELETE/TRUNCATE, sobreposição e cadeia recusadas, CHECKs', async () => {
    const id = (await admin.query("SELECT id::text AS id FROM fiscal_profile_versions WHERE tenant_id = $1 AND company_id = $2 AND superseded_at IS NULL ORDER BY valid_from LIMIT 1",
      [tenantId, companyA.companyId])).rows[0]!.id as string;
    expect(await pgFailure(admin.query("UPDATE fiscal_profile_versions SET reason = 'outro' WHERE id = $1", [id]))).toMatchObject({ code: '42501', hint: 'DZ23_FISCAL_PROFILE_IMMUTABLE' });
    expect(await pgFailure(admin.query('DELETE FROM fiscal_profile_versions WHERE id = $1', [id]))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('TRUNCATE fiscal_operation_rules'))).toMatchObject({ code: '42501' });
    // Sobreposição: outra versão corrente com vigência que cruza.
    const overlap = await pgFailure(admin.query(`INSERT INTO fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime,
        valid_from, reason, created_by) VALUES ($1, $2, $3, 'lucro_real', '3', 'nao_cumulativo', 'regular', '2026-03-01', 'SINTETICO', 'teste')`,
      [tenantId, companyA.companyId, companyA.establishmentId]));
    expect(overlap).toMatchObject({ code: '23P01', constraint: 'fiscal_profile_versions_no_overlap' });
    // Coerência: Real com CRT 1.
    const incoherent = await pgFailure(admin.query(`INSERT INTO fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime,
        valid_from, reason, created_by) VALUES ($1, $2, $3, 'lucro_real', '1', 'nao_cumulativo', 'regular', '2030-01-01', 'SINTETICO', 'teste')`,
      [tenantId, companyA.companyId, companyA.establishmentId]));
    expect(incoherent).toMatchObject({ code: '23514', constraint: 'fiscal_profile_versions_coherence_check' });
    // Regra: tributo fora da forma e versão 2 sem fechar a 1.
    const ruleId = defaultOperationRuleId(companyA, 'remessa');
    const badTaxes = await pgFailure(admin.query(`INSERT INTO fiscal_operation_rules (tenant_id, company_id, rule_id, version, name, document_type, purpose, taxes, valid_from, created_by)
        VALUES ($1, $2, $3, 1, 'Alíquota em float SINTETICO', 'nfe', 'normal', $4::jsonb, '2026-01-01', 'teste')`,
      [tenantId, companyA.companyId, randomUUID(), JSON.stringify({ ...DEFAULT_OPERATION_RULES[0]!.taxes, icms: { ...DEFAULT_OPERATION_RULES[0]!.taxes.icms, ratePpm: 18.5 } })]));
    expect(badTaxes).toMatchObject({ code: '23514', constraint: 'fiscal_operation_rules_taxes_check' });
    const chain = await pgFailure(admin.query(`INSERT INTO fiscal_operation_rules (tenant_id, company_id, rule_id, version, name, document_type, purpose, taxes, valid_from, created_by)
        VALUES ($1, $2, $3, 2, 'Remessa SINTETICO 2', 'nfe', 'remessa', $4::jsonb, '2026-01-01', 'teste')`,
      [tenantId, companyA.companyId, ruleId, JSON.stringify(DEFAULT_OPERATION_RULES[0]!.taxes)]));
    expect(chain).toMatchObject({ code: '23514', hint: 'DZ23_OPERATION_RULE_VERSION_CHAIN' });
    const nfseWithCfop = await pgFailure(admin.query(`INSERT INTO fiscal_operation_rules (tenant_id, company_id, rule_id, version, name, document_type, purpose, cfop_internal,
        taxes, valid_from, created_by) VALUES ($1, $2, $3, 1, 'NFS-e com CFOP SINTETICO', 'nfse', 'normal', '5933', $4::jsonb, '2026-01-01', 'teste')`,
      [tenantId, companyA.companyId, randomUUID(), JSON.stringify(DEFAULT_OPERATION_RULES[0]!.taxes)]));
    expect(nfseWithCfop).toMatchObject({ code: '23514', constraint: 'fiscal_operation_rules_nfse_cfop_check' });
  });

  it('dz23_app: só fecha a versão (UPDATE de conteúdo sem privilégio), sem DELETE; a empresa B não lê nem grava o perfil e as regras da A', async () => {
    const seenByB = await asApp(companyB, async () => ({
      profiles: (await app.query('SELECT count(*)::int AS n FROM fiscal_profile_versions WHERE company_id = $1', [companyA.companyId])).rows[0],
      rules: (await app.query('SELECT count(*)::int AS n FROM fiscal_operation_rules WHERE company_id = $1', [companyA.companyId])).rows[0],
    }));
    expect(seenByB).toEqual({ profiles: { n: 0 }, rules: { n: 0 } });
    const insertForA = await asApp(companyB, () => pgFailure(app.query(`INSERT INTO fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt,
        pis_cofins_regime, ibs_cbs_regime, valid_from, reason, created_by) VALUES ($1, $2, $3, 'mei', '4', 'simples', 'simples', '2031-01-01', 'SINTETICO', 'b')`,
      [tenantId, companyA.companyId, companyA.establishmentId])));
    expect(insertForA?.code).toBe('42501');
    // Uma recusa por transação (a recusa aborta a transação).
    const own = {
      update: await asApp(companyA, () => pgFailure(app.query("UPDATE fiscal_profile_versions SET regime = 'mei' WHERE company_id = $1", [companyA.companyId]))),
      remove: await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_operation_rules WHERE company_id = $1', [companyA.companyId]))),
      seen: await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_operation_rules WHERE company_id = $1', [companyA.companyId])).rows[0]),
    };
    expect(own.update?.code).toBe('42501');
    expect(own.remove?.code).toBe('42501');
    expect((own.seen as { n: number }).n).toBeGreaterThanOrEqual(DEFAULT_OPERATION_RULES.length);
    // Estabelecimento de outra empresa: o serviço responde 404 (RLS esconde a linha).
    expect((await rejection(service.changeRegime(ctxOf(companyB), companyA.establishmentId, { regime: 'mei', validFrom: '2026-01-01', reason: 'SINTETICO' }, key())))?.code)
      .toBe('FISCAL_PROFILE_ESTABLISHMENT_NOT_FOUND');
    expect(events.some((event) => event.action === 'fiscal_rule.profile.change')).toBe(true);
  });
});
