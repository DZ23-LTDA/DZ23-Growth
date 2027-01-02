import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { DEFAULT_OPERATION_RULES, FiscalProfileService, postgresFiscalProfileBackend } from '../api/src/fiscal/profile/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, fakeComposer, fakeOrigins, fakeQuota, fakeResolver, outcome, syntheticRequestVault, emissionClock } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalProfileActorContext } from '../api/src/fiscal/profile/index.js';

/*
 * FIX-DS-A no Postgres real (banco descartável dz23_f4_fixa, todas as migrações até a 20261210001210):
 *   A-02: nota em situacao_incerta com o "documento não encontrado" do emissor vira erro_envio (o gatilho aceita o par
 *         novo) e a tentativa nova sai; timeout da consulta mantém a incerteza; o gatilho continua recusando
 *         processando > erro_envio.
 *   A-03: o banco recusa MEI sem CRT 4 e Presumido/imune não cumulativo (CHECK novo), mesmo gravando direto.
 *   A-07: duas instalações das regras padrão ao mesmo tempo terminam sem 409 (trava da empresa).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyId = randomUUID();
const scope = { tenantId, companyId };

describeWithDatabase('FIX-DS-A: nota presa, perfil coerente e regras padrão (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let establishmentId: string;
  const clock = { now: () => new Date() };
  const provider = new FakeFiscalProvider();
  const composer = fakeComposer();
  let issuance: FiscalIssuanceService;
  let profiles: FiscalProfileService;
  const actor: FiscalActorContext = { tenantId, companyId, actorId: 'dono-fix-ds-a', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
  const profileActor: FiscalProfileActorContext = { scope, actorId: 'dono-fix-ds-a', audit: async () => undefined };
  let sequence = 0;

  const issueUncertain = async () => {
    provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const issued = await issuance.issue(actor, {
      origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `fix-ds-a-${++sequence}-SINTETICO`,
    });
    expect(issued.document.status).toBe('situacao_incerta');
    return issued.document;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-DS-A', 'active')", [tenantId, `tenant-fix-ds-a-${tenantId}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICA FIX-DS-A', 'active')", [companyId, tenantId, `company-fix-ds-a-${companyId}`]);
    const row = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Estabelecimento SINTETICO', '12345678000195', 'America/Sao_Paulo', 'teste:fix-ds-a') RETURNING id::text AS id`,
      [tenantId, companyId]);
    establishmentId = row.rows[0]!.id;
    profiles = new FiscalProfileService({ backend: postgresFiscalProfileBackend(database), clock });
    issuance = new FiscalIssuanceService({
      backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(),
      providers: fakeResolver(provider), quota: fakeQuota(), clock: emissionClock,
      // F4-E5: o cofre do corpo guardado (o reenvio com a mesma referência precisa dele).
      requestVault: syntheticRequestVault(),
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await admin.query('BEGIN');
      const tables = ['fiscal_document_events', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'fiscal_profile_versions', 'fiscal_operation_rules'];
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK').catch(() => undefined);
    }
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown();
    await admin.end();
  });

  it('A-02: "documento não encontrado" tira a nota de situacao_incerta para erro_envio no banco, e a tentativa nova sai', async () => {
    const document = await issueUncertain();
    provider.consultScript = () => outcome('erro_envio', {
      providerStatus: 'nao_localizada', httpStatus: 404, rejection: { code: 'nao_localizada', message: 'O envio não chegou (SINTETICO).' },
    });
    const refreshed = await issuance.refresh(actor, document.id);
    expect(refreshed).toMatchObject({ status: 'erro_envio', rejection: { code: 'nao_localizada' } });
    const stored = await admin.query<{ canonical_status: string }>('SELECT canonical_status FROM fiscal_documents WHERE id = $1', [document.id]);
    expect(stored.rows[0]!.canonical_status).toBe('erro_envio');
    provider.issueScript = (_reference, type) => outcome('processando', { providerStatus: `processando-${type}` });
    const retry = await issuance.retryAfterRejection(actor, document.id, { previewHash: composer.previewHash(), idempotencyKey: `fix-ds-a-retry-${++sequence}-SINTETICO` });
    // F4-E5: depois do "não encontrado", a reemissão reenvia ESTA nota com a MESMA referência (o emissor deduplica).
    expect(retry.document).toMatchObject({ id: document.id, attempt: 1, reference: document.reference });
  });

  it('A-02: timeout da consulta mantém situacao_incerta; o gatilho recusa processando > erro_envio', async () => {
    const document = await issueUncertain();
    provider.consultScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    await issuance.refresh(actor, document.id).catch(() => undefined);
    const stored = await admin.query<{ canonical_status: string }>('SELECT canonical_status FROM fiscal_documents WHERE id = $1', [document.id]);
    expect(stored.rows[0]!.canonical_status).toBe('situacao_incerta');

    provider.consultScript = () => outcome('processando');
    expect((await issuance.refresh(actor, document.id)).status).toBe('processando');
    const forced = await admin.query(
      "UPDATE fiscal_documents SET canonical_status = 'erro_envio', row_version = row_version + 1 WHERE id = $1", [document.id],
    ).then(() => null, (error: { hint?: string }) => error);
    expect(forced).toMatchObject({ hint: 'DZ23_FISCAL_TRANSITION_FORBIDDEN' });
  });

  it('A-03: o banco recusa MEI sem CRT 4 e Presumido/imune não cumulativo; o coerente passa', async () => {
    const insert = (regime: string, crt: string, pis: string, ibs: string) => admin.query(
      `INSERT INTO fiscal_profile_versions (tenant_id, company_id, establishment_id, regime, crt, pis_cofins_regime, ibs_cbs_regime, iss_retention_default,
         nfce_csc_configured, fiscal_provider_override, emission_environment, valid_from, reason, created_by)
       VALUES ($1, $2, $3::uuid, $4, $5, $6, $7, false, false, NULL, 'homologacao', '2026-01-01', 'FIX-DS-A SINTETICO', 'teste:fix-ds-a')`,
      [tenantId, companyId, establishmentId, regime, crt, pis, ibs],
    ).then(() => null, (error: { constraint?: string }) => error.constraint ?? 'outro');
    expect(await insert('mei', '1', 'simples', 'simples')).toBe('fiscal_profile_versions_regime_defaults_check');
    expect(await insert('lucro_presumido', '3', 'nao_cumulativo', 'regular')).toBe('fiscal_profile_versions_regime_defaults_check');
    expect(await insert('imune_isenta', '3', 'nao_cumulativo', 'regular')).toBe('fiscal_profile_versions_regime_defaults_check');
    expect(await insert('mei', '4', 'simples', 'simples')).toBeNull();
    const constraint = await admin.query<{ convalidated: boolean }>(
      "SELECT convalidated FROM pg_constraint WHERE conname = 'fiscal_profile_versions_regime_defaults_check'");
    expect(constraint.rows[0]!.convalidated).toBe(true);
  });

  it('A-07: duas instalações das regras padrão ao mesmo tempo terminam sem 409, cada padrão uma vez', async () => {
    const [first, second] = await Promise.all([profiles.installDefaultOperationRules(profileActor), profiles.installDefaultOperationRules(profileActor)]);
    expect(first.created + second.created).toBe(DEFAULT_OPERATION_RULES.length);
    const count = await admin.query<{ total: string }>('SELECT count(*)::text AS total FROM fiscal_operation_rules WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
    expect(Number(count.rows[0]!.total)).toBe(DEFAULT_OPERATION_RULES.length);
  });
});
