import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import {
  applyNationalTaxRules,
  createTaxRuleResolver,
  PostgresTaxRuleRepository,
  readNationalTaxRulesFile,
  recordCompanyTaxRuleVersion,
} from '../api/src/fiscal/tax-rules/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { stubCatalog } from './helpers/regras-originais.js';

import type { TaxCalculationSnapshotInput } from '../api/src/fiscal/tax-engine/calculation.repository.js';

/*
 * F4-C1 no Postgres real (banco descartável dz23_f4_c1, migrações até a 20261210000400):
 *   - catálogo: dz23_app não escreve; conteúdo imutável; superseded_at uma vez; sem DELETE; sobreposição recusada;
 *   - correção na MESMA transação, fechando ANTES de inserir: v1.superseded_at = v2.recorded_at e a exclusão não estoura;
 *     inserir antes de fechar (ou em outra transação) é recusado;
 *   - regras da empresa pelo repositório: versão nova, resolvedor com knownAt antigo devolve a versão antiga;
 *   - RLS: a empresa B não lê regra nem cálculo da A;
 *   - snapshot só-inserção: replay, UPDATE/DELETE recusados, total ≠ soma dos itens recusado pelo gatilho;
 *   - loader: carga SINTETICO como migrador (nova → v1; de novo → nada; mudança → v2) e o nacionais.json real.
 * Regras e alíquotas SINTETICO (configuração de teste, nunca lei), exceto a carga do nacionais.json real.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const RUN = randomUUID().slice(0, 8);
const BACKEND = fileURLToPath(new URL('..', import.meta.url));
const DOCUMENT = Buffer.from(`<html>Ato SINTETICO ${RUN}: não é lei.</html>`, 'utf8');
const DOCUMENT_SHA = createHash('sha256').update(DOCUMENT).digest('hex');

type Scope = { tenantId: string; companyId: string; establishmentId: string };

describeWithDatabase('F4-C1: regras tributárias e cálculos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let companyA: Scope;
  let companyB: Scope;
  let dir: string;

  const pgFailure = (promise: Promise<unknown>) => promise.then(() => null,
    (failure: { code?: string; constraint?: string; message?: string }) => ({ code: failure.code, constraint: failure.constraint, message: failure.message }));

  async function company(cnpj: string): Promise<Scope> {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-C1', 'active')",
      [companyId, tenantId, `company-f4c1-${companyId}`]);
    const establishment = await admin.query<{ id: string }>(
      `INSERT INTO company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
       VALUES ($1, $2, true, 'Matriz SINTETICO', $3, 'America/Sao_Paulo', 'teste:f4-c1') RETURNING id::text AS id`, [tenantId, companyId, cnpj]);
    return { tenantId, companyId, establishmentId: establishment.rows[0]!.id };
  }

  /** dz23_app no escopo da empresa, numa transação desfeita no fim (ou confirmada com `commit`). */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function inAdminTransaction<T>(work: () => Promise<T>): Promise<T> {
    await admin.query('BEGIN');
    try {
      const result = await work();
      await admin.query('COMMIT');
      return result;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  const catalogInsert = (ruleId: string, version: number, values: Record<string, unknown> = {}) => {
    const row: Record<string, unknown> = {
      rule_id: ruleId, version, tax_kind: 'icms', scope_kind: 'uf', scope_uf: 'SP', match: JSON.stringify({ ncmPrefix: '2203' }),
      rate_ppm: null, valid_from: '2026-01-01', source_status: 'pendente_fonte', source_act: 'Ato SINTETICO previsto', source_captured_on: '2026-12-10',
      created_by: 'teste:f4-c1', ...values,
    };
    const columns = Object.keys(row);
    return admin.query(`INSERT INTO fiscal_tax_rules (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, Object.values(row));
  };

  const companyContent = (scope: Scope, overrides: Record<string, unknown> = {}) => ({
    taxKind: 'icms', scope: { kind: 'empresa', companyId: scope.companyId }, match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 170000,
    baseReductionPpm: 0, mvaPpm: null, cst: '00', csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null,
    source: { act: 'Configuração SINTETICO da empresa de teste (não é lei)', url: '', article: null, publishedOn: null, capturedOn: '2026-12-01',
      documentSha256: '', status: 'configurada_empresa', validatedBy: null },
    scenarios: ['SINTETICO-c1'], ...overrides,
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-C1', 'active')", [tenantId, `tenant-f4c1-${tenantId}`]);
    companyA = await company('12345678000195');
    companyB = await company('11222333000181');
    dir = await mkdtemp(join(tmpdir(), 'dz23-c1-int-SINTETICO-'));
    await mkdir(join(dir, 'originais', 'regras-fiscais'), { recursive: true });
    await writeFile(join(dir, 'originais', 'regras-fiscais', 'ato-SINTETICO.htm'), DOCUMENT);
  }, 60_000);

  afterAll(async () => {
    await inAdminTransaction(async () => {
      for (const table of ['fiscal_tax_calculations', 'fiscal_company_tax_rules', 'fiscal_tax_rules']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM fiscal_tax_calculations WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM fiscal_company_tax_rules WHERE tenant_id = $1', [tenantId]);
      await admin.query("DELETE FROM fiscal_tax_rules WHERE rule_id LIKE $1", [`teste-c1-${RUN}%`]);
      for (const table of ['fiscal_tax_calculations', 'fiscal_company_tax_rules', 'fiscal_tax_rules']) {
        await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      }
    }).catch(() => undefined);
    await admin.query('DELETE FROM company_establishments WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it('dz23_app não escreve em fiscal_tax_rules (catálogo só do migrador), mas lê com escopo de inquilino', async () => {
    await catalogInsert(`teste-c1-${RUN}-leitura`, 1);
    const denied = await asApp(companyA, () => pgFailure(app.query(
      `INSERT INTO fiscal_tax_rules (rule_id, version, tax_kind, scope_kind, valid_from, source_status, source_act, source_captured_on, created_by)
       VALUES ($1, 1, 'icms', 'nacional', '2026-01-01', 'pendente_fonte', 'x', '2026-12-10', 'app')`, [`teste-c1-${RUN}-app`])));
    expect(denied?.code).toBe('42501');
    const update = await asApp(companyA, () => pgFailure(app.query('UPDATE fiscal_tax_rules SET superseded_at = recorded_at WHERE rule_id = $1', [`teste-c1-${RUN}-leitura`])));
    expect(update?.code).toBe('42501');
    const seen = await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_tax_rules WHERE rule_id = $1', [`teste-c1-${RUN}-leitura`])).rows[0]);
    expect(seen).toEqual({ n: 1 });
    // Sem escopo de inquilino, nada.
    await app.query('BEGIN');
    const unscoped = (await app.query('SELECT count(*)::int AS n FROM fiscal_tax_rules')).rows[0];
    await app.query('ROLLBACK');
    expect(unscoped).toEqual({ n: 0 });
  });

  it('UPDATE de conteúdo da regra recusado; superseded_at só uma vez; DELETE e TRUNCATE recusados', async () => {
    const ruleId = `teste-c1-${RUN}-imutavel`;
    await catalogInsert(ruleId, 1, { scope_uf: 'RJ' });
    expect(await pgFailure(admin.query("UPDATE fiscal_tax_rules SET source_act = 'outro' WHERE rule_id = $1", [ruleId]))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('UPDATE fiscal_tax_rules SET valid_to = $2 WHERE rule_id = $1', [ruleId, '2030-01-01']))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('DELETE FROM fiscal_tax_rules WHERE rule_id = $1', [ruleId]))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('TRUNCATE fiscal_tax_rules'))).toMatchObject({ code: '42501' });
    // Fechar uma vez: o banco grava o instante da transação, não o pedido.
    await admin.query("UPDATE fiscal_tax_rules SET superseded_at = '2000-01-01T00:00:00Z' WHERE rule_id = $1", [ruleId]);
    const row = (await admin.query<{ ok: boolean }>('SELECT superseded_at >= recorded_at AS ok FROM fiscal_tax_rules WHERE rule_id = $1', [ruleId])).rows[0];
    expect(row).toEqual({ ok: true });
    expect(await pgFailure(admin.query('UPDATE fiscal_tax_rules SET superseded_at = recorded_at WHERE rule_id = $1', [ruleId]))).toMatchObject({ code: '42501' });
    // recorded_at do chamador é ignorado (o banco grava o instante da transação).
    await catalogInsert(`${ruleId}-b`, 1, { scope_uf: 'MG', recorded_at: '2000-01-01T00:00:00Z' });
    const recorded = (await admin.query<{ recent: boolean }>("SELECT recorded_at > '2026-01-01'::timestamptz AS recent FROM fiscal_tax_rules WHERE rule_id = $1", [`${ruleId}-b`])).rows[0];
    expect(recorded).toEqual({ recent: true });
  });

  it('correção: fecha v1 e insere v2 na mesma transação com o mesmo instante, sem esbarrar na exclusão', async () => {
    const ruleId = `teste-c1-${RUN}-correcao`;
    await catalogInsert(ruleId, 1, { scope_uf: 'BA' });
    await inAdminTransaction(async () => {
      await admin.query('UPDATE fiscal_tax_rules SET superseded_at = recorded_at WHERE rule_id = $1 AND version = 1', [ruleId]);
      await catalogInsert(ruleId, 2, { scope_uf: 'BA', source_act: 'Ato SINTETICO previsto (corrigido)' });
    });
    const rows = (await admin.query<{ version: number; same: boolean }>(`
      SELECT v1.version, v1.superseded_at = v2.recorded_at AS same FROM fiscal_tax_rules v1 JOIN fiscal_tax_rules v2 ON v2.rule_id = v1.rule_id AND v2.version = 2
       WHERE v1.rule_id = $1 AND v1.version = 1`, [ruleId])).rows;
    expect(rows).toEqual([{ version: 1, same: true }]);
  });

  it('inserir antes de fechar é recusado (cadeia), sobreposição estoura a exclusão; fechar numa transação e inserir em outra é recusado', async () => {
    const ruleId = `teste-c1-${RUN}-ordem`;
    await catalogInsert(ruleId, 1, { scope_uf: 'PR' });
    const insertFirst = await inAdminTransaction(() => pgFailure(catalogInsert(ruleId, 2, { scope_uf: 'PR' })));
    expect(insertFirst?.code).toBe('23514'); // a cadeia recusa antes da exclusão: v1 não foi fechada nesta transação
    // Outra regra lógica, mesmos critérios e vigência sobreposta: exclusão (23P01).
    const overlap = await pgFailure(catalogInsert(`${ruleId}-dup`, 1, { scope_uf: 'PR' }));
    expect(overlap).toMatchObject({ code: '23P01', constraint: 'fiscal_tax_rules_no_overlap' });
    // Fechar numa transação e inserir em outra: a v1 fica fechada, mas a v2 não entra.
    await admin.query('UPDATE fiscal_tax_rules SET superseded_at = recorded_at WHERE rule_id = $1 AND version = 1', [ruleId]);
    expect(await pgFailure(catalogInsert(ruleId, 2, { scope_uf: 'PR' }))).toMatchObject({ code: '23514' });
    // Vigência que não se sobrepõe entra.
    await catalogInsert(`${ruleId}-antes`, 1, { scope_uf: 'PE', valid_from: '2025-01-01', valid_to: '2026-01-01' });
    await catalogInsert(`${ruleId}-depois`, 1, { scope_uf: 'PE', valid_from: '2026-01-01' });
  });

  it('o banco recusa regra oficial sem URL/SHA, pendente com alíquota e critério desconhecido', async () => {
    const base = `teste-c1-${RUN}-check`;
    expect(await pgFailure(catalogInsert(`${base}-1`, 1, { scope_uf: 'GO', source_status: 'oficial', rate_ppm: 1000 })))
      .toMatchObject({ code: '23514', constraint: 'fiscal_tax_rules_oficial_check' });
    expect(await pgFailure(catalogInsert(`${base}-2`, 1, { scope_uf: 'GO', rate_ppm: 1000 })))
      .toMatchObject({ code: '23514', constraint: 'fiscal_tax_rules_pending_check' });
    expect(await pgFailure(catalogInsert(`${base}-3`, 1, { scope_uf: 'GO', match: JSON.stringify({ desconhecido: '1' }) })))
      .toMatchObject({ code: '23514', constraint: 'fiscal_tax_rules_match_check' });
    expect(await pgFailure(catalogInsert(`${base}-4`, 1, { scope_uf: 'GO', rate_ppm: 1000001, source_status: 'oficial', source_url: 'https://www.planalto.gov.br/x',
      source_document_sha256: DOCUMENT_SHA, source_document_file: 'x.htm' }))).toMatchObject({ code: '23514', constraint: 'fiscal_tax_rules_rate_ppm_check' });
  });

  it('regras da empresa: versão nova pelo repositório e resolvedor com knownAt antigo devolve a versão antiga', async () => {
    const ruleId = randomUUID();
    const resolver = createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(database), clock: { now: () => new Date('2030-01-01T00:00:00Z') } });
    const query = { taxKind: 'icms' as const, factDate: '2026-12-10', match: { ufOrigin: 'SP', ufDestination: 'SP' } };
    // Isolamento entre rodadas no mesmo banco: o catálogo nacional é global e só-inserção (uma rodada anterior, deste ou de
    // outro arquivo, pode ter carregado o nacionais.json real). O que a empresa B enxerga ANTES da regra da A é a linha de base;
    // depois da regra da A, B tem de enxergar exatamente a mesma coisa (num banco novo: TAX_RULE_NOT_FOUND).
    const baselineB = await resolver.resolve(companyB, { ...query, knownAt: new Date('2029-01-01T00:00:00Z') });
    const v1 = await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: null, content: companyContent(companyA, { ratePpm: 170000 }) }, 'teste:contador-SINTETICO'));
    expect(v1).toMatchObject({ id: ruleId, version: 1, ratePpm: 170000, supersededAt: null, source: { status: 'configurada_empresa' } });
    // Versão esperada errada: conflito, nada muda.
    await expect(database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: 7, content: companyContent(companyA, { ratePpm: 1 }) }, 'teste:contador-SINTETICO'))).rejects.toMatchObject({ code: 'TAX_RULE_VERSION_CONFLICT' });
    await new Promise((done) => setTimeout(done, 30));
    const v2 = await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: 1, content: companyContent(companyA, { ratePpm: 180000 }) }, 'teste:contador-SINTETICO'));
    expect(v2).toMatchObject({ id: ruleId, version: 2, ratePpm: 180000 });

    const stored = await asApp(companyA, async () => (await app.query(`
      SELECT version, superseded_by, to_char(superseded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS superseded_at
        FROM fiscal_company_tax_rules WHERE rule_id = $1 ORDER BY version`, [ruleId])).rows);
    expect(stored).toEqual([
      { version: 1, superseded_by: 'teste:contador-SINTETICO', superseded_at: v2.recordedAt },
      { version: 2, superseded_by: null, superseded_at: null },
    ]);

    // Entre a v1 e a v2 (o teste espera 30 ms entre as duas gravações): o milissegundo seguinte ao da v1.
    const between = new Date(Date.parse(v1.recordedAt) + 1);
    expect(between.getTime()).toBeLessThan(Date.parse(v2.recordedAt));
    const old = await resolver.resolve(companyA, { ...query, knownAt: between });
    expect(old).toMatchObject({ ok: true, rule: { version: 1, ratePpm: 170000 } });
    const now = await resolver.resolve(companyA, { ...query, knownAt: new Date('2029-01-01T00:00:00Z') });
    expect(now).toMatchObject({ ok: true, rule: { version: 2, ratePpm: 180000 } });
    // Antes de existir a regra: nada (TAX_RULE_NOT_FOUND).
    const before = await resolver.resolve(companyA, { ...query, knownAt: new Date('2020-01-01T00:00:00Z') });
    expect(before).toMatchObject({ ok: false, code: 'TAX_RULE_NOT_FOUND' });

    // Empresa B não lê nem fecha a regra da A.
    const otherRead = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_company_tax_rules WHERE rule_id = $1', [ruleId])).rows[0]);
    expect(otherRead).toEqual({ n: 0 });
    const otherClose = await asApp(companyB, async () => (await app.query(
      "UPDATE fiscal_company_tax_rules SET superseded_at = recorded_at, superseded_by = 'invasor' WHERE rule_id = $1", [ruleId])).rowCount);
    expect(otherClose).toBe(0);
    const resolverB = await resolver.resolve(companyB, { ...query, knownAt: new Date('2029-01-01T00:00:00Z') });
    expect(resolverB).toEqual(baselineB);
    if (resolverB.ok) {
      // Catálogo nacional já carregado: B vê a regra nacional, nunca a da A nem regra de empresa.
      expect(resolverB.rule.id).not.toBe(ruleId);
      expect(['nacional', 'uf', 'municipio']).toContain(resolverB.rule.scope.kind);
    } else {
      expect(resolverB).toMatchObject({ ok: false, code: 'TAX_RULE_NOT_FOUND' });
    }
    // Empresa B não grava regra com o escopo da A (RLS do INSERT).
    const forged = await asApp(companyB, () => pgFailure(app.query(`
      INSERT INTO fiscal_company_tax_rules (tenant_id, company_id, rule_id, version, tax_kind, scope_kind, valid_from, source_status, source_act,
          source_captured_on, created_by)
      VALUES ($1, $2, $3, 1, 'icms', 'empresa', '2026-01-01', 'configurada_empresa', 'SINTETICO', '2026-12-10', 'invasor')`,
    [companyA.tenantId, companyA.companyId, randomUUID()])));
    expect(forged?.code).toBe('42501');
  });

  it('regras da empresa: conteúdo imutável para o app e sobreposição recusada', async () => {
    const ruleId = randomUUID();
    await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: null, content: companyContent(companyA, { taxKind: 'fcp', ratePpm: 20000 }) }, 'teste:contador-SINTETICO'));
    const content = await asApp(companyA, () => pgFailure(app.query('UPDATE fiscal_company_tax_rules SET rate_ppm = 1 WHERE rule_id = $1', [ruleId])));
    expect(content?.code).toBe('42501');
    const remove = await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_company_tax_rules WHERE rule_id = $1', [ruleId])));
    expect(remove?.code).toBe('42501');
    await expect(database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId: randomUUID(), expectedVersion: null, content: companyContent(companyA, { taxKind: 'fcp', ratePpm: 30000 }) }, 'teste:contador-SINTETICO')))
      .rejects.toSatisfy((error: { code?: string; cause?: { code?: string } }) => (error.code ?? error.cause?.code) === '23P01');
  });

  it('FIX-O2: regra com estabelecimento de outra empresa é recusada como TAX_RULE_INVALID antes de gravar', async () => {
    const ruleId = randomUUID();
    const foreign = companyContent(companyA, { taxKind: 'fcp', ratePpm: 10000, scope: { kind: 'estabelecimento', establishmentId: companyB.establishmentId } });
    await expect(database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: null, content: foreign }, 'teste:contador-SINTETICO'))).rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    const stored = await asApp(companyA, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_company_tax_rules WHERE rule_id = $1', [ruleId])).rows[0]);
    expect(stored).toEqual({ n: 0 });
    // O estabelecimento da própria empresa entra.
    const own = await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: null, content: { ...foreign, scope: { kind: 'estabelecimento', establishmentId: companyA.establishmentId } } }, 'teste:contador-SINTETICO'));
    expect(own).toMatchObject({ version: 1, scope: { kind: 'estabelecimento', establishmentId: companyA.establishmentId } });
  });

  it('FIX-O2: troca de versão pelo repositório não deixa janela nem sobreposição (uma versão visível em T−1µs e em T)', async () => {
    const ruleId = randomUUID();
    await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: null, content: companyContent(companyA, { taxKind: 'icms_st', ratePpm: 120000 }) }, 'teste:contador-SINTETICO'));
    const v2 = await database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
      { ruleId, expectedVersion: 1, content: companyContent(companyA, { taxKind: 'icms_st', ratePpm: 130000 }) }, 'teste:contador-SINTETICO'));
    const visible = await asApp(companyA, async () => (await app.query<{ instant: string; versions: number[] }>(`
      SELECT p.instant, array_agg(r.version ORDER BY r.version) FILTER (WHERE r.version IS NOT NULL) AS versions
        FROM (VALUES ('antes', $2::timestamptz - interval '1 microsecond'), ('em', $2::timestamptz)) AS p(instant, at)
        LEFT JOIN fiscal_company_tax_rules r ON r.rule_id = $1
             AND r.recorded_at <= p.at AND (r.superseded_at IS NULL OR p.at < r.superseded_at)
       GROUP BY p.instant ORDER BY p.instant`, [ruleId, v2.recordedAt])).rows);
    expect(visible).toEqual([{ instant: 'antes', versions: [1] }, { instant: 'em', versions: [2] }]);
  });

  it('snapshot: replay com o mesmo insumo e knownAt; UPDATE e DELETE recusados; empresa B não lê', async () => {
    const repository = new PostgresTaxCalculationRepository();
    const knownAt = new Date('2026-12-10T15:00:00.123Z');
    const snapshot: TaxCalculationSnapshotInput = {
      tenantId, companyId: companyA.companyId, establishmentId: companyA.establishmentId,
      input: { SINTETICO: RUN, items: [{ itemId: 'i1', unitCents: 66670 }] }, factDate: '2026-12-10', knownAt,
      engineVersion: 'fiscal-engine:v1', roundingRule: 'nbr5891-half-even-v1', rules: [{ id: 'icms-SINTETICO', version: 1 }],
      result: { items: [{ itemId: 'i1', taxes: [{ taxKind: 'icms', cst: '00', baseCents: 66670, ratePpm: 170000, amountCents: 11334,
        ruleId: 'icms-SINTETICO', ruleVersion: 1, informative: false, withheld: false }] }, { itemId: 'i2', taxes: [] }],
      totals: { icms: { baseCents: 66670, amountCents: 11334 }, documentCents: 66670 } },
      totalCents: 11334, createdBy: 'teste:f4-c1',
    };
    const first = await database.withTenantScope(companyA, (tx) => repository.insert(tx, snapshot));
    const again = await database.withTenantScope(companyA, (tx) => repository.insert(tx, { ...snapshot, createdBy: 'outra' }));
    expect(first.replay).toBe(false);
    expect(again).toEqual({ id: first.id, replay: true });
    const stored = await database.withTenantScope(companyA, (tx) => repository.get(tx, companyA, first.id));
    expect(stored).toMatchObject({ knownAt: '2026-12-10T15:00:00.123Z', factDate: '2026-12-10', totalCents: 11334, engineVersion: 'fiscal-engine:v1' });

    expect(await asApp(companyA, () => pgFailure(app.query('UPDATE fiscal_tax_calculations SET total_cents = 0 WHERE id = $1', [first.id])))).toMatchObject({ code: '42501' });
    expect(await asApp(companyA, () => pgFailure(app.query('DELETE FROM fiscal_tax_calculations WHERE id = $1', [first.id])))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('UPDATE fiscal_tax_calculations SET total_cents = 0 WHERE id = $1', [first.id]))).toMatchObject({ code: '42501' });
    expect(await pgFailure(admin.query('DELETE FROM fiscal_tax_calculations WHERE id = $1', [first.id]))).toMatchObject({ code: '42501' });
    expect(await database.withTenantScope(companyB, (tx) => repository.get(tx, companyB, first.id))).toBeNull();
    const seenByB = await asApp(companyB, async () => (await app.query('SELECT count(*)::int AS n FROM fiscal_tax_calculations WHERE id = $1', [first.id])).rows[0]);
    expect(seenByB).toEqual({ n: 0 });
  });

  it('o gatilho recusa total diferente da soma dos itens e linha com regra fora de rules', async () => {
    const insert = (total: number, ruleId = 'r') => asApp(companyA, () => pgFailure(app.query(`
      INSERT INTO fiscal_tax_calculations (id, tenant_id, company_id, establishment_id, input_sha256, fact_date, known_at, engine_version, rounding_rule,
          rules, result, total_cents, created_by)
      VALUES ($1, $2, $3, $4, $5, '2026-12-10', '2026-12-10T15:00:00Z', 'fiscal-engine:v1', 'nbr5891-half-even-v1', '[{"id":"r","version":1}]'::jsonb,
          $6::jsonb, $7, 'teste')`, [randomUUID(), tenantId, companyA.companyId, companyA.establishmentId, 'a'.repeat(64),
      JSON.stringify({ items: [{ itemId: 'i1', taxes: [{ taxKind: 'icms', amountCents: 100, ruleId, ruleVersion: 1 }] }], totals: { icms: { amountCents: 100 } } }), total])));
    expect(await insert(101)).toMatchObject({ code: '23514' });
    expect((await insert(101))?.message).toContain('TAX_CALCULATION_TOTAL_MISMATCH');
    expect((await insert(100, 'outra'))?.message).toContain('TAX_CALCULATION_INVALID');
    expect(await insert(100)).toBeNull();
    // known_at com microssegundo (fora da forma do id) é recusado.
    const micro = await asApp(companyA, () => pgFailure(app.query(`
      INSERT INTO fiscal_tax_calculations (id, tenant_id, company_id, establishment_id, input_sha256, fact_date, known_at, engine_version, rounding_rule,
          rules, result, total_cents, created_by)
      VALUES ($1, $2, $3, $4, $5, '2026-12-10', '2026-12-10T15:00:00.000123Z', 'fiscal-engine:v1', 'nbr5891-half-even-v1', '[]'::jsonb,
          '{"items":[],"totals":{}}'::jsonb, 0, 'teste')`, [randomUUID(), tenantId, companyA.companyId, companyA.establishmentId, 'b'.repeat(64)])));
    expect(micro?.message).toContain('TAX_CALCULATION_INVALID');
  });

  it('loader como migrador: regra nova vira v1, carga repetida não grava, mudança vira v2 no mesmo instante do fechamento', async () => {
    const ruleId = `teste-c1-${RUN}-carga`;
    const entry = (ratePpm: number) => ({
      id: ruleId, documentFile: 'regras-fiscais/ato-SINTETICO.htm', taxKind: 'pis', scope: { kind: 'uf', uf: 'AC' }, match: { regime: 'lucro_real' },
      ratePpm, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null,
      source: { act: `Ato SINTETICO ${RUN}`, url: 'https://www.planalto.gov.br/SINTETICO', article: 'art. 1º', publishedOn: null, capturedOn: '2026-12-10',
        documentSha256: DOCUMENT_SHA, status: 'oficial', validatedBy: null },
      scenarios: [],
    });
    const load = async (ratePpm: number) => {
      const path = join(dir, `carga-${ratePpm}.json`);
      await writeFile(path, JSON.stringify({ formato: 'dz23-regras-fiscais/1', regras: [entry(ratePpm)] }), 'utf8');
      const file = await readNationalTaxRulesFile(path, { originalsDirectory: join(dir, 'originais') });
      return inAdminTransaction(() => applyNationalTaxRules(admin, file, 'teste:f4-c1'));
    };
    expect(await load(1000)).toMatchObject({ inserted: [ruleId] });
    expect(await load(1000)).toMatchObject({ inserted: [], corrected: [], unchanged: [ruleId] });
    expect(await load(2000)).toMatchObject({ corrected: [ruleId] });
    const rows = (await admin.query<{ version: number; rate_ppm: number; closed: boolean | null }>(`
      SELECT r.version, r.rate_ppm, (r.superseded_at = n.recorded_at) AS closed FROM fiscal_tax_rules r
        LEFT JOIN fiscal_tax_rules n ON n.rule_id = r.rule_id AND n.version = r.version + 1
       WHERE r.rule_id = $1 ORDER BY r.version`, [ruleId])).rows;
    expect(rows).toEqual([{ version: 1, rate_ppm: 1000, closed: true }, { version: 2, rate_ppm: 2000, closed: null }]);
    const file = (await admin.query<{ f: string }>('SELECT source_document_file AS f FROM fiscal_tax_rules WHERE rule_id = $1 AND version = 2', [ruleId])).rows[0];
    expect(file).toEqual({ f: 'regras-fiscais/ato-SINTETICO.htm' });
  });

  it('duas cargas ao mesmo tempo: uma espera a outra, as duas terminam bem e cada mudança é gravada uma vez', async () => {
    const ruleId = `teste-c1-${RUN}-dupla`;
    const arquivo = async (ratePpm: number) => {
      const path = join(dir, `dupla-${ratePpm}.json`);
      await writeFile(path, JSON.stringify({ formato: 'dz23-regras-fiscais/1', regras: [{
        id: ruleId, documentFile: 'regras-fiscais/ato-SINTETICO.htm', taxKind: 'pis', scope: { kind: 'uf', uf: 'RR' }, match: { regime: 'lucro_real' },
        ratePpm, baseReductionPpm: 0, mvaPpm: null, cst: null, csosn: null, cstIbsCbs: null, validFrom: '2026-01-01', validTo: null,
        source: { act: `Ato SINTETICO ${RUN}`, url: 'https://www.planalto.gov.br/SINTETICO', article: 'art. 1º', publishedOn: null, capturedOn: '2026-12-10', documentSha256: DOCUMENT_SHA, status: 'oficial', validatedBy: null },
        scenarios: [] }] }), 'utf8');
      return path;
    };
    const carga = (path: string, ...extra: string[]) => new Promise<{ code: number | null; saida: string }>((done) => {
      const processo = spawn(process.execPath, ['--import', 'tsx', 'scripts/importar-regras-fiscais.ts', '--arquivo', path, '--originais', join(dir, 'originais'), ...extra], { cwd: BACKEND, env: { ...process.env, DATABASE_MIGRATION_URL: migrationUrl } });
      let saida = '';
      for (const fluxo of [processo.stdout, processo.stderr]) fluxo.on('data', (parte: Buffer) => { saida += parte.toString('utf8'); });
      processo.on('close', (code) => done({ code, saida }));
    });
    // Segura a fila até as duas chegarem: as duas esperam antes de começar a transação.
    await admin.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext('dz23:fiscal_tax_rules:carga'))");
    const duas = Promise.all([carga(await arquivo(1000)), carga(await arquivo(2000))]);
    const naFila = async () => Number((await admin.query<{ n: string }>("SELECT count(*) AS n FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())")).rows[0]!.n);
    for (let vez = 0; vez < 300 && await naFila() < 2; vez += 1) await new Promise((done) => { setTimeout(done, 100); });
    expect(await naFila()).toBe(2);
    // Nenhuma abriu a transação antes de chegar a vez: a hora da segunda versão é sempre depois da primeira.
    // `recorded_at` é a hora em que a transação começou, no relógio do banco: as duas têm de ser de depois de a fila abrir.
    const filaAberta = (await admin.query<{ hora: string }>('SELECT pg_catalog.clock_timestamp()::text AS hora')).rows[0]!.hora;
    await admin.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtext('dz23:fiscal_tax_rules:carga'))");
    for (const { code, saida } of await duas) expect(code, saida).toBe(0);
    const { rows } = await admin.query('SELECT version, superseded_at IS NULL AS aberta FROM fiscal_tax_rules WHERE rule_id = $1 ORDER BY version', [ruleId]);
    expect(rows).toEqual([{ version: 1, aberta: false }, { version: 2, aberta: true }]);
    const horas = await admin.query(`SELECT bool_and(recorded_at > $2::timestamptz) AS depois_da_fila, max(recorded_at) FILTER (WHERE version = 2) > max(recorded_at) FILTER (WHERE version = 1) AS em_ordem
      FROM fiscal_tax_rules WHERE rule_id = $1`, [ruleId, filaAberta]);
    expect(horas.rows).toEqual([{ depois_da_fila: true, em_ordem: true }]);
    // Presa além do limite: para com aviso próprio, sem mudar nada.
    await admin.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext('dz23:fiscal_tax_rules:carga'))");
    const presa = await carga(await arquivo(3000), '--espera', '1');
    await admin.query("SELECT pg_catalog.pg_advisory_unlock(pg_catalog.hashtext('dz23:fiscal_tax_rules:carga'))");
    expect(presa).toMatchObject({ code: 1, saida: expect.stringMatching(/TAX_RULE_LOAD_BUSY.*nada mudou no banco/su) });
    expect((await admin.query('SELECT version FROM fiscal_tax_rules WHERE rule_id = $1', [ruleId])).rows).toHaveLength(2);
  }, 90_000);

  async function carregaCatalogoRealEResolve(catalogPath: string, originalsDirectory: string): Promise<void> {
    const file = await readNationalTaxRulesFile(catalogPath, { originalsDirectory });
    const summary = await inAdminTransaction(() => applyNationalTaxRules(admin, file, 'teste:f4-c1'));
    expect(summary.inserted.length + summary.unchanged.length + summary.corrected.length).toBe(file.rules.length);
    const resolver = createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(database), clock: { now: () => new Date('2030-01-01T00:00:00Z') } });
    const knownAt = new Date('2029-12-31T00:00:00Z');
    const pisReal = await resolver.resolve(companyA, { taxKind: 'pis', factDate: '2026-12-10', knownAt, match: { regime: 'lucro_real' } });
    expect(pisReal).toMatchObject({ ok: true, rule: { source: { status: 'oficial' } } });
    // F4-C3: PEND-49 resolvida pela K3 — o PIS cumulativo virou regra oficial (Lei 9.715/1998, art. 8º, I).
    const pisPresumido = await resolver.resolve(companyA, { taxKind: 'pis', factDate: '2026-12-10', knownAt, match: { regime: 'lucro_presumido' } });
    expect(pisPresumido).toMatchObject({ ok: true, rule: { ratePpm: 6500, source: { status: 'oficial', act: expect.stringContaining('9.715') } } });
    // O que ainda não tem fonte continua recusando: a DIFAL a não contribuinte sem regra da empresa.
    const difal = await resolver.resolve(companyA, { taxKind: 'icms_difal', factDate: '2026-12-10', knownAt,
      match: { recipientIcmsTaxpayer: '9', finalConsumer: true, ufDestination: 'BA' }, jurisdiction: { uf: 'BA' } });
    expect(difal).toMatchObject({ ok: false, code: 'TAX_RULE_PENDING_OFFICIAL_SOURCE' });
    // LC 214/2025, art. 542: no dia em que a CBS passa a ser cobrada a regra de PIS acaba e a que vale diz que o tributo está extinto, sem alíquota (R27-B1).
    const pis2027 = await resolver.resolve(companyA, { taxKind: 'pis', factDate: '2027-03-01', knownAt, match: { regime: 'lucro_real' } });
    expect(pis2027).toMatchObject({ ok: true, rule: { id: 'nacional.pis.extinto-desde-2027', ratePpm: null, scenarios: expect.arrayContaining(['efeito:tributo-extinto']) } });
    // R27-B6: o tributo extinto não é cadastrado de volta. Nova, alterada ou só "sem fim": nada é gravado. Encerrada no fim do tributo, entra.
    for (const [taxKind, regime] of [['pis', 'lucro_real'], ['cofins', 'lucro_real'], ['pis_retido', 'lucro_real'], ['cofins_retido', 'lucro_real']] as const) {
      const grava = (ruleId: string, expectedVersion: number | null, vigencia: { validFrom: string; validTo: string | null }) => database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA,
        { ruleId, expectedVersion, content: companyContent(companyA, { taxKind, match: { regime }, cst: null, ratePpm: 6500, ...vigencia }) }, 'teste:contador-SINTETICO'));
      const ruleId = randomUUID();
      for (const vigencia of [{ validFrom: '2026-01-01', validTo: null }, { validFrom: '2026-01-01', validTo: '2027-03-02' }, { validFrom: '2028-01-01', validTo: null }]) {
        await expect(grava(ruleId, null, vigencia), taxKind).rejects.toMatchObject({ code: 'TAX_RULE_INVALID', detail: expect.stringMatching(/acabou em 01\/03\/2027/u) });
      }
      expect(await grava(ruleId, null, { validFrom: '2026-01-01', validTo: '2027-03-01' })).toMatchObject({ version: 1, taxKind });
      await expect(grava(ruleId, 1, { validFrom: '2026-01-01', validTo: null }), taxKind).rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
      const versions = await asApp(companyA, async () => (await app.query('SELECT version, superseded_at FROM fiscal_company_tax_rules WHERE rule_id = $1', [ruleId])).rows);
      expect(versions).toEqual([{ version: 1, superseded_at: null }]);
    }
    // R27-B6: base do ICMS com CBS e IBS. Onde o estado publicou a resposta, a empresa não grava outra; nos demais, só por estado e com motivo.
    const escolha = (ufOrigin: string | undefined, notes: string | null) => database.withTenantScope(companyA, (tx) => recordCompanyTaxRuleVersion(tx, companyA, { ruleId: randomUUID(), expectedVersion: null,
      content: companyContent(companyA, { taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ...(ufOrigin ? { ufOrigin } : {}) }, cst: null, ratePpm: null, validFrom: '2027-01-01', validTo: null,
        scenarios: ['efeito:cbs-ibs-fora-da-base-do-icms'], notes }) }, 'teste:contador-SINTETICO'));
    await expect(escolha('PR', 'Motivo SINTETICO')).rejects.toMatchObject({ code: 'TAX_RULE_INVALID', detail: expect.stringMatching(/PR já respondeu/u) });
    await expect(escolha(undefined, 'Motivo SINTETICO')).rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    await expect(escolha('MG', null)).rejects.toMatchObject({ code: 'TAX_RULE_INVALID' });
    expect(await escolha('SP', 'Motivo SINTETICO')).toMatchObject({ version: 1, match: { ufOrigin: 'SP' } });
  }

  it('nacionais.json real (originais sintéticos) carrega, o resolvedor recusa o que ainda não tem fonte e sem o arquivo a carga é recusada', async () => {
    const nacionais = join(BACKEND, 'data', 'regras-fiscais', 'nacionais.json');
    const stub = await stubCatalog([nacionais]);
    try {
      // Nunca entra regra oficial sem o arquivo guardado.
      await expect(readNationalTaxRulesFile(stub.paths[0]!, { originalsDirectory: stub.emptyDirectory }))
        .rejects.toMatchObject({ code: 'TAX_RULE_SOURCE_HASH_MISMATCH' });
      await carregaCatalogoRealEResolve(stub.paths[0]!, stub.originalsDirectory);
    } finally {
      await stub.cleanup();
    }
  });
});
