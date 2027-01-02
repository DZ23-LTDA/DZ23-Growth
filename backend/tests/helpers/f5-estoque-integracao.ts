import { randomUUID } from 'node:crypto';

import type { Client } from 'pg';

import { deleteSalesDocumentsOfTenant } from './sales-documents-cleanup.js';

/*
 * F5-B2: preparo e limpeza comuns das integrações do razão de estoque (Postgres real, dz23_app com RLS forçado).
 *
 * - Inquilino e empresas de verdade (tenants/companies com id uuid), unidades de negócio e itens do catálogo SINTETICO.
 * - Limpeza: o razão e os bloqueios são só-inserção (gatilho até para o dono, F5-B1) e têm RLS por empresa para todo
 *   papel. A limpeza roda numa transação do migrador com os gatilhos de só-inserção desligados SÓ nela e o escopo da
 *   empresa ligado (mecanismo da F3/F5-B1), e termina em COMMIT; se falhar, volta tudo (ROLLBACK) e o erro sobe.
 */

export type EstoqueScope = { tenantId: string; companyId: string };

export async function createTenantWithCompanies(admin: Client, label: string, companies: number): Promise<{ tenantId: string; scopes: EstoqueScope[] }> {
  const tenantId = randomUUID();
  await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, $3, 'active')", [tenantId, `tenant-${label}-${tenantId}`, `Inquilino ${label} SINTETICO`]);
  const scopes: EstoqueScope[] = [];
  for (let index = 0; index < companies; index += 1) {
    const companyId = randomUUID();
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')",
      [companyId, tenantId, `empresa-${label}-${companyId}`, `Empresa ${label} ${index + 1} SINTETICO`]);
    scopes.push({ tenantId, companyId });
  }
  return { tenantId, scopes };
}

export async function createBusinessUnit(admin: Client, scope: EstoqueScope, code: string): Promise<string> {
  const id = randomUUID();
  await adminCompanyScope(admin, scope);
  await admin.query(
    `INSERT INTO public.business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 'teste:fixture', now(), now())`,
    [id, scope.tenantId, scope.companyId, code, `Unidade ${code} SINTETICO`],
  );
  return id;
}

export async function createCatalogProduct(
  admin: Client,
  scope: EstoqueScope,
  options: { name: string; salePrice?: string; costPrice?: string | null; type?: 'produto' | 'servico' | 'kit'; tracksLots?: boolean; tracksExpiry?: boolean },
): Promise<string> {
  const id = randomUUID();
  await adminCompanyScope(admin, scope);
  await admin.query(
    `INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, cost_price, owner_id, tracks_lots, tracks_expiry, kit_pricing)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'dono', $9, $10, $11)`,
    [id, scope.tenantId, scope.companyId, options.type ?? 'produto', `${options.name} SINTETICO`, `SKU-${id}`, options.salePrice ?? '10.00',
      options.costPrice ?? null, options.tracksLots ?? false, options.tracksExpiry ?? false, options.type === 'kit' ? 'fixo' : null],
  );
  return id;
}

export async function createKitComponent(admin: Client, scope: EstoqueScope, kitId: string, componentId: string, quantity: string, position = 0): Promise<void> {
  await adminCompanyScope(admin, scope);
  await admin.query(
    `INSERT INTO public.catalog_kit_components (tenant_id, company_id, kit_item_id, component_item_id, quantity, position)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [scope.tenantId, scope.companyId, kitId, componentId, quantity, position],
  );
}

/** O migrador no escopo da empresa (razão, saldo da unidade e unidades têm RLS por empresa para todo papel). */
export async function adminCompanyScope(admin: Client, scope: EstoqueScope, local = false): Promise<void> {
  await admin.query("SELECT set_config('dz23.tenant_id', $1, $3), set_config('dz23.company_id', $2, $3)", [scope.tenantId, scope.companyId, local]);
}

const INVENTORY_TABLES = ['inventory_blocks', 'inventory_reservations', 'inventory_location_balances', 'inventory_stock_movements', 'inventory_lots',
  'inventory_stock_balances', 'inventory_settings'];
// Junção F5 onda 2: o evento do turno aponta o movimento de caixa (pos_shift_events_cash_movement_fkey; o estorno da venda
// da D2 grava os dois) e a cobrança no cartão da D4 aponta venda, turno e terminal: saem ANTES deles.
const POS_TABLES = ['pos_sale_sales_sync', 'pos_sale_integration_outbox', 'pos_finance_ledger_entries', 'pos_card_transactions', 'pos_shift_closing_lines',
  'pos_shift_events', 'pos_cash_movements', 'pos_sale_payments', 'pos_sale_items', 'pos_finalize_idempotency', 'pos_sales', 'pos_cash_registers', 'pos_terminals',
  'pos_settings'];

/** Apaga tudo do inquilino (estoque, PDV, financeiro, catálogo, unidades, empresas). Erro sobe; a transação volta. */
export async function cleanupEstoqueTenant(admin: Client, tenantId: string, companies: string[]): Promise<void> {
  await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]]] });
  await admin.query('BEGIN');
  try {
    await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
    await admin.query('ALTER TABLE public.inventory_blocks DISABLE TRIGGER trg_inventory_blocks_append_only');
    const ledgerTables = ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents'];
    for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    const shiftTables = ['pos_shift_events', 'pos_shift_closing_lines', 'pos_card_transactions'];
    for (const table of shiftTables) {
      if ((await admin.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0]?.t) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    }
    for (const companyId of companies) {
      await adminCompanyScope(admin, { tenantId, companyId }, true);
      // O PDV filtra também pelas unidades da sessão: a limpeza enxerga todas as unidades da empresa.
      const units = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.business_units WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [units.rows.map((row) => row.id).join(',')]);
      // O razão aponta a venda do PDV (sale_id): sai antes do PDV; o terminal aponta o depósito: o PDV sai antes dos depósitos.
      for (const table of INVENTORY_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
      for (const table of POS_TABLES) {
        if ((await admin.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0]?.t) {
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
        }
      }
      await admin.query('DELETE FROM public.inventory_locations WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
      await admin.query('DELETE FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyId]);
      for (const table of ledgerTables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
    }
    // Os gatilhos adiados dos DELETEs rodam agora (o ALTER TABLE recusa tabela com evento de gatilho pendente).
    await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
    for (const table of ledgerTables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    for (const table of shiftTables) {
      if ((await admin.query('SELECT to_regclass($1) AS t', [`public.${table}`])).rows[0]?.t) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    }
    await admin.query('ALTER TABLE public.inventory_blocks ENABLE TRIGGER trg_inventory_blocks_append_only');
    await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  await admin.query('DELETE FROM public.document_sequences WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  await admin.query('DELETE FROM public.workspace_records WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  for (const companyId of companies) {
    await adminCompanyScope(admin, { tenantId, companyId });
    for (const table of ['catalog_kit_components', 'catalog_item_variants', 'catalog_items', 'business_units', 'legacy_migration_reports']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [tenantId, companyId]);
    }
  }
  await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
  for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'company_establishments', 'companies']) {
    await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
  }
  await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
  await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");
}
