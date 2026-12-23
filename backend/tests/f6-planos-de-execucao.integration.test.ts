import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { validEnv } from './helpers/env.js';
import { NO_SEQ_SCAN_TABLES, captureQueries, ensureReportsVolume, explainQueries, volumeCases, volumeExecutor, volumeScope, walkPlan } from './helpers/f6-volume-relatorios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F6-H2 (REQ-F6-033): nenhuma consulta dos relatórios lê inteira uma das tabelas grandes. As consultas são as que o relatório manda de
 * verdade, explicadas no papel da API (o RLS muda o plano). São quatro empresas do mesmo tamanho: com uma só no banco, 12 dos 24 meses
 * são metade da tabela e ler tudo seria o plano certo, sem provar nada. Só roda com `REPORTS_VOLUME_TEST=1` (cerca de 10 minutos para
 * gerar as quatro empresas na primeira vez).
 */
const COMPANIES = ['padrao', 'vizinha-1', 'vizinha-2', 'vizinha-3'];

const describeVolume = process.env.REPORTS_VOLUME_TEST === '1'
  ? describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])
  : describe.skip;

describeVolume('F6-H2: planos de execução dos relatórios com volume SINTETICO', () => {
  const app = new Client({ connectionString: process.env.TENANT_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;

  beforeAll(async () => {
    const migrator = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
    await migrator.connect();
    try { await ensureReportsVolume(migrator, COMPANIES); } finally { await migrator.end(); }
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL!, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000',
    })));
  }, 3_600_000);

  afterAll(async () => {
    await database?.shutdown();
    await app.end();
  });

  it.each(volumeCases().map((item) => [item.name, item] as const))('%s: sem leitura inteira das tabelas grandes', async (_name, item) => {
    const queries = await captureQueries(() => item.run(volumeExecutor(database), { statementTimeoutMs: 60_000 }));
    expect(queries.length).toBeGreaterThan(0);
    const plans = await explainQueries(app, volumeScope(), queries);
    const whole = plans.flatMap(({ query, plan }) => walkPlan(plan)
      .filter((node) => node['Node Type'] === 'Seq Scan' && (NO_SEQ_SCAN_TABLES as readonly string[]).includes(node['Relation Name'] ?? ''))
      .map((node) => `${node['Relation Name']}: ${query.slice(0, 160)}`));
    expect(whole).toEqual([]);
  }, 120_000);
});
