import { randomInt, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DEFAULT_DRE_LAYOUT_NAME, defaultDreLayoutId } from '../api/src/finance/dre/default-layout.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ALL, dreServiceContract, j2Scenario } from './helpers/dre-service-contract.js';
import { validEnv } from './helpers/env.js';
import { codeOf } from './helpers/finance-ledger-service-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceLedgerAuditWriter } from '../api/src/finance/ledger/ledger.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { DreHarness } from './helpers/dre-service-contract.js';

/*
 * F3-B7 no Postgres real (banco descartável dz23_f3_b7, migrações até a 000700), como dz23_app:
 *   - o MESMO contrato do serviço em memória (helpers/dre-service-contract.ts): cenário fixo da J2 por
 *     competência (85827) e por caixa (5827), estorno, retirada fora do resultado, "Não classificado",
 *     escopo de centro e de conta, modelos;
 *   - a migração: modelo padrão por HKDF na criação da empresa (função de padrões nova), RLS (B não lê nem
 *     grava modelo da A), linha sem UPDATE para o app, padrão não apagado nem ausente ao fim da transação,
 *     categoria de outra empresa e fórmula malformada recusadas pelo banco;
 *   - trilha que falha desfaz a gravação do modelo.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;

const auditRequest = { id: 'req-f3-b7', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgFailure = { code?: string; hint?: string; constraint?: string; cause?: PgFailure };
/** Recusa do banco (o erro do pg pode vir embrulhado pelo drizzle em `cause`): código, dica e restrição. */
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; hint?: string; constraint?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.hint ? { hint: current.hint } : {}), ...(current.constraint ? { constraint: current.constraint } : {}) };
      }
      current = current.cause;
    }
    throw error;
  }
}

describeWithDatabase('F3-B7: DRE e modelos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let ledgerService: FinanceLedgerService<DatabaseTransaction>;
  let dre: DreService<DatabaseTransaction>;

  const ledgerAudit: FinanceLedgerAuditWriter<DatabaseTransaction> = (event: AuditEvent, tx, actor) =>
    auditService.recordInTransaction(auditRequest, { ...event, actorId: actor.actorId }, tx);
  const dreAudit = async (event: AuditEvent, tx: DatabaseTransaction | undefined) => {
    await auditService.recordInTransaction(auditRequest, { ...event, actorId: 'usuario-b7' }, tx!);
  };

  async function addCompany(): Promise<FinanceScope> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B7', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b7-${scope.companyId}`]);
    // A criação de empresa chama a função de padrões (nova versão: também o modelo de DRE).
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    return scope;
  }

  const harness = (): DreHarness => ({
    service: ledgerService,
    ledger: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    dre,
    run: (scope, work) => database.withTenantScope(scope, work),
    freshScope: addCompany,
    addParty: async (scope, kind) => {
      const id = randomUUID();
      const document = kind === 'pf' ? String(randomInt(10_000_000_000, 99_999_999_999)) : `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`;
      await admin.query(
        `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, ARRAY['customer', 'supplier'], $5, $6, $7, 'dono-b7', 'teste-b7', 'teste-b7')`,
        [id, scope.tenantId, scope.companyId, kind, kind === 'pf' ? 'Maria Consumidora' : 'Empresa Cliente Ltda', kind === 'pf' ? 'cpf' : 'cnpj', document],
      );
      return id;
    },
    auditActions: async (scope) => (await admin.query(
      'SELECT action FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY occurred_at, id', [scope.tenantId, scope.companyId],
    )).rows.map((row: { action: string }) => row.action),
    context: (scope) => ({ scope, actorId: 'usuario-b7', audit: dreAudit }),
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    ledgerService = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: ledgerAudit }));
    dre = new DreService(postgresDreBackend(database));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B7', 'active')", [tenantId, `tenant-f3b7-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** Limpa como dono (o migrador apaga o modelo padrão; as só-inserção recusam DELETE até do dono, então o gatilho sai só nesta transação). */
  async function cleanup(): Promise<void> {
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM fin_dre_layouts WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
  }

  dreServiceContract(harness);

  it('a empresa nova nasce com o modelo "DRE padrão" (id por HKDF, 15 linhas); rodar os padrões de novo não duplica', async () => {
    const scope = await addCompany();
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const rows = await admin.query(
      `SELECT l.id::text AS id, l.name, l.is_default, (SELECT count(*)::int FROM fin_dre_lines d WHERE d.layout_id = l.id) AS lines
         FROM fin_dre_layouts l WHERE l.tenant_id = $1 AND l.company_id = $2`, [scope.tenantId, scope.companyId]);
    expect(rows.rows).toEqual([{ id: defaultDreLayoutId(scope), name: DEFAULT_DRE_LAYOUT_NAME, is_default: true, lines: 15 }]);
  });

  it('RLS: a empresa B não lê, não altera e não apaga modelo da A; não insere linha no modelo da A', async () => {
    const a = await addCompany();
    const b = await addCompany();
    const layoutA = defaultDreLayoutId(a);
    const seen = await database.withTenantScope(b, (tx) => tx.execute(sql`SELECT count(*)::int AS total FROM public.fin_dre_layouts WHERE id = ${layoutA}::uuid`));
    expect((seen.rows[0] as { total: number }).total).toBe(0);
    const updated = await database.withTenantScope(b, (tx) => tx.execute(sql`UPDATE public.fin_dre_layouts SET name = 'invadido' WHERE id = ${layoutA}::uuid RETURNING id`));
    expect(updated.rows).toHaveLength(0);
    const deleted = await database.withTenantScope(b, (tx) => tx.execute(sql`DELETE FROM public.fin_dre_lines WHERE layout_id = ${layoutA}::uuid RETURNING id`));
    expect(deleted.rows).toHaveLength(0);
    // Linha com o escopo da B apontando para o modelo da A: a FK composta (tenant, empresa, modelo) recusa.
    expect(await refusal(database.withTenantScope(b, (tx) => tx.execute(sql`INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, created_by)
      VALUES (${b.tenantId}, ${b.companyId}, ${layoutA}::uuid, 50, 'x', 'X', 'titulo', 'teste')`)))).toMatchObject({ code: '23503', constraint: 'fin_dre_lines_layout_fkey' });
    // Linha com o escopo da A, pela sessão da B: a política de inserção recusa.
    expect(await refusal(database.withTenantScope(b, (tx) => tx.execute(sql`INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, created_by)
      VALUES (${a.tenantId}, ${a.companyId}, ${layoutA}::uuid, 50, 'x', 'X', 'titulo', 'teste')`)))).toMatchObject({ code: '42501' });
    const name = await admin.query('SELECT name FROM fin_dre_layouts WHERE id = $1', [layoutA]);
    expect(name.rows[0].name).toBe(DEFAULT_DRE_LAYOUT_NAME);
  });

  it('banco: linha sem UPDATE para o app; padrão não é apagado; empresa não fica sem padrão; categoria de outra empresa e fórmula malformada recusadas', async () => {
    const a = await addCompany();
    const b = await addCompany();
    const layoutA = defaultDreLayoutId(a);
    const run = (work: (tx: DatabaseTransaction) => Promise<unknown>) => database.withTenantScope(a, work);
    expect(await refusal(run((tx) => tx.execute(sql`UPDATE public.fin_dre_lines SET label = 'x' WHERE layout_id = ${layoutA}::uuid`)))).toMatchObject({ code: '42501' });
    expect(await refusal(run((tx) => tx.execute(sql`DELETE FROM public.fin_dre_layouts WHERE id = ${layoutA}::uuid`)))).toMatchObject({ hint: 'DZ23_DRE_LAYOUT_DEFAULT_LOCKED' });
    expect(await refusal(run((tx) => tx.execute(sql`UPDATE public.fin_dre_layouts SET is_default = false WHERE id = ${layoutA}::uuid`)))).toMatchObject({ hint: 'DZ23_DRE_LAYOUT_DEFAULT_REQUIRED' });
    expect(await refusal(run((tx) => tx.execute(sql`INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, category_ids, created_by)
      VALUES (${a.tenantId}, ${a.companyId}, ${layoutA}::uuid, 50, 'de_fora', 'De fora', 'categorias', ARRAY[${defaultCategoryId(b, 'aluguel')}]::uuid[], 'teste')`))))
      .toMatchObject({ hint: 'DZ23_DRE_LAYOUT_CATEGORY_UNKNOWN' });
    expect(await refusal(run((tx) => tx.execute(sql`INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, formula, created_by)
      VALUES (${a.tenantId}, ${a.companyId}, ${layoutA}::uuid, 50, 'ruim', 'Ruim', 'formula', '{"op":"soma","terms":[{"key":"receita_bruta","sign":2}]}'::jsonb, 'teste')`))))
      .toMatchObject({ hint: 'DZ23_DRE_LAYOUT_FORMULA_INVALID' });
    // Forma por tipo (CHECK): linha de grupos com categoria.
    expect(await refusal(run((tx) => tx.execute(sql`INSERT INTO public.fin_dre_lines (tenant_id, company_id, layout_id, "position", key, label, kind, dre_groups, category_ids, created_by)
      VALUES (${a.tenantId}, ${a.companyId}, ${layoutA}::uuid, 50, 'mista', 'Mista', 'grupos', ARRAY['custos'], ARRAY[${defaultCategoryId(a, 'aluguel')}]::uuid[], 'teste')`))))
      .toMatchObject({ code: '23514', constraint: 'fin_dre_lines_shape_check' });
    const still = await admin.query('SELECT is_default FROM fin_dre_layouts WHERE id = $1', [layoutA]);
    expect(still.rows[0].is_default).toBe(true);
  });

  it('trilha que falha desfaz a gravação do modelo (nada muda)', async () => {
    const scope = await addCompany();
    const broken = { scope, actorId: 'usuario-b7', audit: async () => { throw new Error('AUDIT_DOWN'); } };
    expect(await codeOf(dre.updateLayout(broken, defaultDreLayoutId(scope), { name: 'Outro nome', lines: [] }))).toBe('AUDIT_DOWN');
    const rows = await admin.query('SELECT name, (SELECT count(*)::int FROM fin_dre_lines d WHERE d.layout_id = l.id) AS lines FROM fin_dre_layouts l WHERE l.id = $1',
      [defaultDreLayoutId(scope)]);
    expect(rows.rows[0]).toEqual({ name: DEFAULT_DRE_LAYOUT_NAME, lines: 15 });
  });

  it('a consulta do DRE pelo app só lê o razão da empresa da sessão (RLS e filtro explícito)', async () => {
    const h = harness();
    const { fx } = await j2Scenario(h);
    const other = await addCompany();
    const report = await dre.report(other, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(report.ledgerCheck.ledgerResultCents).toBe(0);
    const mine = await dre.report(fx.scope, ALL, { from: '2027-03', to: '2027-03', basis: 'caixa' });
    expect(mine.ledgerCheck.ledgerResultCents).toBe(5_827);
  });
});
