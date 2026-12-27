import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresSaleV2Repository } from '../api/src/pos/sales-v2/sale-v2.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/* SEG-13 no Postgres real: o limite de desconto do caixa é o das configurações de Vendas da própria empresa; sem configuração, sem limite. */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const withLimit = { tenantId, companyId: randomUUID() };
const without = { tenantId, companyId: randomUUID() };

describeWithDatabase('SEG-13: limite de desconto do caixa no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await admin.query('INSERT INTO public.sales_settings (tenant_id, company_id, max_discount_bp) VALUES ($1, $2, 1000)', [tenantId, withLimit.companyId]);
  });

  afterAll(async () => {
    await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('cada empresa lê só o seu limite', async () => {
    const repository = new PostgresSaleV2Repository();
    const read = (session: typeof withLimit, asked: typeof withLimit) => database.withTenantScope(session, (tx) => repository.maxDiscountBp(tx, asked));
    expect(await read(withLimit, withLimit)).toBe(1_000);
    expect(await read(without, without)).toBe(10_000);
    // Mesmo com o escopo errado no código, a sessão da outra empresa não lê o limite desta.
    expect(await read(without, withLimit)).toBe(10_000);
  });
});
