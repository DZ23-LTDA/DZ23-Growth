import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresDcePartyReader } from '../api/src/fiscal/dce/index.js';
import { postgresFiscalOriginSources, recipientFromParty } from '../api/src/fiscal/origins/index.js';
import { SettlementLinkConsumer, postgresSettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import { PostgresTransportServiceRepository } from '../api/src/fiscal/transport/transport-service.repository.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { SettlementConsumerBackend } from '../api/src/fiscal/settlement/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * F4-FIX-O19 no Postgres real (banco descartável dz23_fixo19, todas as migrações), como dz23_app:
 *   - T3: a volta do título deixado para trás e a reconferência no MESMO ponto de salvamento — um erro do banco ao gravar a volta
 *     de um título não aborta a transação inteira (os outros continuam conferidos);
 *   - T4: 101 títulos abertos — a página de reconferência é de 100 em rodízio pelo id (o 101º não fica esquecido) e a contagem
 *     para a saúde é 101 (sem limite);
 *   - T6 (R-F4-41): endereço do destinatário/tomador sem endereço principal — cobrança antes de entrega, nos três leitores (venda,
 *     DC-e, transporte); com principal, o principal.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();

describeWithDatabase('F4-FIX-O19: reconferência dos títulos deixados para trás e endereço do destinatário no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;

  const newCompany = async (label: string) => {
    const companyId = randomUUID();
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')",
      [companyId, tenantId, `company-fixo19-${companyId}`, `Empresa SINTETICO FIX-O19 ${label}`]);
    return { tenantId, companyId };
  };
  const trail = async (scope: { tenantId: string; companyId: string }) => (await admin.query<{ action: string; record_id: string }>(
    `SELECT action, record_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 AND resource = 'fiscal_settlement_link' ORDER BY occurred_at, id`,
    [scope.tenantId, scope.companyId])).rows;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO FIX-O19', 'active')", [tenantId, `tenant-fixo19-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('T3: o banco recusa gravar a volta do 2º de 3 títulos — os outros dois ficam conferidos e só o 2º continua aberto', async () => {
    const scope = await newCompany('T3');
    const backend = postgresSettlementConsumerBackend(database);
    const titles = [randomUUID(), randomUUID(), randomUUID()].sort();
    await backend.transaction(scope, async (tx) => {
      for (const [index, title] of titles.entries()) await backend.recordSkipped(tx, scope, { financeDocumentId: title, eventSeq: String(index + 1), code: 'FISCAL_SINTETICO' });
    });
    // Mesmo backend do Postgres, mas a gravação da volta do 2º título dá erro no próprio banco (aborta a transação se não houver SAVEPOINT).
    const failing: SettlementConsumerBackend<DatabaseTransaction> = {
      ...backend,
      recordRecovered: async (tx, s, id) => {
        if (id === titles[1]) {
          await tx.execute(sql`SELECT 1 / 0`);
          return;
        }
        await backend.recordRecovered(tx, s, id);
      },
    };
    const consumer = new SettlementLinkConsumer({ backend: failing, service: { recomputeForFinanceDocument: async () => 1 } });
    expect(await consumer.run(scope)).toMatchObject({ openSkipped: 1 });
    const rows = await trail(scope);
    expect(rows.filter((row) => row.action === 'fiscal.settlement_link.recovered').map((row) => row.record_id).sort()).toEqual([titles[0], titles[2]]);
    expect(await backend.transaction(scope, (tx) => backend.countOpenSkipped(tx, scope))).toBe(1);
  }, 30_000);

  it('T4: 101 abertos — página de 100 em rodízio pelo id (o 101º vem na rodada seguinte) e contagem 101', async () => {
    const scope = await newCompany('T4');
    const backend = postgresSettlementConsumerBackend(database);
    const titles = Array.from({ length: 101 }, () => randomUUID()).sort();
    await backend.transaction(scope, async (tx) => {
      for (const [index, title] of titles.entries()) await backend.recordSkipped(tx, scope, { financeDocumentId: title, eventSeq: String(index + 1), code: 'FISCAL_SINTETICO' });
    });
    const seen = await backend.transaction(scope, async (tx) => ({
      first: await backend.openSkipped(tx, scope, { afterId: null, limit: 100 }),
      wrap: await backend.openSkipped(tx, scope, { afterId: titles[99]!, limit: 100 }),
      count: await backend.countOpenSkipped(tx, scope),
    }));
    expect(seen.first).toEqual(titles.slice(0, 100));
    expect(seen.wrap).toEqual([titles[100], ...titles.slice(0, 99)]);
    expect(seen.count).toBe(101);

    const recomputed: string[] = [];
    const consumer = new SettlementLinkConsumer({ backend, service: { recomputeForFinanceDocument: async (_tx, _scope, id) => {
      recomputed.push(id);
      throw Object.assign(new Error('falha SINTETICO'), { code: 'FISCAL_SINTETICO' });
    } } });
    expect(await consumer.run(scope)).toMatchObject({ openSkipped: 101 });
    expect(recomputed).toEqual(titles.slice(0, 100));
    recomputed.length = 0;
    expect(await consumer.run(scope)).toMatchObject({ openSkipped: 101 });
    expect(recomputed[0]).toBe(titles[100]);
    expect(recomputed).toHaveLength(100);
  }, 60_000);

  it('T6 (R-F4-41): sem principal, o destinatário é o endereço de cobrança (mesmo com a entrega na posição 0) nos três leitores; com principal, o principal', async () => {
    const scope = await newCompany('T6');
    const actor = 'cadastro-sintetico-o19';
    const parties = new DrizzlePartiesRepository(database);
    const cnpjs = ['11222333000181', '11444777000161', '12345678000195'];
    const create = (addresses: Array<{ kind: 'principal' | 'cobranca' | 'entrega'; city: string; cityIbge: string; state: string; postalCode: string }>) =>
      database.withTenantScope(scope, (tx) => parties.create(tx, scope, {
        kind: 'pj', roles: ['customer'], name: `Cliente SINTETICO O19 ${randomUUID().slice(0, 6)}`, document: { kind: 'cnpj', value: cnpjs.shift()! },
        taxpayerIndicator: 'nao_contribuinte',
        addresses: addresses.map((address, index) => ({ ...address, street: `Rua ${address.kind}`, number: String(index + 1), district: 'Centro' })),
      }, actor));
    const entrega = { kind: 'entrega' as const, city: 'Rio de Janeiro', cityIbge: '3304557', state: 'RJ', postalCode: '20010000' };
    const cobranca = { kind: 'cobranca' as const, city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' };
    const principal = { kind: 'principal' as const, city: 'Belo Horizonte', cityIbge: '3106200', state: 'MG', postalCode: '30110000' };
    const readers = async (partyId: string) => database.withTenantScope(scope, async (tx) => {
      const origin = await postgresFiscalOriginSources(database).party(tx, scope, partyId, '2026-12-12');
      return {
        sale: recipientFromParty(origin!).uf,
        dce: (await new PostgresDcePartyReader().find(tx, scope, partyId))?.address?.state ?? null,
        transport: (await new PostgresTransportServiceRepository().partySnapshots(tx, scope, [partyId]))[0]?.address?.uf ?? null,
      };
    });
    const withoutPrincipal = await create([entrega, cobranca]);
    expect(await readers(withoutPrincipal.id)).toEqual({ sale: 'SP', dce: 'SP', transport: 'SP' });
    const withPrincipal = await create([entrega, cobranca, principal]);
    expect(await readers(withPrincipal.id)).toEqual({ sale: 'MG', dce: 'MG', transport: 'MG' });
    const onlyDelivery = await create([entrega]);
    expect(await readers(onlyDelivery.id)).toEqual({ sale: 'RJ', dce: 'RJ', transport: 'RJ' });
  }, 30_000);
});
