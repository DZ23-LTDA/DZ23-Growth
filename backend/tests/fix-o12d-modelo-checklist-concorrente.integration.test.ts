import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

/*
 * FIX-O12D (triagem O11, T-O11-05) no Postgres real: a edição do modelo de checklist lê o modelo com `FOR UPDATE`. Duas edições
 * simultâneas (uma muda o nome, outra desativa) não se perdem: a segunda espera a primeira gravar, lê o nome novo e mescla.
 * Sem a trava, a segunda leria o nome antigo e o devolveria ao gravar a linha inteira (o último ganha, em silêncio).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const scope = { tenantId, companyId: randomUUID() };
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describeWithDatabase('FIX-O12D: duas edições simultâneas do modelo de checklist no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { now: () => new Date('2026-12-20T12:00:00.000Z') };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO O12D', 'active')", [tenantId, `tenant-o12d-${tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO O12D', 'active')",
      [scope.companyId, tenantId, `empresa-o12d-${scope.companyId}`]);
  });

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('a edição que chega durante outra espera a primeira gravar e mescla: o nome novo E active=false ficam', async () => {
    const backend = postgresServiceOrderBackend(database);
    const module = createServiceOrderModule({ backend, storage: new MemoryServiceOrderStorage(), clock });
    const ctx = serviceOrderContext(scope, 'dono-1', { ownOnly: false });
    const created = await module.checklist.createTemplate(ctx, { name: 'Modelo SINTETICO O12D', items: [{ key: 'liga', label: 'Liga?', type: 'sim_nao' }] });

    let locked!: () => void;
    const holding = new Promise<void>((resolve) => { locked = resolve; });
    // A: transação explícita — trava a linha, avisa, segura um instante e grava o nome novo.
    const first = backend.transaction(scope, async (tx) => {
      const current = await backend.repository.findTemplate(tx, scope, created.id, { lock: true });
      locked();
      await sleep(400);
      await backend.repository.updateTemplate(tx, scope, { ...current!, name: 'Nome novo SINTETICO O12D' }, 'dono-1', clock.now().toISOString());
    });
    await holding;
    // B: a edição do serviço (desativar) começa com a linha travada por A.
    const second = module.checklist.updateTemplate(ctx, created.id, { active: false });
    await Promise.all([first, second]);

    const [final] = (await module.checklist.listTemplates(ctx)).filter((row) => row.id === created.id);
    expect(final).toMatchObject({ name: 'Nome novo SINTETICO O12D', active: false });
  });

  it('duas edições em paralelo pelo serviço (nome e desativar), repetidas: nenhuma se perde', async () => {
    const module = createServiceOrderModule({ backend: postgresServiceOrderBackend(database), storage: new MemoryServiceOrderStorage(), clock });
    const ctx = serviceOrderContext(scope, 'dono-1', { ownOnly: false });
    for (let round = 1; round <= 6; round += 1) {
      const created = await module.checklist.createTemplate(ctx, { name: `Rodada ${round} SINTETICO O12D`, items: [{ key: 'a', label: 'A', type: 'texto' }] });
      await Promise.all([
        module.checklist.updateTemplate(ctx, created.id, { name: `Rodada ${round} nova SINTETICO O12D` }),
        module.checklist.updateTemplate(ctx, created.id, { active: false }),
      ]);
      const [final] = (await module.checklist.listTemplates(ctx)).filter((row) => row.id === created.id);
      expect(final).toMatchObject({ name: `Rodada ${round} nova SINTETICO O12D`, active: false });
    }
  });
});
