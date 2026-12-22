import { Client, Pool } from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import {
  buildReportResult, metricLookupOf, postgresReportReadExecutor, reportFiltersSchema, reportScopeOf, runReport, sqlStateOf,
} from '../api/src/reports/engine/index.js';
import { cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { MetricDefinition } from '../shared/src/report-metric.types.js';
import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/database.service.js';
import type { ReportScope } from '../api/src/reports/engine/index.js';
import type { LibraryReport, ReportRunContext } from '../api/src/reports/types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-B2 (REQ-F6-031, REQ-F6-032; ADR-0009 §2.10) — a leitura segura do motor no Postgres real, como dz23_app (RLS
 * forçado): tempo-limite → 503 REPORT_TIMEOUT em português e conexão limpa; escrita dentro da execução → 25006 (só
 * leitura); REPEATABLE READ (duas leituras com escrita concorrente no meio veem o mesmo retrato); UMA conexão (pool de
 * 1 não trava, nem com a comparação de períodos); unidades: o dono vê todas, o membro sem unidade só registros sem
 * unidade. Dados SINTETICOS, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const NOW = new Date('2026-12-21T15:00:00.000Z');
const CATALOGO: MetricDefinition[] = [{
  key: 'sintetico_unidades', label: 'Unidades SINTETICO', unit: 'contagem', basis: 'posicao', origin: { tables: ['business_units'], columns: ['id'] },
  formula: 'contagem das unidades visíveis SINTETICO', refresh: 'tempo_real_na_consulta', limitations: ['Nenhuma conhecida.'],
  revealedBy: [{ resource: 'reports', action: 'view' }], estimate: false, domain: 'teste',
}];
const lookup = metricLookupOf(CATALOGO);
const filtros = reportFiltersSchema({});
type Filtros = ReturnType<typeof filtros.parse>;

function preset(key: PresetProfileKey): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

type Linha = { id: string };

/** Relatório de teste que roda o SQL dado no `tx` da execução e devolve um envelope válido. */
function relatorioSql(work: (ctx: ReportRunContext) => Promise<number>, onRun?: (ctx: ReportRunContext) => void): LibraryReport<Filtros, Linha> {
  return {
    key: 'sintetico_banco', title: 'Relatório SINTETICO no banco', module: 'reports',
    access: () => ({ allowed: true }),
    filters: filtros,
    async run(ctx, f) {
      onRun?.(ctx);
      const total = await work(ctx);
      return buildReportResult(ctx, {
        reportKey: 'sintetico_banco', title: 'Relatório SINTETICO no banco', period: f.period, columns: [], rows: [], page: null,
        totals: { unidades: total }, reconciliation: [], metrics: ['sintetico_unidades'],
      }, lookup);
    },
  };
}

const count = async (ctx: ReportRunContext): Promise<number> => {
  const result = await ctx.tx.execute(sql`SELECT count(*)::int AS n FROM public.business_units WHERE tenant_id = ${ctx.tenantId}`);
  return Number((result.rows[0] as { n: number }).n);
};

describeWithDatabase('F6-B2: motor dos relatórios no Postgres real (dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let pool: Pool;
  let database: Pick<DatabaseService, 'getClient'>;
  let tenantId = '';
  let scopeA: EstoqueScope;
  let scopeB: EstoqueScope;
  let unitA1 = '';
  let unitA2 = '';
  const executor = () => postgresReportReadExecutor(database);
  const escopo = (key: PresetProfileKey, units: string[] = [], company = scopeA): ReportScope => reportScopeOf({
    ...company, actorId: `${key}-1`, access: preset(key), memberBusinessUnitIds: units, timeZone: 'America/Sao_Paulo', now: NOW,
  });

  beforeAll(async () => {
    await admin.connect();
    // Pool de 1: a execução inteira (setup, unidades do dono, leituras, comparação) cabe numa conexão.
    // (o DatabaseService exige pool >= 2; aqui o pool do pg com max 1, o mesmo cliente drizzle que o DatabaseService usa)
    pool = new Pool({ connectionString: appUrl, max: 1, connectionTimeoutMillis: 5_000 });
    const client = drizzle(pool);
    database = { getClient: () => client };
    const created = await createTenantWithCompanies(admin, 'f6-b2-motor', 2);
    tenantId = created.tenantId;
    scopeA = created.scopes[0]!;
    scopeB = created.scopes[1]!;
    unitA1 = await createBusinessUnit(admin, scopeA, 'A1');
    unitA2 = await createBusinessUnit(admin, scopeA, 'A2');
    await createBusinessUnit(admin, scopeB, 'B1');
  });

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scopeA.companyId, scopeB.companyId]);
    await pool?.end().catch(() => undefined);
    await admin.end();
  });

  it('pg_sleep(1) com statementTimeoutMs 50 → 503 REPORT_TIMEOUT em português; a conexão volta ao pool limpa (sem o tempo-limite)', async () => {
    const lento = relatorioSql(async (ctx) => {
      await ctx.tx.execute(sql`SELECT pg_sleep(1)`);
      return 0;
    });
    const started = Date.now();
    const error = await runReport(lento, escopo('dono'), {}, { executor: executor(), now: () => NOW, metricLookup: lookup, statementTimeoutMs: 50 })
      .then(() => null, (caught: unknown) => caught as { code?: string; statusCode?: number; message?: string });
    expect(error).toMatchObject({ code: 'REPORT_TIMEOUT', statusCode: 503, message: 'O relatório demorou demais. Escolha um período menor ou menos filtros.' });
    expect(Date.now() - started).toBeLessThan(900);
    // A mesma (única) conexão do pool: o tempo-limite era LOCAL, a transação voltou e nada ficou preso.
    const setting = await database.getClient().execute(sql`SELECT current_setting('statement_timeout') AS t, current_setting('transaction_read_only') AS ro`);
    expect(setting.rows[0]).toMatchObject({ ro: 'off' });
    expect((setting.rows[0] as { t: string }).t).not.toBe('50ms');
    const ok = await runReport(relatorioSql(count), escopo('dono'), {}, { executor: executor(), now: () => NOW, metricLookup: lookup });
    expect(ok.totals).toEqual({ unidades: 2 });
  });

  it('tentativa de escrita dentro do runReport → 25006 (transação só de leitura); nada gravado', async () => {
    const escreve = relatorioSql(async (ctx) => {
      await ctx.tx.execute(sql`UPDATE public.business_units SET name = name || ' X' WHERE tenant_id = ${ctx.tenantId}`);
      return 0;
    });
    const error = await runReport(escreve, escopo('dono'), {}, { executor: executor(), now: () => NOW, metricLookup: lookup }).then(() => null, (caught: unknown) => caught);
    expect(sqlStateOf(error)).toBe('25006');
    const { rows } = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM public.business_units WHERE tenant_id = $1 AND name LIKE '% X'", [tenantId]);
    expect(rows[0]!.n).toBe(0);
  });

  it('REPEATABLE READ: duas leituras na mesma execução, com uma escrita concorrente gravada no meio, veem o mesmo retrato', async () => {
    let first = -1;
    let second = -1;
    let dataAsOf = '';
    const retrato = relatorioSql(async (ctx) => {
      first = await count(ctx);
      await createBusinessUnit(admin, scopeA, 'AC'); // outra conexão, COMMIT imediato
      second = await count(ctx);
      dataAsOf = ctx.dataAsOf;
      return second;
    });
    const result = await runReport(retrato, escopo('dono'), {}, { executor: executor(), now: () => NOW, metricLookup: lookup });
    expect(first).toBe(2);
    expect(second).toBe(2);
    expect(result.dataAsOf).toBe(dataAsOf);
    expect(Math.abs(new Date(result.dataAsOf).getTime() - Date.now())).toBeLessThan(60_000);
    // A execução seguinte (outro retrato) já vê a unidade nova.
    const depois = await runReport(relatorioSql(count), escopo('dono'), {}, { executor: executor(), now: () => NOW, metricLookup: lookup });
    expect(depois.totals).toEqual({ unidades: 3 });
  });

  it('uma conexão: com pool de 1 a execução com comparação de períodos termina (duas leituras no mesmo retrato, nada aninhado)', async () => {
    const contexts: ReportRunContext[] = [];
    const comparado = relatorioSql(count, (ctx) => contexts.push(ctx));
    const result = await Promise.race([
      runReport(comparado, escopo('dono'), { comparison: 'periodo_anterior' }, { executor: executor(), now: () => NOW, metricLookup: lookup }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('travou: segunda conexão esperando o pool de 1')), 8_000)),
    ]);
    expect(contexts).toHaveLength(2);
    expect(contexts[0]!.tx).toBe(contexts[1]!.tx);
    expect(result.totalsComparison).toEqual({ unidades: { currentCents: 3, previousCents: 3, deltaCents: 0, percentBp: 0 } });
  });

  it('escopo de RLS e unidades: o dono vê todas as unidades da empresa; membro com A1 só A1; membro sem unidade = lista vazia; nada da empresa B', async () => {
    const lerEscopo = async (scope: ReportScope) => {
      let seen: Record<string, string> = {};
      await runReport(relatorioSql(async (ctx) => {
        const result = await ctx.tx.execute(sql`SELECT current_setting('dz23.tenant_id') AS tenant, current_setting('dz23.company_id') AS company,
          current_setting('dz23.business_unit_ids') AS units, current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro,
          (SELECT count(*)::int FROM public.business_units) AS visiveis`);
        seen = result.rows[0] as Record<string, string>;
        return 0;
      }), scope, {}, { executor: executor(), now: () => NOW, metricLookup: lookup });
      return seen;
    };
    const dono = await lerEscopo(escopo('dono'));
    expect(dono).toMatchObject({ tenant: scopeA.tenantId, company: scopeA.companyId, iso: 'repeatable read', ro: 'on' });
    expect(dono.units!.split(',').filter(Boolean).length).toBe(3); // A1, A2 e a concorrente do teste anterior
    expect(dono.units).toContain(unitA1);
    expect(dono.units).toContain(unitA2);
    expect(Number(dono.visiveis)).toBe(3); // RLS da empresa: nada da B
    expect((await lerEscopo(escopo('financeiro', [unitA1]))).units).toBe(unitA1);
    expect((await lerEscopo(escopo('vendedor', []))).units).toBe('');
    const outra = await lerEscopo(escopo('dono', [], scopeB));
    expect(outra).toMatchObject({ company: scopeB.companyId });
    expect(Number(outra.visiveis)).toBe(1);
  });
});
