import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { companyBusinessUnitIds } from '../api/src/plugins/pos-v2-sales.js';
import { validEnv } from './helpers/env.js';
import {
  adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies,
} from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B2, passo 0 (R-F5-02; ADR-0007 achado P-05): a venda do PDV num caixa ligado a uma unidade de negócio (estoque com
 * saldo por unidade) conclui e baixa a empresa E a unidade, com um movimento coerente (unidade antes/depois preenchidos).
 *
 * Indício (ADR-0007 P-05): o caminho da F2 grava o movimento `pos_sale` com `business_unit_id` e SEM os saldos da unidade,
 * o que o CHECK `inventory_stock_movements_unit_values_consistent` (baseline :2660) recusa. Este arquivo roda primeiro
 * contra o código de HOJE (antes da B2) e depois, SEM MUDANÇA, contra o razão da B2 (os três saldos gravados juntos).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('F5-B2 passo 0: venda do PDV num caixa com unidade de negócio (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let pos: PosRepository;
  let tenantId = '';
  let scope: EstoqueScope;
  let unitId = '';
  let productId = '';
  let saleId = '';

  const unitScope = () => ({ ...scope, businessUnitId: unitId, businessUnitIds: [unitId] });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000',
    })));
    pos = new PosRepository(database);
    const created = await createTenantWithCompanies(admin, 'b2-p05', 1);
    tenantId = created.tenantId;
    scope = created.scopes[0]!;
    unitId = await createBusinessUnit(admin, scope, 'LOJA1');
    productId = await createCatalogProduct(admin, scope, { name: 'Caneta azul', salePrice: '5.00', costPrice: '2.00' });
    // Saldo inicial da UNIDADE pela entrada manual do estoque (o mesmo serviço que a tela usa).
    await new InventoryStockService(database).recordManualMovement({
      ...scope, businessUnitId: unitId, productId, type: 'entrada', quantity: 10, actorId: 'user-estoque', idempotencyKey: `p05-entrada-${randomUUID()}`,
    });
    await pos.openRegister(unitScope(), { operator: 'Caixa da loja 1', initialAmount: 0, actorId: 'user-operadora', businessUnitId: unitId });
  });

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scope.companyId]);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  async function stockOf(): Promise<{ company: string | null; unit: string | null }> {
    await adminCompanyScope(admin, scope);
    const company = await admin.query<{ stock: string }>(
      'SELECT stock::text AS stock FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, productId]);
    const unit = await admin.query<{ stock: string }>(
      'SELECT stock::text AS stock FROM public.inventory_stock_balances WHERE tenant_id = $1 AND company_id = $2 AND business_unit_id = $3 AND product_id = $4',
      [scope.tenantId, scope.companyId, unitId, productId]);
    return { company: company.rows[0]?.stock ?? null, unit: unit.rows[0]?.stock ?? null };
  }

  it('venda do PDV num caixa com unidade de negócio conclui e baixa a empresa e a unidade', async () => {
    expect(await stockOf()).toEqual({ company: '10.000', unit: '10.000' });
    const sale = await pos.finalizeSale(unitScope(), {
      idempotencyKey: `p05-venda-${randomUUID()}`,
      actorId: 'user-operadora',
      businessUnitId: unitId,
      items: [{ productId, name: 'Caneta azul', unitPrice: 5, quantity: 2 }],
      payments: [{ method: 'dinheiro', amount: 10 }],
      discount: 0,
      subtotal: 10,
      total: 10,
    });
    saleId = sale.id;
    expect(sale.status).toBe('concluida');
    expect(await stockOf()).toEqual({ company: '8.000', unit: '8.000' });
    await adminCompanyScope(admin, scope);
    // F5-D3: a venda do PDV (v2 e rota antiga) liga o movimento pela origem (pdv_venda + id da venda); sale_id fica nulo, porque a FK não deferível para pos_sales travaria o turno antes do estoque.
    const { rows } = await admin.query<{ quantity: string; business_unit_id: string; previous_unit_stock: string; resulting_unit_stock: string; previous_stock: string; resulting_stock: string }>(
      `SELECT quantity::text, business_unit_id::text, previous_unit_stock::text, resulting_unit_stock::text, previous_stock::text, resulting_stock::text
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = 'pdv_venda' AND origin_id = $3 AND movement_type = 'pos_sale'`,
      [scope.tenantId, scope.companyId, sale.id]);
    expect(rows).toEqual([{
      quantity: '-2.000', business_unit_id: unitId, previous_unit_stock: '10.000', resulting_unit_stock: '8.000', previous_stock: '10.000', resulting_stock: '8.000',
    }]);
  });

  it('FIX-F5-O4 M5: o dono sem vínculo de unidade lê a venda da unidade pelas unidades da empresa; a lista vazia (quem não é dono) não lê', async () => {
    expect(saleId).not.toBe('');
    const sales = new SaleV2Service(postgresSaleV2Backend(database));
    const ownerUnits = await companyBusinessUnitIds(database, scope);
    expect(ownerUnits).toEqual([unitId]);
    const ctx = (businessUnitIds: string[]) => ({ scope: { ...scope, businessUnitIds }, actorId: 'dono-sem-vinculo', ownerOnly: false, foreignShift: 'not_found' as const,
      audit: async () => undefined });
    expect(await sales.get(ctx(ownerUnits), saleId)).toMatchObject({ id: saleId, businessUnitId: unitId });
    await expect(sales.get(ctx([]), saleId)).rejects.toMatchObject({ code: 'POS_SALE_NOT_FOUND', statusCode: 404 });
  });

  it('cancelar a venda do PDV com unidade devolve a empresa e a unidade', async () => {
    expect(saleId).not.toBe('');
    const cancelled = await pos.cancelSale(unitScope(), { id: saleId, reason: 'Cliente desistiu', operator: 'Caixa da loja 1', actorId: 'user-operadora' });
    expect(cancelled.status).toBe('cancelada');
    expect(await stockOf()).toEqual({ company: '10.000', unit: '10.000' });
  });
});
