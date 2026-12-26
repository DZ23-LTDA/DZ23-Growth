import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real: a aprovação da venda feita sem internet fica gravada na própria linha, é decidida uma vez só, por quem
 * não vendeu nem enviou, e isso vale também para quem escreve direto na tabela. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('SEG-13: aprovação da venda sem internet no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let terminalId = '';
  let shiftId = '';
  let productId = '';
  let deviceId = '';

  const ctx = (actorId: string, scope: EstoqueScope = A, extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
    scope: { ...scope, businessUnitIds: [] }, actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined, ...extra,
  });
  /** Sem saldo no estoque: a venda também tem pendência de estoque, que é resolvida à parte. */
  const send = (unitPriceCents: number) => sync.submit(ctx('caixa-1'), deviceId, {
    deviceId, clientSaleId: randomUUID(), terminalId, shiftId, items: [{ productId, qtyMilli: 1000, unitPriceCents, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: unitPriceCents }], changeCents: 0, offline: { soldAt: new Date().toISOString() },
  });
  const write = async (id: string, set: string) => {
    await database.withTenantScope({ ...A, businessUnitIds: [] }, async (tx) => {
      const { sql } = await import('drizzle-orm');
      await tx.execute(sql`${sql.raw(`UPDATE public.pos_offline_sales SET ${set}`)} WHERE id = ${id}::uuid`);
    });
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    const created = await createTenantWithCompanies(admin, 'seg13b', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    productId = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '100.00', costPrice: '10.00' });
    terminalId = randomUUID();
    deviceId = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal SINTETICO', $4, 'teste', 'teste')`, [terminalId, A.tenantId, A.companyId, terminalId.slice(0, 6).toUpperCase()]);
    await admin.query("INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste')", [A.tenantId, A.companyId]);
    await admin.query('INSERT INTO public.sales_settings (tenant_id, company_id, max_discount_bp) VALUES ($1, $2, 1000)', [A.tenantId, A.companyId]);
    shiftId = (await new ShiftService(postgresShiftBackend(database)).open({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' },
      { terminalId, initialAmountCents: 0, operator: 'Operador SINTETICO' }, `abrir-${randomUUID()}`)).shift.id;
    await sync.registerDevice(ctx('caixa-1'), { deviceId, terminalId });
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await adminCompanyScope(admin, A).catch(() => undefined);
      await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('entra, fica gravada como pendente só para a própria empresa e é decidida uma vez, por outra pessoa', async () => {
    const pending = await send(1);
    expect(pending).toMatchObject({ approval: { state: 'pendente', diffCents: 9_999 } });
    expect(await send(9_000)).toMatchObject({ approval: null });
    const list = async (scope: EstoqueScope) => (await sync.listOfflineSales(ctx('dono-1', scope), { approval: 'pendente' })).items;
    expect(await list(A)).toMatchObject([{ id: pending.offlineSaleId, operatorName: 'Operador SINTETICO', deviceId, approval: { diffCents: 9_999 } }]);
    expect(await list(B)).toEqual([]);
    await expect(sync.decideApproval(ctx('dono-1', B), pending.offlineSaleId, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'POS_OFFLINE_SALE_NOT_FOUND' });
    await expect(sync.decideApproval(ctx('caixa-1'), pending.offlineSaleId, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'POS_OFFLINE_APPROVAL_OTHER_PERSON' });
    const both = await Promise.allSettled([
      sync.decideApproval(ctx('dono-1'), pending.offlineSaleId, { kind: 'aprovar' }),
      sync.decideApproval(ctx('dono-2'), pending.offlineSaleId, { kind: 'contestar', reason: 'Preço fora da tabela SINTETICO' }),
    ]);
    expect(both.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await list(A)).toEqual([]);
  });

  it('o banco recusa decisão de quem vendeu, segunda decisão e mudança da diferença; a pendência de estoque segue à parte', async () => {
    const { offlineSaleId: id } = await send(1);
    const decide = (actor: string, state = 'aprovada') => write(id, `approval_state = '${state}', approval_decided_at = now(), approval_decided_by = '${actor}'`);
    await expect(decide('caixa-1')).rejects.toThrow();
    await expect(write(id, 'approval_diff_cents = 0')).rejects.toThrow();
    await expect(write(id, 'approval_state = NULL')).rejects.toThrow();
    await expect(decide('dono-1', 'contestada')).rejects.toThrow();
    // A pendência de estoque resolvida antes não impede a decisão da alçada.
    await write(id, "resolved_at = now(), resolved_by = 'dono-1', resolution = 'baixada', state = 'aceita'");
    await decide('dono-1');
    await expect(decide('dono-2')).rejects.toThrow();
    await expect(write(id, "state = 'recusada'")).rejects.toThrow();
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT state, resolution, approval_state, approval_diff_cents::int AS diff, approval_decided_by FROM public.pos_offline_sales WHERE id = $1', [id])).rows)
      .toEqual([{ state: 'aceita', resolution: 'baixada', approval_state: 'aprovada', diff: 9_999, approval_decided_by: 'dono-1' }]);
  });
});
