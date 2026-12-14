import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { createPostgresPosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

// F0-B7: ids novos a cada execução. Com ids fixos a segunda rodada no mesmo banco batia em
// linhas da primeira (workspace_records/estoque que a limpeza não alcança) e falhava.
const scopeA = { tenantId: randomUUID(), companyId: randomUUID(), userId: randomUUID() };
const scopeB = { tenantId: randomUUID(), companyId: randomUUID(), userId: randomUUID() };
const employeeA = { tenantId: scopeA.tenantId, companyId: scopeA.companyId, userId: randomUUID() };
const employeeB = { tenantId: scopeA.tenantId, companyId: scopeA.companyId, userId: randomUUID() };

describeWithDatabase('tenant isolation through HTTP and PostgreSQL', () => {
  it('persists records in their scope and rejects cross-tenant reads and mutations', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.enable(scopeA, 'calendar');
    moduleAccess.enable(scopeA, 'inventory');
    moduleAccess.enable(scopeB, 'inventory');
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    }, { moduleAccess });
    // F2-F2: os orçamentos do PDV são documentos de venda. O app de teste liga a fachada à API de vendas
    // em memória; aqui o PDV inteiro é o do Postgres (o catálogo onde o produto foi copiado, RLS).
    context.app.posQuotes = createPostgresPosQuotesFacade(context.app.database) as unknown as typeof context.app.posQuotes;
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });

    try {
      await cleanupIdentityFixtures(fixtures);
      await seedIdentity(fixtures, scopeA, 'Empresa A');
      await seedIdentity(fixtures, scopeB, 'Empresa B');
      await seedEmployee(fixtures, employeeA, 'Colaboradora A');
      await seedEmployee(fixtures, employeeB, 'Colaborador B');
      const headersA = { authorization: `Bearer ${await token(scopeA)}` };
      const headersB = { authorization: `Bearer ${await token(scopeB)}` };

      await context.app.workspaceRecords.create({
        ...scopeA,
        resource: 'modules',
        actorId: scopeA.userId,
        data: { recordType: 'module_state', moduleId: 'calendar', enabled: true },
      });
      // F2-I3: produto é do catálogo novo (/api/products responde 410 sem dado) e o saldo da empresa
      // fica em inventory_item_stock; a abertura de saldo é uma entrada de estoque (com movimento).
      const recordA = { id: randomUUID() };
      const recordB = { id: randomUUID() };
      await fixtures.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Produto privado A', $4, 100.00, $5)`,
        [recordA.id, scopeA.tenantId, scopeA.companyId, `SKU-${recordA.id}`, scopeA.userId],
      );
      await fixtures.query(
        `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Produto privado B', $4, 200.00, $5)`,
        [recordB.id, scopeB.tenantId, scopeB.companyId, `SKU-${recordB.id}`, scopeB.userId],
      );
      const openA = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'inventory-open-a-0001' }, payload: { productId: recordA.id, type: 'entrada', quantity: 5 } });
      const openB = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersB, 'idempotency-key': 'inventory-open-b-0001' }, payload: { productId: recordB.id, type: 'entrada', quantity: 7 } });
      expect(openA.statusCode, openA.body).toBe(200);
      expect(openB.statusCode, openB.body).toBe(200);
      const stockOf = async (scope: typeof scopeA, productId: string) => Number((await context.database.withTenantScope(scope, async (db) => db.execute(sql`
        SELECT stock::text AS stock FROM inventory_item_stock WHERE product_id = ${productId}::uuid
      `))).rows[0]?.stock ?? Number.NaN);
      // As rotas antigas não devolvem dado de nenhuma empresa (410), nem a forjada.
      const legacyRoutes = await Promise.all([
        context.app.inject({ method: 'GET', url: '/api/products', headers: headersA }),
        context.app.inject({ method: 'GET', url: `/api/products/${recordA.id}`, headers: headersB }),
        context.app.inject({ method: 'PATCH', url: `/api/products/${recordA.id}`, headers: headersB, payload: { name: 'Ataque B' } }),
        context.app.inject({ method: 'DELETE', url: `/api/products/${recordA.id}`, headers: headersB }),
        context.app.inject({ method: 'GET', url: `/api/products?companyId=${scopeB.companyId}`, headers: headersA }),
      ]);
      for (const response of legacyRoutes) {
        expect(response.statusCode, response.body).toBe(410);
        expect(response.body).not.toContain('Produto privado');
      }
      // A empresa B não mexe no saldo da A (o item da A não existe para ela).
      const crossOpen = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersB, 'idempotency-key': 'inventory-cross-open-b' }, payload: { productId: recordA.id, type: 'entrada', quantity: 1 } });
      expect(crossOpen.statusCode).toBe(404);
      const manualMovementPayload = { productId: recordA.id, type: 'entrada', quantity: 2, reason: 'Reposição controlada' };
      const [manualMovement, repeatedManualMovement] = await Promise.all([
        context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'inventory-entry-a-0001' }, payload: manualMovementPayload }),
        context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'inventory-entry-a-0001' }, payload: manualMovementPayload }),
      ]);
      expect(manualMovement.statusCode, manualMovement.body).toBe(200);
      expect(repeatedManualMovement.statusCode, repeatedManualMovement.body).toBe(200);
      expect(repeatedManualMovement.json().data.id).toBe(manualMovement.json().data.id);
      const crossInventory = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersB, 'idempotency-key': 'inventory-cross-b-0001' }, payload: manualMovementPayload });
      expect(crossInventory.statusCode).toBe(404);
      expect(await stockOf(scopeA, recordA.id)).toBe(7);

      const operator = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/operators', headers: headersA, payload: { name: 'Supervisora A', pin: '4826', role: 'supervisor' } });
      expect(operator.statusCode, operator.body).toBe(200);
      expectNoPinDisclosure(operator.json(), '4826');
      const [validPin, invalidPin] = await Promise.all([
        context.app.inject({ method: 'POST', url: '/api/pos/advanced/operators/verify', headers: headersA, payload: { pin: '4826' } }),
        context.app.inject({ method: 'POST', url: '/api/pos/advanced/operators/verify', headers: headersA, payload: { pin: '0000' } }),
      ]);
      expect(validPin.json().data).toMatchObject({ valid: true, operator: { name: 'Supervisora A', role: 'supervisor' } });
      expect(invalidPin.json().data).toEqual({ valid: false });

      const suspendedPayload = { operator: 'Supervisora A', items: [{ productId: recordA.id, name: 'Produto privado A', quantity: 1, unitPrice: 100 }], discount: 0, idempotencyKey: 'suspended-a-0001' };
      const [suspended, repeatedSuspended] = await Promise.all([
        context.app.inject({ method: 'POST', url: '/api/pos/advanced/suspended', headers: headersA, payload: suspendedPayload }),
        context.app.inject({ method: 'POST', url: '/api/pos/advanced/suspended', headers: headersA, payload: suspendedPayload }),
      ]);
      expect(suspended.statusCode, suspended.body).toBe(200);
      expect(repeatedSuspended.statusCode, repeatedSuspended.body).toBe(200);
      expect(repeatedSuspended.json().data.id).toBe(suspended.json().data.id);
      const crossResume = await context.app.inject({ method: 'POST', url: `/api/pos/advanced/suspended/${suspended.json().data.id}/resume`, headers: headersB });
      expect(crossResume.statusCode).toBe(404);

      // F2-F2: validade no futuro (o domínio recusa validade antes da emissão); a empresa B não mexe no
      // orçamento da A; converter exige a venda concluída do caixa (abaixo, depois da venda).
      const quote = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/quotes', headers: headersA, payload: { validUntil: '2099-12-31', items: suspendedPayload.items, discount: 0, total: 100, idempotencyKey: 'quote-a-00000001' } });
      expect(quote.statusCode, quote.body).toBe(200);
      const crossQuote = await context.app.inject({ method: 'PATCH', url: `/api/pos/advanced/quotes/${quote.json().data.id}`, headers: headersB, payload: { status: 'cancelado' } });
      expect(crossQuote.statusCode, crossQuote.body).toBe(404);
      const opened = await context.app.inject({ method: 'POST', url: '/api/pos/registers/open', headers: headersA, payload: { operator: 'Supervisora A', initialAmount: 0 } });
      expect(opened.statusCode, opened.body).toBe(200);
      const sale = await context.app.inject({ method: 'POST', url: '/api/pos/sales/finalize', headers: { ...headersA, 'idempotency-key': 'sale-a-000000001' }, payload: { items: suspendedPayload.items, payments: [{ method: 'pix', amount: 100 }], discount: 0, subtotal: 100, total: 100, vendor: 'Vendedora A' } });
      expect(sale.statusCode, sale.body).toBe(200);
      const converted = await context.app.inject({ method: 'PATCH', url: `/api/pos/advanced/quotes/${quote.json().data.id}`, headers: headersA, payload: { status: 'convertido', convertedSaleId: sale.json().data.id } });
      expect(converted.statusCode, converted.body).toBe(200);
      expect(converted.json().data).toMatchObject({ status: 'convertido', convertedSaleId: sale.json().data.id });
      expect(await stockOf(scopeA, recordA.id)).toBe(6);
      const insufficientSale = await context.app.inject({ method: 'POST', url: '/api/pos/sales/finalize', headers: { ...headersA, 'idempotency-key': 'sale-a-insufficient-001' }, payload: { items: [{ ...suspendedPayload.items[0], quantity: 10 }], payments: [{ method: 'pix', amount: 1000 }], discount: 0, subtotal: 1000, total: 1000, vendor: 'Vendedora A' } });
      expect(insufficientSale.statusCode, insufficientSale.body).toBe(409);
      expect(insufficientSale.json().error.code).toBe('POS_INSUFFICIENT_STOCK');
      expect(await stockOf(scopeA, recordA.id)).toBe(6);
      const cancellableSale = await context.app.inject({ method: 'POST', url: '/api/pos/sales/finalize', headers: { ...headersA, 'idempotency-key': 'sale-a-cancel-000001' }, payload: { items: suspendedPayload.items, payments: [{ method: 'fiado', amount: 100 }], discount: 0, subtotal: 100, total: 100, vendor: 'Vendedora A' } });
      expect(cancellableSale.statusCode, cancellableSale.body).toBe(200);
      const [cancelledSale, repeatedCancellation] = await Promise.all([
        context.app.inject({ method: 'POST', url: `/api/pos/sales/${cancellableSale.json().data.id}/cancel`, headers: headersA, payload: { reason: 'Teste de estorno', operator: 'Supervisora A' } }),
        context.app.inject({ method: 'POST', url: `/api/pos/sales/${cancellableSale.json().data.id}/cancel`, headers: headersA, payload: { reason: 'Teste de estorno', operator: 'Supervisora A' } }),
      ]);
      expect(cancelledSale.statusCode, cancelledSale.body).toBe(200);
      expect(repeatedCancellation.statusCode, repeatedCancellation.body).toBe(200);
      expect(cancelledSale.json().data.status).toBe('cancelada');
      expect(repeatedCancellation.json().data.status).toBe('cancelada');
      expect(await stockOf(scopeA, recordA.id)).toBe(6);
      const rule = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commission-rules', headers: headersA, payload: { vendor: 'Vendedora A', percent: 5, scope: 'geral' } });
      // F2-I3: a regra antiga do PDV saiu (410 com o destino); a comissão usa as regras da C1.
      expect(rule.statusCode, rule.body).toBe(410);
      expect(rule.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { movedTo: '/api/commission-rules' } });
      // F2-F1: a comissão sai da C6 com o vendedor e a regra do cadastro novo (a regra antiga é a
      // que a E3 copia para commission_rules; aqui copiada à mão, com o vendedor pelo nome).
      const sellerA = randomUUID();
      await fixtures.query(`INSERT INTO public.salespeople (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, 'Vendedora A', 'teste:fixture')`, [sellerA, scopeA.tenantId, scopeA.companyId]);
      await fixtures.query(`INSERT INTO public.commission_rules (tenant_id, company_id, salesperson_id, scope, percent_bp, base, created_by) VALUES ($1, $2, $3, 'geral', 500, 'faturamento', 'teste:fixture')`, [scopeA.tenantId, scopeA.companyId, sellerA]);
      const commission = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId: sale.json().data.id, idempotencyKey: 'sale-commission-0001' } });
      expect(commission.statusCode, commission.body).toBe(200);
      expect(commission.json().data).toMatchObject({ saleId: sale.json().data.id, salespersonId: sellerA, salesDocumentId: expect.any(String) });
      const entries = await fixtures.query<{ amount: string }>('SELECT amount::text AS amount FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2', [scopeA.tenantId, commission.json().data.salesDocumentId]);
      expect(entries.rows).toEqual([{ amount: '5.00' }]);
      const commissionAgain = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId: sale.json().data.id, idempotencyKey: 'sale-commission-0002' } });
      expect(commissionAgain.json().data.salesDocumentId).toBe(commission.json().data.salesDocumentId);
      expect((await fixtures.query('SELECT 1 FROM public.commission_entries WHERE tenant_id = $1', [scopeA.tenantId])).rowCount).toBe(1);
      const manipulatedCommission = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId: sale.json().data.id, amount: 9999, percent: 99, idempotencyKey: 'sale-commission-attack' } });
      expect(manipulatedCommission.statusCode).toBe(400);
      const returned = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId: sale.json().data.id, operator: 'Supervisora A', refundMethod: 'pix', reason: 'defeito', idempotencyKey: 'sale-return-000001' } });
      expect(returned.json().data).toMatchObject({ saleId: sale.json().data.id, refundAmount: 100, items: suspendedPayload.items });
      const secondReturn = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId: sale.json().data.id, operator: 'Supervisora A', refundMethod: 'pix', reason: 'outro', idempotencyKey: 'sale-return-000002' } });
      expect(secondReturn.statusCode).toBe(409);
      const manipulatedReturn = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId: sale.json().data.id, operator: 'Supervisora A', refundMethod: 'pix', refundAmount: 9999, items: [], reason: 'outro', idempotencyKey: 'sale-return-attack' } });
      expect(manipulatedReturn.statusCode).toBe(400);
      const snapshotA = await context.app.inject({ method: 'GET', url: '/api/pos/advanced', headers: headersA });
      const snapshotB = await context.app.inject({ method: 'GET', url: '/api/pos/advanced', headers: headersB });
      expectNoPinDisclosure(snapshotA.json(), '4826');
      expect(snapshotA.json().data).toMatchObject({ operators: [expect.objectContaining({ name: 'Supervisora A' })], suspended: [expect.objectContaining({ id: suspended.json().data.id })] });
      expect(snapshotB.json().data).toMatchObject({ operators: [], suspended: [], quotes: [] });

      // Saldo de cada empresa só na empresa (RLS), lido do catálogo novo.
      const stockQuery = sql`
        SELECT s.tenant_id, s.company_id, i.name, s.stock::text AS stock
        FROM inventory_item_stock s JOIN catalog_items i ON i.id = s.item_id AND i.tenant_id = s.tenant_id AND i.company_id = s.company_id
      `;
      const productA = await context.database.withTenantScope(scopeA, async (db) => db.execute(stockQuery));
      const productB = await context.database.withTenantScope(scopeB, async (db) => db.execute(stockQuery));
      expect(productA.rows).toEqual([
        expect.objectContaining({ tenant_id: scopeA.tenantId, company_id: scopeA.companyId, name: 'Produto privado A', stock: '6.000' }),
      ]);
      expect(productB.rows).toEqual([
        expect.objectContaining({ tenant_id: scopeB.tenantId, company_id: scopeB.companyId, name: 'Produto privado B', stock: '7.000' }),
      ]);
      // Junção O4 (F5-D3, ADR-0008 §9): o movimento da venda do PDV fica com sale_id vazio (o turno é travado por último e a FK
      // não é adiável) e o vínculo é pela ORIGEM: pdv_venda / pdv_cancelamento com o id da venda. Os mesmos números de antes.
      const ledger = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT tenant_id, company_id, product_id::text, movement_type, quantity::text, previous_stock::text, resulting_stock::text, sale_id::text AS sale_id
        FROM inventory_stock_movements
        WHERE origin_kind = 'pdv_venda' AND origin_id = ${sale.json().data.id}
      `));
      expect(ledger.rows).toEqual([
        expect.objectContaining({
          tenant_id: scopeA.tenantId,
          company_id: scopeA.companyId,
          product_id: recordA.id,
          movement_type: 'pos_sale',
          quantity: '-1.000',
          previous_stock: '7.000',
          resulting_stock: '6.000',
          sale_id: null,
        }),
      ]);
      const cancellationLedger = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT movement_type, count(*)::int AS count
        FROM inventory_stock_movements
        WHERE origin_kind IN ('pdv_venda', 'pdv_cancelamento') AND origin_id = ${cancellableSale.json().data.id}
        GROUP BY movement_type
        ORDER BY movement_type
      `));
      expect(cancellationLedger.rows).toEqual([
        { movement_type: 'pos_reversal', count: 1 },
        { movement_type: 'pos_sale', count: 1 },
      ]);
      const financeLedger = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT sale_id::text, movement_type, payment_method, amount::text, status
        FROM pos_finance_ledger_entries
        WHERE sale_id IN (${sale.json().data.id}::uuid, ${cancellableSale.json().data.id}::uuid)
        ORDER BY sale_id, movement_type
      `));
      expect(financeLedger.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ sale_id: sale.json().data.id, movement_type: 'pos_sale', payment_method: 'pix', amount: '100.00', status: 'paid' }),
        expect.objectContaining({ sale_id: cancellableSale.json().data.id, movement_type: 'pos_sale', payment_method: 'fiado', amount: '100.00', status: 'reversed' }),
        expect.objectContaining({ sale_id: cancellableSale.json().data.id, movement_type: 'pos_reversal', payment_method: 'fiado', amount: '-100.00', status: 'reversed' }),
      ]));
      // F3-C2: o título do PDV nasce no razão (fin_documents/fin_installments), ligado ao efeito do PDV.
      const financeRecords = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT e.sale_id::text AS sale_id, i.status, d.origin
        FROM pos_finance_ledger_entries AS e
        JOIN fin_installments AS i ON i.id = e.fin_installment_id AND i.tenant_id = e.tenant_id AND i.company_id = e.company_id
        JOIN fin_documents AS d ON d.id = i.document_id AND d.tenant_id = i.tenant_id AND d.company_id = i.company_id
        WHERE e.tenant_id = ${scopeA.tenantId} AND e.company_id = ${scopeA.companyId} AND e.movement_type = 'pos_sale'
          AND e.sale_id IN (${sale.json().data.id}::uuid, ${cancellableSale.json().data.id}::uuid)
        ORDER BY e.sale_id
      `));
      expect(financeRecords.rows).toEqual(expect.arrayContaining([
        { sale_id: sale.json().data.id, status: 'paga', origin: 'pdv' },
        { sale_id: cancellableSale.json().data.id, status: 'cancelada', origin: 'pdv' },
      ]));
      const outbox = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT integration, status, count(*)::int AS count
        FROM pos_sale_integration_outbox
        GROUP BY integration, status
        ORDER BY integration
      `));
      expect(outbox.rows.every((row) => row.status === 'processed')).toBe(true);
      const inventoryA = await context.app.inject({ method: 'GET', url: `/api/inventory/movements?productId=${recordA.id}`, headers: headersA });
      const inventoryB = await context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers: headersB });
      expect(inventoryA.statusCode, inventoryA.body).toBe(200);
      expect(inventoryA.json().data).toHaveLength(5);
      expect(inventoryB.json().data).toEqual([
        expect.objectContaining({ productId: recordB.id, type: 'entrada', quantity: 7 }),
      ]);
    } finally {
      await context.close();
      await cleanupIdentityFixtures(fixtures);
      await fixtures.end();
    }
  }, 180_000);
});

function expectNoPinDisclosure(value: unknown, rawPin: string): void {
  const visit = (current: unknown): void => {
    if (typeof current === 'string') {
      expect(current).not.toBe(rawPin);
      return;
    }
    if (Array.isArray(current)) {
      current.forEach(visit);
      return;
    }
    if (!current || typeof current !== 'object') return;
    for (const [key, nested] of Object.entries(current)) {
      expect(key).not.toMatch(/^pin(?:Hash)?$/iu);
      visit(nested);
    }
  };
  visit(value);
}

async function seedIdentity(
  database: Pool,
  scope: typeof scopeA,
  companyName: string,
): Promise<void> {
  await database.query('INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, $3, \'active\')', [scope.tenantId, `tenant-${scope.tenantId}`, companyName]);
  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [scope.userId, `${scope.userId}@example.com`, companyName]);
  await database.query('INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, \'active\')', [scope.companyId, scope.tenantId, `company-${scope.companyId}`, companyName]);
  await database.query('INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, \'manager\', \'active\')', [crypto.randomUUID(), scope.tenantId, scope.userId]);
  await database.query('INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, \'manager\', \'active\')', [crypto.randomUUID(), scope.tenantId, scope.companyId, scope.userId]);
}

async function seedEmployee(
  database: Pool,
  scope: typeof employeeA,
  name: string,
): Promise<void> {
  await database.query('INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, \'active\')', [scope.userId, `${scope.userId}@example.com`, name]);
  await database.query('INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, \'operator\', \'active\')', [crypto.randomUUID(), scope.tenantId, scope.userId]);
  await database.query('INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, \'operator\', \'active\')', [crypto.randomUUID(), scope.tenantId, scope.companyId, scope.userId]);
}

async function cleanupIdentityFixtures(database: Pool): Promise<void> {
  const tenantIds = [scopeA.tenantId, scopeB.tenantId];
  const userIds = [scopeA.userId, scopeB.userId, employeeA.userId, employeeB.userId];
  await database.query('DELETE FROM company_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = ANY($1::text[]) OR user_id = ANY($2::text[])', [tenantIds, userIds]);
  await database.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [tenantIds]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [userIds]);
  await database.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [tenantIds]);
}

async function token(scope: typeof scopeA | typeof employeeA, role = 'manager'): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId: scope.tenantId,
    role,
    allowedRoles: [role],
    allowedCompanyIds: [{ tenantId: scope.tenantId, companyId: scope.companyId }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject(scope.userId)
    .setIssuedAt(now)
    .setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode(jwtSecret));
}
