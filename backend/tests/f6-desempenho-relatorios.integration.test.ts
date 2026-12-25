import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { REPORT_BUDGET_MS, ensureReportsVolume, p95, runVolumeExport, volumeCases, volumeExecutor } from './helpers/f6-volume-relatorios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';

/*
 * F6-H2 (REQ-F6-031, REQ-F6-032): orçamento de tempo dos relatórios sobre o volume SINTETICO. NÃO entra em `test:rapido` nem no job
 * comum do Postgres: só roda com `REPORTS_VOLUME_TEST=1`, num banco descartável migrado, sem outra carga na máquina (tempo medido
 * com a máquina ocupada não prova nada). Sem o volume, gera antes (cerca de 3 minutos).
 */
const RUNS = 5;
const EXPORT_LIMIT_MS = 60_000;
const EXPORT_LIMIT_RSS = 512 * 2 ** 20;
/** Perto do teto da exportação (50.000 linhas): 12.500 movimentos por mês no volume. */
const EXPORT_PERIOD = { from: '2026-04-01', to: '2026-07-28' };
/** O personalizado tem uma linha por dia e produto vendido. */
const CUSTOM_EXPORT_PERIOD = { from: '2026-04-01', to: '2026-09-04' };

const describeVolume = process.env.REPORTS_VOLUME_TEST === '1'
  ? describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])
  : describe.skip;

describeVolume('F6-H2: tempo dos relatórios com volume SINTETICO', () => {
  let database: DatabaseService;
  let executor: ReportReadExecutor;

  const timesOf = async (run: () => Promise<unknown>): Promise<number[]> => {
    const samples: number[] = [];
    for (let i = 0; i < RUNS; i += 1) {
      const startedAt = performance.now();
      await run();
      samples.push(performance.now() - startedAt);
    }
    return samples;
  };

  beforeAll(async () => {
    const migrator = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
    await migrator.connect();
    try { await ensureReportsVolume(migrator); } finally { await migrator.end(); }
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000',
    })));
    executor = volumeExecutor(database);
  }, 1_800_000);

  afterAll(async () => { await database?.shutdown(); });

  it.each(volumeCases().map((item) => [item.name, item] as const))('%s: p95 dentro do orçamento', async (_name, item) => {
    const samples = await timesOf(() => item.run(executor, { statementTimeoutMs: 60_000 }));
    expect(Math.round(p95(samples)), `tempos: ${samples.map(Math.round).join(', ')} ms`).toBeLessThan(item.budgetMs ?? REPORT_BUDGET_MS);
  }, 330_000);

  it.each(volumeCases().filter((item) => item.paged).map((item) => [item.name, item] as const))('%s: a página 200 custa o mesmo que a página 1 e fica no orçamento', async (_name, item) => {
    const first = p95(await timesOf(() => item.run(executor, { page: 1, statementTimeoutMs: 60_000 })));
    const deep = p95(await timesOf(() => item.run(executor, { page: 200, statementTimeoutMs: 60_000 })));
    expect(deep).toBeLessThan(REPORT_BUDGET_MS);
    expect(deep, `página 1: ${Math.round(first)} ms; página 200: ${Math.round(deep)} ms`).toBeLessThan(Math.max(first, 50) * 10);
  }, 330_000);

  it.each([['movimentacoes_estoque', EXPORT_PERIOD], ['personalizado', CUSTOM_EXPORT_PERIOD]] as const)('%s: exporta perto de 50.000 linhas em menos de 60 s com o processo abaixo de 512 MB', async (reportKey, period) => {
    const done = await runVolumeExport(database, reportKey, period);
    expect(done.status).toBe('pronto');
    expect(done.rows).toBeGreaterThan(45_000);
    expect(done.elapsedMs).toBeLessThan(EXPORT_LIMIT_MS);
    expect(done.rssPeakBytes, `antes: ${Math.round(done.rssBeforeBytes / 2 ** 20)} MB; pico: ${Math.round(done.rssPeakBytes / 2 ** 20)} MB`).toBeLessThan(EXPORT_LIMIT_RSS);
  }, 300_000);
});
