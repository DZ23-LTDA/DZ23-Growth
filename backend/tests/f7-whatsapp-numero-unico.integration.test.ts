import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleIntegrationConnectionRepository } from '../api/src/integration-connections/drizzle-integration-connection.repository.js';
import { DrizzleEvolutionTenantInstanceRepository } from '../api/src/whatsapp/evolution-tenant-instance.repository.js';
import { EvolutionTenantInstanceService } from '../api/src/whatsapp/evolution-tenant-instance.service.js';

import type { IntegrationConnectionRecord } from '../api/src/integration-connections/integration-connection.types.js';
import type { EvolutionInstanceGateway } from '../api/src/whatsapp/evolution-tenant-instance.types.js';

/*
 * PONTOS-W2 (item 2) no Postgres real, como dz23_app: duas pessoas ligando o mesmo número ao mesmo tempo, em duas empresas e nos dois
 * caminhos; só uma consegue. A empresa que perde não fica sabendo de quem é o número e não fica com nada gravado.
 * Dados SINTETICOS; nenhuma rede.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

type Scope = { tenantId: string; companyId: string };
let serial = 0;
/** Um telefone novo por teste, com o nono dígito. */
const newPhone = () => `55119${String(70_000_000 + Math.floor(Math.random() * 9_000_000) + (serial += 1))}`;

describeWithDatabase('PONTOS-W2: um número, um caminho, uma empresa, no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let a: Scope;
  let b: Scope;
  let sameTenant: Scope;

  const record = (scope: Scope): IntegrationConnectionRecord => ({
    id: randomUUID(), ...scope, providerId: 'meta_whatsapp', status: 'connected', lastTestedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    credential: { version: 1, algorithm: 'aes-256-gcm', keyId: 'SINTETICO', salt: 'c2FsdA==', iv: 'aXY=', ciphertext: 'eA==', authTag: 'dGFn' } as IntegrationConnectionRecord['credential'],
  });
  const meta = () => new DrizzleIntegrationConnectionRepository(database);
  const saveMeta = (scope: Scope, phone: string) => meta().upsert(record(scope), { whatsappNumber: phone });
  function evolution(phone: () => string) {
    const names: string[] = [];
    const gateway: EvolutionInstanceGateway = {
      createOrGet: async (name) => { names.push(name); return { state: 'open', conflict: false, created: true }; },
      getConnectionState: async () => 'open', logout: async () => {}, deleteInstance: async () => {}, setWebhook: async () => {},
      listInstances: async () => names.map((instanceName) => ({ instanceName, state: 'open' as const, ownerPhoneNumber: `+${phone()}` })),
    };
    return new EvolutionTenantInstanceService(new DrizzleEvolutionTenantInstanceRepository(database), gateway, { webhookUrl: 'https://api.example.com/x', instanceNamespaceSecret: `segredo-SINTETICO-${randomUUID()}` });
  }
  const outcome = (results: PromiseSettledResult<unknown>[]) => results.map((item) => (item.status === 'fulfilled' ? 'ligou' : (item.reason as { code?: string }).code ?? String(item.reason))).sort();
  const clean = async () => { for (const scope of [a, b, sameTenant]) { await meta().delete(scope, 'meta_whatsapp'); await evolution(() => '').delete(scope); } };

  beforeAll(async () => {
    await admin.connect();
    [a, sameTenant] = (await createTenantWithCompanies(admin, 'pw2-numero-a', 2)).scopes as [Scope, Scope];
    [b] = (await createTenantWithCompanies(admin, 'pw2-numero-b', 1)).scopes as [Scope];
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
  });
  afterAll(async () => { await Promise.allSettled([admin.end(), database?.shutdown()]); });

  it('Meta e Meta, duas empresas ao mesmo tempo, 20 vezes: sempre uma só, e a que perde fica sem conexão', async () => {
    for (let round = 0; round < 20; round += 1) {
      await clean();
      const phone = newPhone();
      const rival = round % 2 ? sameTenant : b;
      expect(outcome(await Promise.allSettled([saveMeta(a, phone), saveMeta(rival, phone)]))).toEqual(['WHATSAPP_NUMBER_IN_USE', 'ligou']);
      const saved = await Promise.all([meta().find(a, 'meta_whatsapp'), meta().find(rival, 'meta_whatsapp')]);
      expect(saved.filter(Boolean)).toHaveLength(1);
    }
  });

  it('Meta e Evolution ao mesmo tempo, em duas empresas e na mesma, 20 vezes: sempre um caminho só', async () => {
    for (let round = 0; round < 20; round += 1) {
      await clean();
      const phone = newPhone();
      const service = evolution(() => phone);
      const target = round % 2 ? a : b;
      await service.connect(target);
      expect(outcome(await Promise.allSettled([saveMeta(a, phone), service.activate(target)]))).toEqual(['WHATSAPP_NUMBER_IN_USE', 'ligou']);
    }
  });

  it('com e sem o nono dígito é o mesmo número; quem desliga libera; trocar de número libera o antigo', async () => {
    await clean();
    const phone = newPhone();
    const other = newPhone();
    await saveMeta(a, phone);
    await expect(saveMeta(b, phone.replace(/^55119/u, '5511'))).rejects.toMatchObject({ code: 'WHATSAPP_NUMBER_IN_USE', statusCode: 409 });
    await saveMeta(a, other);
    await saveMeta(b, phone);
    await meta().delete(a, 'meta_whatsapp');
    const service = evolution(() => other);
    await service.connect(b);
    await service.activate(b);
    await expect(saveMeta(a, other)).rejects.toMatchObject({ code: 'WHATSAPP_NUMBER_IN_USE' });
    await service.disconnect(b);
    await saveMeta(a, other);
  });

  it('a trava não guarda o telefone, e uma empresa não enxerga a reserva da outra', async () => {
    await clean();
    const phone = newPhone();
    await saveMeta(a, phone);
    const rows = (scope: Scope) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql`SELECT * FROM public.channel_routing WHERE channel_key LIKE 'numero:%' AND deleted_at IS NULL`)).rows);
    const own = await rows(a);
    expect(own).toHaveLength(1);
    expect(JSON.stringify(own)).not.toContain(phone.slice(4));
    expect(own[0]).toMatchObject({ status: 'inactive', auto_reply_enabled: false });
    await expect(rows(b)).resolves.toEqual([]);
  });
});
