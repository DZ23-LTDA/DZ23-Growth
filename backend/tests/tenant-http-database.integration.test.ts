import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { seedPosQuote } from './helpers/pos-quotes-domain.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { createPostgresPosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';

import type { PoolClient } from 'pg';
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
    // F5-L1: as rotas novas do estoque (razão v2) e do PDV (turno e venda v2) no Postgres — padrão dos plugins: o app de teste troca
    // por memória só quando o backend vem preenchido (mesmo arranjo da f5-acesso-cruzado). Sem maquininha e sem espelho em Vendas
    // depois do commit (a comissão abaixo cria o espelho pela rota dela, como antes).
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    }, {
      moduleAccess,
      inventoryV2: { backend: undefined },
      posV2: { backend: undefined },
      posV2Sales: { backend: undefined, tefProvider: null, salesSync: async () => true },
    } as unknown as Parameters<typeof buildTestApp>[1]);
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
      // F5-L1: o razão v2 exige depósito (um principal por empresa) e o turno do PDV exige terminal (o da empresa A).
      const locationA = randomUUID();
      const locationB = randomUUID();
      const terminalA = randomUUID();
      await seedLocation(fixtures, scopeA, locationA);
      await seedLocation(fixtures, scopeB, locationB);
      await seedTerminal(fixtures, scopeA, terminalA);
      const stockOf = async (scope: typeof scopeA, productId: string) => Number((await context.database.withTenantScope(scope, async (db) => db.execute(sql`
        SELECT stock::text AS stock FROM inventory_item_stock WHERE product_id = ${productId}::uuid
      `))).rows[0]?.stock ?? Number.NaN);
      // F5-L1 (antigo → novo): o movimento manual pela rota antiga responde 410 RESOURCE_MOVED com o caminho novo e não grava nada
      // (nem saldo); a abertura de saldo passa pelo razão v2 (depósito, custo em centavos, chave de idempotência no corpo).
      const legacyOpen = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'inventory-open-a-0001' }, payload: { productId: recordA.id, type: 'entrada', quantity: 5 } });
      expect(legacyOpen.statusCode, legacyOpen.body).toBe(410);
      expect(legacyOpen.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/inventory/v2/movements' } });
      expect(await stockOf(scopeA, recordA.id)).toBeNaN();
      const entryV2 = (headers: Record<string, string>, productId: string, locationId: string, qtyMilli: number, valueCents: number, idempotencyKey: string, reason = 'Abertura de saldo') =>
        context.app.inject({ method: 'POST', url: '/api/inventory/v2/movements', headers, payload: { idempotencyKey, kind: 'entry', productId, locationId, qtyMilli, valueCents, reason } });
      const openA = await entryV2(headersA, recordA.id, locationA, 5_000, 500, 'inventory-open-a-0001');
      const openB = await entryV2(headersB, recordB.id, locationB, 7_000, 700, 'inventory-open-b-0001');
      expect(openA.statusCode, openA.body).toBe(201);
      expect(openB.statusCode, openB.body).toBe(201);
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
      // A empresa B não mexe no saldo da A: nem com o item da A (não existe para ela), nem no depósito da A (404 igual ao inexistente).
      const crossOpen = await entryV2(headersB, recordA.id, locationB, 1_000, 100, 'inventory-cross-open-b');
      expect(crossOpen.statusCode, crossOpen.body).toBe(404);
      const crossLocation = await entryV2(headersB, recordB.id, locationA, 1_000, 100, 'inventory-cross-loc-b-01');
      expect(crossLocation.statusCode, crossLocation.body).toBe(404);
      // A rota antiga também não serve de atalho para a B: 410 sem olhar o item.
      const crossLegacy = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersB, 'idempotency-key': 'inventory-cross-legacy-b' }, payload: { productId: recordA.id, type: 'entrada', quantity: 1 } });
      expect(crossLegacy.statusCode, crossLegacy.body).toBe(410);
      // Mesma chave em duas requisições simultâneas: uma grava (201), a outra devolve o mesmo movimento (200).
      const [manualMovement, repeatedManualMovement] = await Promise.all([
        entryV2(headersA, recordA.id, locationA, 2_000, 200, 'inventory-entry-a-0001', 'Reposição controlada'),
        entryV2(headersA, recordA.id, locationA, 2_000, 200, 'inventory-entry-a-0001', 'Reposição controlada'),
      ]);
      expect([manualMovement.statusCode, repeatedManualMovement.statusCode].sort(), `${manualMovement.body} | ${repeatedManualMovement.body}`).toEqual([200, 201]);
      expect(repeatedManualMovement.json().data.movements[0].id).toBe(manualMovement.json().data.movements[0].id);
      const crossInventory = await entryV2(headersB, recordA.id, locationA, 2_000, 200, 'inventory-entry-a-0001', 'Reposição controlada');
      expect(crossInventory.statusCode, crossInventory.body).toBe(404);
      expect(await stockOf(scopeA, recordA.id)).toBe(7);
      expect(await stockOf(scopeB, recordA.id)).toBeNaN();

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
      const quoteInput = { validUntil: '2099-12-31', items: suspendedPayload.items, discount: 0, total: 100, idempotencyKey: 'quote-a-00000001' };
      // F7-LOTE-IA: a rota antiga de criar responde 410; o orçamento do caixa que já existe continua sendo alterado por aqui.
      const legacyQuote = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/quotes', headers: headersA, payload: quoteInput });
      expect(legacyQuote.statusCode, legacyQuote.body).toBe(410);
      const quote = await seedPosQuote(context.app, scopeA, scopeA.userId, quoteInput);
      const crossQuote = await context.app.inject({ method: 'PATCH', url: `/api/pos/advanced/quotes/${quote.id}`, headers: headersB, payload: { status: 'cancelado' } });
      expect(crossQuote.statusCode, crossQuote.body).toBe(404);
      // F5-L1 (antigo → novo): abrir o caixa, vender e cancelar pelas rotas antigas responde 410 RESOURCE_MOVED com o caminho novo e
      // nada é gravado; o turno abre no terminal (v2) e a venda usa centavos e milésimos inteiros calculados no servidor (v2).
      const registerCount = async () => Number((await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT count(*)::int AS n FROM pos_cash_registers`))).rows[0]?.n ?? Number.NaN);
      const legacyOpened = await context.app.inject({ method: 'POST', url: '/api/pos/registers/open', headers: headersA, payload: { operator: 'Supervisora A', initialAmount: 0 } });
      expect(legacyOpened.statusCode, legacyOpened.body).toBe(410);
      expect(legacyOpened.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/pos/v2/shifts' } });
      expect(await registerCount()).toBe(0);
      const openShift = (headers: Record<string, string>) => context.app.inject({ method: 'POST', url: '/api/pos/v2/shifts', headers,
        payload: { idempotencyKey: 'shift-open-a-0000001', terminalId: terminalA, initialAmountCents: 0, operator: 'Supervisora A' } });
      // A empresa B não abre turno no terminal da A (404 igual ao inexistente).
      const crossShift = await openShift(headersB);
      expect(crossShift.statusCode, crossShift.body).toBe(404);
      const opened = await openShift(headersA);
      expect(opened.statusCode, opened.body).toBe(201);
      const shiftId = String(opened.json().data.shift.id);
      expect(await registerCount()).toBe(1);
      const deviceId = randomUUID();
      const line = (qtyMilli = 1_000) => ({ productId: recordA.id, qtyMilli, unitPriceCents: 10_000, discountCents: 0 });
      const sell = (headers: Record<string, string>, items: ReturnType<typeof line>[], payments: Array<{ method: string; amountCents: number }>, clientSaleId = randomUUID()) =>
        context.app.inject({ method: 'POST', url: '/api/pos/v2/sales', headers,
          payload: { terminalId: terminalA, shiftId, deviceId, clientSaleId, items, payments, discountCents: 0, changeCents: 0, vendor: 'Vendedora A' } });
      const legacySale = await context.app.inject({ method: 'POST', url: '/api/pos/sales/finalize', headers: { ...headersA, 'idempotency-key': 'sale-a-000000001' }, payload: { items: suspendedPayload.items, payments: [{ method: 'pix', amount: 100 }], discount: 0, subtotal: 100, total: 100, vendor: 'Vendedora A' } });
      expect(legacySale.statusCode, legacySale.body).toBe(410);
      expect(legacySale.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/pos/v2/sales' } });
      expect(await stockOf(scopeA, recordA.id)).toBe(7);
      // A empresa B não vende no turno nem no terminal da A.
      const crossSale = await sell(headersB, [line()], [{ method: 'pix', amountCents: 10_000 }]);
      expect(crossSale.statusCode, crossSale.body).toBe(404);
      const saleReply = await sell(headersA, [line()], [{ method: 'pix', amountCents: 10_000 }]);
      expect(saleReply.statusCode, saleReply.body).toBe(201);
      const saleId = String(saleReply.json().data.sale.id);
      const converted = await context.app.inject({ method: 'PATCH', url: `/api/pos/advanced/quotes/${quote.id}`, headers: headersA, payload: { status: 'convertido', convertedSaleId: saleId } });
      expect(converted.statusCode, converted.body).toBe(200);
      expect(converted.json().data).toMatchObject({ status: 'convertido', convertedSaleId: saleId });
      expect(await stockOf(scopeA, recordA.id)).toBe(6);
      const insufficientSale = await sell(headersA, [line(10_000)], [{ method: 'pix', amountCents: 100_000 }]);
      expect(insufficientSale.statusCode, insufficientSale.body).toBe(409);
      expect(insufficientSale.json().error.code).toBe('INVENTORY_INSUFFICIENT_STOCK');
      expect(await stockOf(scopeA, recordA.id)).toBe(6);
      const cancellableReply = await sell(headersA, [line()], [{ method: 'fiado', amountCents: 10_000 }]);
      expect(cancellableReply.statusCode, cancellableReply.body).toBe(201);
      const cancellableId = String(cancellableReply.json().data.sale.id);
      // Cancelar pela rota antiga: 410 com o caminho novo da MESMA venda; nada muda.
      const legacyCancel = await context.app.inject({ method: 'POST', url: `/api/pos/sales/${cancellableId}/cancel`, headers: headersA, payload: { reason: 'Teste de estorno', operator: 'Supervisora A' } });
      expect(legacyCancel.statusCode, legacyCancel.body).toBe(410);
      expect(legacyCancel.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: `/api/pos/v2/sales/${cancellableId}/cancel` } });
      expect(await stockOf(scopeA, recordA.id)).toBe(5);
      // A empresa B não vê a prévia do cancelamento da venda da A.
      const crossPreview = await context.app.inject({ method: 'GET', url: `/api/pos/v2/sales/${cancellableId}/cancel-preview`, headers: headersB });
      expect(crossPreview.statusCode, crossPreview.body).toBe(404);
      const cancelPreview = await context.app.inject({ method: 'GET', url: `/api/pos/v2/sales/${cancellableId}/cancel-preview`, headers: headersA });
      expect(cancelPreview.statusCode, cancelPreview.body).toBe(200);
      const cancelPayload = { idempotencyKey: 'sale-a-cancel-000001', previewHash: cancelPreview.json().data.preview.previewHash, reason: 'Teste de estorno' };
      const [cancelledSale, repeatedCancellation] = await Promise.all([
        context.app.inject({ method: 'POST', url: `/api/pos/v2/sales/${cancellableId}/cancel`, headers: headersA, payload: cancelPayload }),
        context.app.inject({ method: 'POST', url: `/api/pos/v2/sales/${cancellableId}/cancel`, headers: headersA, payload: cancelPayload }),
      ]);
      expect(cancelledSale.statusCode, cancelledSale.body).toBe(200);
      expect(repeatedCancellation.statusCode, repeatedCancellation.body).toBe(200);
      expect(cancelledSale.json().data.sale.status).toBe('cancelada');
      expect(repeatedCancellation.json().data.sale.status).toBe('cancelada');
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
      const commission = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId, idempotencyKey: 'sale-commission-0001' } });
      expect(commission.statusCode, commission.body).toBe(200);
      expect(commission.json().data).toMatchObject({ saleId, salespersonId: sellerA, salesDocumentId: expect.any(String) });
      const entries = await fixtures.query<{ amount: string }>('SELECT amount::text AS amount FROM public.commission_entries WHERE tenant_id = $1 AND sale_id = $2', [scopeA.tenantId, commission.json().data.salesDocumentId]);
      expect(entries.rows).toEqual([{ amount: '5.00' }]);
      const commissionAgain = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId, idempotencyKey: 'sale-commission-0002' } });
      expect(commissionAgain.json().data.salesDocumentId).toBe(commission.json().data.salesDocumentId);
      expect((await fixtures.query('SELECT 1 FROM public.commission_entries WHERE tenant_id = $1', [scopeA.tenantId])).rowCount).toBe(1);
      const manipulatedCommission = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/commissions', headers: headersA, payload: { saleId, amount: 9999, percent: 99, idempotencyKey: 'sale-commission-attack' } });
      expect(manipulatedCommission.statusCode).toBe(400);
      const returned = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId, operator: 'Supervisora A', refundMethod: 'pix', reason: 'defeito', idempotencyKey: 'sale-return-000001' } });
      expect(returned.json().data).toMatchObject({ saleId, refundAmount: 100, items: suspendedPayload.items });
      const secondReturn = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId, operator: 'Supervisora A', refundMethod: 'pix', reason: 'outro', idempotencyKey: 'sale-return-000002' } });
      expect(secondReturn.statusCode).toBe(409);
      const manipulatedReturn = await context.app.inject({ method: 'POST', url: '/api/pos/advanced/returns', headers: headersA, payload: { saleId, operator: 'Supervisora A', refundMethod: 'pix', refundAmount: 9999, items: [], reason: 'outro', idempotencyKey: 'sale-return-attack' } });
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
        WHERE origin_kind = 'pdv_venda' AND origin_id = ${saleId}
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
        WHERE origin_kind IN ('pdv_venda', 'pdv_cancelamento') AND origin_id = ${cancellableId}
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
        WHERE sale_id IN (${saleId}::uuid, ${cancellableId}::uuid)
        ORDER BY sale_id, movement_type
      `));
      expect(financeLedger.rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ sale_id: saleId, movement_type: 'pos_sale', payment_method: 'pix', amount: '100.00', status: 'paid' }),
        expect.objectContaining({ sale_id: cancellableId, movement_type: 'pos_sale', payment_method: 'fiado', amount: '100.00', status: 'reversed' }),
        expect.objectContaining({ sale_id: cancellableId, movement_type: 'pos_reversal', payment_method: 'fiado', amount: '-100.00', status: 'reversed' }),
      ]));
      // F3-C2: o título do PDV nasce no razão (fin_documents/fin_installments), ligado ao efeito do PDV.
      const financeRecords = await context.database.withTenantScope(scopeA, async (db) => db.execute(sql`
        SELECT e.sale_id::text AS sale_id, i.status, d.origin
        FROM pos_finance_ledger_entries AS e
        JOIN fin_installments AS i ON i.id = e.fin_installment_id AND i.tenant_id = e.tenant_id AND i.company_id = e.company_id
        JOIN fin_documents AS d ON d.id = i.document_id AND d.tenant_id = i.tenant_id AND d.company_id = i.company_id
        WHERE e.tenant_id = ${scopeA.tenantId} AND e.company_id = ${scopeA.companyId} AND e.movement_type = 'pos_sale'
          AND e.sale_id IN (${saleId}::uuid, ${cancellableId}::uuid)
        ORDER BY e.sale_id
      `));
      expect(financeRecords.rows).toEqual(expect.arrayContaining([
        { sale_id: saleId, status: 'paga', origin: 'pdv' },
        { sale_id: cancellableId, status: 'cancelada', origin: 'pdv' },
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

/** F5-L1: grava no escopo da empresa (depósitos e terminais têm RLS por empresa também para o migrador). */
async function inCompany(database: Pool, scope: typeof scopeA, work: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
    await work(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** F5-L1: depósito principal da empresa (o razão v2 exige depósito; a venda do PDV sai do depósito padrão de venda). */
async function seedLocation(database: Pool, scope: typeof scopeA, id: string): Promise<void> {
  await inCompany(database, scope, async (client) => {
    await client.query(`INSERT INTO public.inventory_locations (id, tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, $3, 'PRINCIPAL', 'Depósito principal SINTETICO', true, 'teste:fixture')`, [id, scope.tenantId, scope.companyId]);
  });
}

/** F5-L1: terminal do PDV da empresa (sem unidade); o turno v2 abre nele. */
async function seedTerminal(database: Pool, scope: typeof scopeA, id: string): Promise<void> {
  await inCompany(database, scope, async (client) => {
    await client.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, 'Caixa SINTETICO', $4, 'teste:fixture', 'teste:fixture')`, [id, scope.tenantId, scope.companyId, `TENANT-${id.slice(0, 8).toUpperCase()}`]);
  });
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
