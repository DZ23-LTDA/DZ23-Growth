import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { InMemoryFiscalProductImportRepository } from '../api/src/fiscal-focus/in-memory-fiscal-product-import.repository.js';
import { FISCAL_IMPORT_STOCK_ENTRY, FiscalProductImportService } from '../api/src/fiscal-focus/fiscal-product-import.service.js';
import { F5_WRITE_RETIRED_DESTINATIONS, ResourceWriteMovedError, assertWorkspaceResourceWritable } from '../api/src/workspace-records/moved-resources.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, presetAllows, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { AccessAction, AccessResource } from '../shared/src/access-control.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * F5-L1 (REQ-F5-114, 054, 105, 123): corte do caminho antigo.
 *   - Escrita antiga do PDV e do estoque → 410 RESOURCE_MOVED com o caminho novo em `details.next`, DEPOIS do perfil (quem não
 *     pode recebe 403 antes) e sem chegar ao serviço; a leitura antiga continua.
 *   - Recursos JSON `purchases`, `calendar` e `inventory` (F7-LOTE-IA): criar, editar e excluir → 410 com `next`; a leitura antiga ainda lista.
 *   - A importação de produtos da NF-e (F2-I2) não grava estoque e a resposta aponta a entrada por XML.
 *   - Varredura estática: nenhuma instrução do backend grava as colunas antigas em reais do PDV (ADR-0008 §2.5 (5)).
 *   - A migração 20261213001200 (estático): itens 1–7 do plano e o down/ num único bloco DO.
 */
const ID = '44444444-4444-4444-8444-444444444444';
const SRC = fileURLToPath(new URL('../api/src/', import.meta.url));
const SCRIPTS = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261213001200_f5_corte_legado.sql';

type MovedRoute = { method: HttpMethod; url: string; check: [AccessResource, AccessAction]; next: string; payload?: unknown };

const POS_AND_STOCK_WRITES: MovedRoute[] = [
  { method: 'POST', url: '/api/pos/registers/open', check: ['pos', 'create'], next: '/api/pos/v2/shifts', payload: { operator: 'Caixa', initialAmount: 10 } },
  { method: 'POST', url: `/api/pos/registers/${ID}/close`, check: ['pos', 'edit'], next: `/api/pos/v2/shifts/${ID}/close`, payload: { informedAmount: 10 } },
  { method: 'POST', url: `/api/pos/registers/${ID}/reopen`, check: ['pos', 'approve'], next: `/api/pos/v2/shifts/${ID}/reopen` },
  { method: 'POST', url: '/api/pos/sales/finalize', check: ['pos', 'create'], next: '/api/pos/v2/sales', payload: { items: [], payments: [], discount: 0, subtotal: 0, total: 0 } },
  { method: 'POST', url: `/api/pos/sales/${ID}/cancel`, check: ['pos', 'delete'], next: `/api/pos/v2/sales/${ID}/cancel`, payload: { reason: 'Cliente desistiu', operator: 'Caixa' } },
  { method: 'POST', url: '/api/pos/cash-movements', check: ['pos', 'create'], next: '/api/pos/v2/shifts/:id/cash-movements', payload: { type: 'sangria', amount: 5, operator: 'Caixa' } },
  { method: 'POST', url: '/api/inventory/movements', check: ['inventory', 'create'], next: '/api/inventory/v2/movements', payload: { productId: ID, type: 'entry', quantity: 1 } },
  // F7-LOTE-IA: o orçamento do caixa se cria e se recusa em Vendas.
  { method: 'POST', url: '/api/pos/advanced/quotes', check: ['sales', 'create'], next: '/api/sales/documents', payload: { validUntil: '2099-12-31', items: [{ productId: ID, name: 'Produto SINTETICO', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: 'orcamento-antigo-0001' } },
  { method: 'DELETE', url: `/api/pos/advanced/quotes/${ID}`, check: ['sales', 'delete'], next: `/api/sales/documents/${ID}/status` },
];

const JSON_WRITES: MovedRoute[] = (['purchases', 'calendar', 'inventory'] as const).flatMap((resource) => [
  { method: 'POST' as const, url: `/api/${resource}`, check: [resource, 'create'] as [AccessResource, AccessAction], next: F5_WRITE_RETIRED_DESTINATIONS[resource], payload: { title: 'x', status: 'Rascunho' } },
  { method: 'PATCH' as const, url: `/api/${resource}/${ID}`, check: [resource, 'edit'] as [AccessResource, AccessAction], next: F5_WRITE_RETIRED_DESTINATIONS[resource], payload: { title: 'y' } },
  { method: 'DELETE' as const, url: `/api/${resource}/${ID}`, check: [resource, 'delete'] as [AccessResource, AccessAction], next: F5_WRITE_RETIRED_DESTINATIONS[resource] },
]);

function body(raw: string): { success?: boolean; data?: unknown; error?: { code?: string; message?: string; details?: Record<string, unknown> } } {
  return JSON.parse(raw);
}

describe('F5-L1: rotas antigas de escrita → 410 RESOURCE_MOVED com o caminho novo (depois do perfil)', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const reached: string[] = [];

  beforeAll(async () => {
    context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['pos', 'inventory', 'purchases', 'calendar'])),
      ...accessTestMemberData(),
    });
    const pos = context.app.pos as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['openRegister', 'closeRegister', 'reopenRegister', 'finalizeSale', 'cancelSale', 'createCashMovement']) {
      vi.spyOn(pos, method).mockImplementation(async () => { reached.push(`pos.${method}`); throw new Error('a escrita antiga não pode chegar ao serviço'); });
    }
    vi.spyOn(context.app.inventoryStock, 'recordManualMovement').mockImplementation(async () => { reached.push('inventoryStock.recordManualMovement'); throw new Error('não'); });
    const quotes = context.app.posQuotes as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['create', 'cancel']) vi.spyOn(quotes, method).mockImplementation(async () => { reached.push(`posQuotes.${method}`); throw new Error('não'); });
    const records = context.app.workspaceRecords as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['create', 'update', 'delete']) {
      const original = records[method]!.bind(records);
      vi.spyOn(records, method).mockImplementation(async (...args: unknown[]) => {
        const resource = (args[0] as { resource?: string }).resource;
        if (resource === 'purchases' || resource === 'calendar' || resource === 'inventory') reached.push(`workspaceRecords.${method}:${resource}`);
        return original(...args);
      });
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await context.close();
  });

  it.each([...POS_AND_STOCK_WRITES, ...JSON_WRITES].map((route) => [`${route.method} ${route.url}`, route] as const))('%s', async (_label, route) => {
    // H-05 (O9): cada caso começa do zero — uma rota que chegue ao serviço falha só ela, sem arrastar as seguintes.
    reached.length = 0;
    for (const actor of ACCESS_TEST_MEMBER_IDS) {
      const response = await sendAs(context.app, actor, { method: route.method, url: route.url, ...(route.payload === undefined ? {} : { payload: route.payload }) });
      const label = `${actor} ${route.method} ${route.url} → ${response.statusCode} ${response.body.slice(0, 200)}`;
      if (!presetAllows(actor, route.check[0], route.check[1])) {
        // Quem não pode: 403 antes de revelar qualquer coisa (nunca 410/404 de domínio).
        expect(response.statusCode, label).toBe(403);
        continue;
      }
      if (response.statusCode === 403) continue; // RBAC do papel (somente leitura) também barra antes: não revela nada.
      expect(response.statusCode, label).toBe(410);
      const parsed = body(response.body);
      expect(parsed.success, label).toBe(false);
      expect(parsed.data ?? null, label).toBeNull();
      expect(parsed.error, label).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: route.next } });
      expect(parsed.error?.message, label).toContain(route.next);
    }
    // O dono sempre chega ao 410 (prova de que a rota responde 410 e não só 403).
    const owner = await sendAs(context.app, 'dono-1', { method: route.method, url: route.url, ...(route.payload === undefined ? {} : { payload: route.payload }) });
    expect(owner.statusCode, owner.body).toBe(410);
    expect(reached).toEqual([]);
  });

  it('id fora do formato na rota antiga: o 410 volta com o caminho novo genérico (sem ecoar o texto)', async () => {
    const response = await sendAs(context.app, 'dono-1', { method: 'POST', url: '/api/pos/registers/nao-e-uuid/close', payload: { informedAmount: 1 } });
    expect(response.statusCode).toBe(410);
    expect(body(response.body).error?.details).toEqual({ next: '/api/pos/v2/shifts/:id/close' });
  });

  it('a leitura antiga continua: GET /api/calendar, /api/purchases e /api/inventory chegam ao repositório e listam os registros do sistema anterior', async () => {
    const records = context.app.workspaceRecords as unknown as Record<string, (...args: unknown[]) => unknown>;
    const old = { calendar: { id: '55555555-5555-4555-8555-555555555555', title: 'Compromisso antigo SINTETICO', status: 'agendado' },
      purchases: { id: '66666666-6666-4666-8666-666666666666', number: 'PC-001', status: 'Recebido', supplier: 'Fornecedor SINTETICO' },
      inventory: { id: '77777777-7777-4777-8777-777777777777', name: 'Saldo antigo SINTETICO', quantity: 3 } };
    const list = vi.spyOn(records, 'list').mockImplementation(async (...args: unknown[]) => {
      const resource = (args[0] as { resource: keyof typeof old }).resource;
      return { items: [old[resource]], total: 1, page: 1, pageSize: 50 };
    });
    const get = vi.spyOn(records, 'get').mockImplementation(async (...args: unknown[]) => old[(args[0] as { resource: keyof typeof old }).resource]);
    try {
      for (const resource of ['calendar', 'purchases', 'inventory'] as const) {
        const response = await sendAs(context.app, 'dono-1', { method: 'GET', url: `/api/${resource}` });
        expect(response.statusCode, response.body).toBe(200);
        expect(JSON.stringify(body(response.body).data)).toContain(old[resource].id);
        const detail = await sendAs(context.app, 'dono-1', { method: 'GET', url: `/api/${resource}/${old[resource].id}` });
        expect(detail.statusCode, detail.body).toBe(200);
      }
    } finally {
      list.mockRestore();
      get.mockRestore();
    }
  });

  it('a leitura antiga do PDV e do estoque não responde 410', async () => {
    for (const url of ['/api/pos/sales', '/api/pos/cash-movements', '/api/pos/register/current', '/api/inventory/movements']) {
      const response = await sendAs(context.app, 'dono-1', { method: 'GET', url });
      expect(errorCode(response.body), `${url} ${response.body.slice(0, 200)}`).not.toBe('RESOURCE_MOVED');
    }
  });
});

describe('F5-L1: assertWorkspaceResourceWritable', () => {
  it('compras, agenda e estoque → ResourceWriteMovedError com next; os outros recursos passam', () => {
    for (const [resource, next] of Object.entries(F5_WRITE_RETIRED_DESTINATIONS)) {
      expect(() => assertWorkspaceResourceWritable(resource)).toThrow(ResourceWriteMovedError);
      try {
        assertWorkspaceResourceWritable(resource);
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 410, code: 'RESOURCE_MOVED', details: { resource, next, movedTo: next } });
      }
    }
    for (const resource of ['tasks', 'projects', 'pos-suspended-sales']) expect(() => assertWorkspaceResourceWritable(resource)).not.toThrow();
  });
});

describe('F5-L1 (R-F5-01, ADR-0007 P-06): importação de produtos da NF-e (F2-I2)', () => {
  it('importação de produtos da NF-e (F2-I2) não grava estoque: só cadastra e a resposta aponta a entrada por XML', async () => {
    const importer = new InMemoryFiscalProductImportRepository();
    const client = { getReceivedInvoice: vi.fn(async () => ({ providerStatus: 'authorized', providerHttpStatus: 200, payload: { items: [
      { codigo_produto: 'SKU-SINTETICO-1', descricao: 'Produto SINTETICO', quantidade_comercial: '3.000', valor_unitario_comercial: '10.00', valor_bruto: '30.00' },
    ] } })) };
    const service = new FiscalProductImportService(importer, client);
    const context = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, actorId: 'dono-1', requestId: 'req-l1' };
    const result = await service.importByAccessKey(context, { apiKey: 'token' }, { accessKey: '1'.repeat(44), cnpj: '12345678000190' });
    expect(result).toMatchObject({ created: 1, replayed: false, stockEntry: FISCAL_IMPORT_STOCK_ENTRY });
    expect(result.stockEntry).toEqual({ entered: false, next: '/dashboard/compras?aba=notas', message: expect.stringContaining('Compras → Notas para dar entrada') });
    expect(result).not.toHaveProperty('costUnknownItems');
    // A porta de estoque não existe mais no importador (nada a anotar nem gravar).
    expect('stockEntries' in importer).toBe(false);
    const again = await service.importByAccessKey(context, { apiKey: 'token' }, { accessKey: '1'.repeat(44), cnpj: '12345678000190' });
    expect(again).toMatchObject({ replayed: true, stockEntry: { entered: false } });
  });
});

/* ------------------------------------------------------------------------------------------------
 * Varredura estática (ADR-0008 §2.5 (5)): ninguém grava a coluna antiga em reais do PDV
 * ---------------------------------------------------------------------------------------------- */

const POS_MONEY_TABLES = ['pos_cash_registers', 'pos_cash_movements', 'pos_sales', 'pos_sale_items', 'pos_sale_payments', 'pos_finance_ledger_entries'];
const REAIS_COLUMNS = new Set(['initial_amount', 'expected_amount', 'informed_amount', 'difference', 'amount', 'discount', 'subtotal', 'total', 'unit_price']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'migration' ? [] : sourceFiles(path);
    return /\.ts$/u.test(entry) ? [path] : [];
  });
}

/** Instruções do backend que gravam uma coluna antiga em reais nas tabelas do PDV (SQL cru e Drizzle). */
export function legacyMoneyWrites(): string[] {
  const found: string[] = [];
  const tables = POS_MONEY_TABLES.join('|');
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    const name = relative(SRC, file).replace(/\\/gu, '/');
    for (const match of text.matchAll(new RegExp(`INSERT\\s+INTO\\s+(?:public\\.)?(${tables})\\s*\\(([^)]*)\\)`, 'giu'))) {
      const columns = match[2]!.split(',').map((column) => column.trim().toLowerCase());
      const hits = columns.filter((column) => REAIS_COLUMNS.has(column));
      if (hits.length > 0) found.push(`${name}: INSERT ${match[1]} (${hits.join(', ')})`);
    }
    for (const match of text.matchAll(new RegExp(`UPDATE\\s+(?:public\\.)?(${tables})\\s+SET\\s+([\\s\\S]*?)(?:\\bWHERE\\b|\\bRETURNING\\b|\`)`, 'giu'))) {
      const hits = [...REAIS_COLUMNS].filter((column) => new RegExp(`(^|[\\s,])${column}\\s*=`, 'iu').test(match[2]!));
      if (hits.length > 0) found.push(`${name}: UPDATE ${match[1]} SET ${hits.join(', ')}`);
    }
    for (const match of text.matchAll(/\.(insert|update)\((posCashRegisters|posCashMovements|posSales|posSaleItems|posSalePayments|posFinanceLedgerEntries)\)/gu)) {
      found.push(`${name}: Drizzle ${match[1]}(${match[2]})`);
    }
  }
  return found;
}

describe('F5-L1: varredura — nenhuma escrita nas colunas antigas em reais do PDV', () => {
  it('o backend (fora das migrações) não grava initial_amount, amount, total, unit_price… nas 6 tabelas do PDV', () => {
    expect(legacyMoneyWrites()).toEqual([]);
  });

  it('a varredura morde (o que o razão financeiro do PDV gravava até a L1 é pego)', () => {
    const sample = 'INSERT INTO pos_finance_ledger_entries (id, tenant_id, payment_method, amount, status) VALUES (1)';
    const match = /INSERT\s+INTO\s+(?:public\.)?(pos_finance_ledger_entries)\s*\(([^)]*)\)/iu.exec(sample)!;
    expect(match[2]!.split(',').map((column) => column.trim()).filter((column) => REAIS_COLUMNS.has(column))).toEqual(['amount']);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Migração 20261213001200 (estático)
 * ---------------------------------------------------------------------------------------------- */

describe('F5-L1: migração 20261213001200_f5_corte_legado.sql', () => {
  const up = readFileSync(new URL(NAME, SCRIPTS), 'utf8');
  const down = readFileSync(new URL(`down/${NAME}`, SCRIPTS), 'utf8');

  it('padrão F5: lock_timeout, search_path vazio, papel do migrador e conferência final', () => {
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_MIGRATION_ROLE:%'");
    expect(up).toMatch(/DO \$f5l1_check\$[\s\S]+relforcerowsecurity[\s\S]+'search_path=pg_catalog' = ANY \(p\.proconfig\)[\s\S]+aclexplode/u);
    for (const fn of ['f5_refuse_retired_workspace_write', 'f5_pos_money_columns_readonly', 'f5_pos_register_terminal_check', 'f5_inventory_movement_requires_location']) {
      expect(up, fn).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(up, fn).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
    expect(up).not.toMatch(/LANGUAGE plpgsql\s+SECURITY DEFINER|SECURITY DEFINER\s+SET search_path/u);
  });

  it('(1) pedidos abertos do JSON → purchase_orders com legacy_source = workspace, mesmo id, sem aprovar por migração', () => {
    expect(up).toMatch(/WHERE w\.resource = 'purchases' AND w\.deleted_at IS NULL/u);
    expect(up).toMatch(/IF v_status NOT IN \('Rascunho', 'Enviado'\) THEN/u);
    expect(up).toMatch(/v_target := CASE v_status WHEN 'Rascunho' THEN 'rascunho' ELSE 'aguardando_aprovacao' END;/u);
    expect(up).not.toMatch(/'aprovado'/u);
    expect(up).toContain("'workspace', v_created, v_record.updated_at, v_actor, v_actor);");
    for (const reason of ['sem_fornecedor', 'fornecedor_invalido', 'sem_item_do_catalogo', 'item_nao_e_produto', 'quantidade_invalida', 'custo_invalido', 'sem_deposito', 'dados_invalidos']) {
      expect(up, reason).toContain(`'${reason}'`);
    }
    expect(up).toContain('ON CONFLICT (tenant_id, company_id, kind) DO UPDATE SET next_value = seq.next_value + 1');
    expect(up).toContain('dz23_private.round_half_even_cents(v_qty * v_price::numeric)');
  });

  it('(2) e P-E6-e: a agenda antiga é convertida pela função da E2 ANTES do gatilho que recusa a escrita', () => {
    const backfill = up.indexOf('FROM dz23_private.f5_appointments_backfill_legacy() AS backfill');
    const trigger = up.indexOf('CREATE TRIGGER trg_workspace_records_f5_retired_resources');
    expect(backfill).toBeGreaterThan(0);
    expect(trigger).toBeGreaterThan(backfill);
    expect(up).toMatch(/BEFORE INSERT OR UPDATE OR DELETE ON public\.workspace_records/u);
    expect(up).toContain("v_retired CONSTANT text[] := ARRAY['purchases', 'calendar'];");
    expect(up).toContain("MESSAGE = 'WORKSPACE_RESOURCE_MOVED'");
    expect(up).toContain("HINT = CASE v_resource WHEN 'purchases' THEN 'Use /api/purchases/orders.' ELSE 'Use /api/appointments.' END;");
  });

  it('(3) PDV: os gatilhos de convivência saem e entram os que recusam a coluna em reais (as colunas ficam)', () => {
    for (const table of POS_MONEY_TABLES) {
      expect(up, table).toContain(`DROP TRIGGER trg_${table}_money_sync ON public.${table};`);
      expect(up, table).toMatch(new RegExp(`CREATE TRIGGER trg_${table}_money_readonly BEFORE INSERT OR UPDATE ON public\\.${table}`, 'u'));
    }
    expect(up).toContain("RAISE EXCEPTION 'POS_LEGACY_MONEY_COLUMN_READ_ONLY' USING ERRCODE = '42501'");
    expect(up).not.toMatch(/DROP COLUMN/iu);
    expect(up).not.toMatch(/DROP FUNCTION dz23_private\.f5_pos_money_columns_sync/u);
  });

  it('(4) PDV: terminal obrigatório e o gatilho de preenchimento sai (fica o que só confere)', () => {
    expect(up).toContain('ALTER TABLE public.pos_cash_registers ALTER COLUMN terminal_id SET NOT NULL;');
    expect(up).toContain('DROP TRIGGER trg_pos_cash_registers_terminal ON public.pos_cash_registers;');
    expect(up).toContain('CREATE TRIGGER trg_pos_cash_registers_terminal_check BEFORE INSERT OR UPDATE OF terminal_id, business_unit_id ON public.pos_cash_registers');
    const check = /CREATE FUNCTION dz23_private\.f5_pos_register_terminal_check\(\)[\s\S]+?\$terminal_check\$;/u.exec(up)?.[0] ?? '';
    expect(check).not.toMatch(/INSERT INTO public\.pos_terminals/u);
  });

  it('(5) estoque: movimento novo sem depósito recusado e o CHECK saldo zero ⇒ valor zero validado', () => {
    expect(up).toContain('CREATE TRIGGER trg_inventory_stock_movements_location_required BEFORE INSERT ON public.inventory_stock_movements');
    expect(up).toContain("MESSAGE = 'INVENTORY_LOCATION_REQUIRED'");
    expect(up).toContain('ADD CONSTRAINT inventory_item_stock_zero_value_check CHECK ((stock > (0)::numeric) OR (stock_value_cents = 0)) NOT VALID;');
    expect(up).toContain('ALTER TABLE public.inventory_item_stock VALIDATE CONSTRAINT inventory_item_stock_zero_value_check;');
  });

  it('(6) relatório por empresa (pedidos e agendamentos, migrados e não) com ON CONFLICT com alvo', () => {
    expect(up).toMatch(/INSERT INTO public\.legacy_migration_reports AS report[\s\S]+'20261213001200'/u);
    for (const key of ['pedidosMigrados', 'pedidosJaMigrados', 'pedidosNaoMigrados', 'pedidosFechadosSoLeitura', 'agendamentosMigrados', 'agendamentosJaMigrados', 'agendamentosNaoMigrados']) {
      expect(up, key).toContain(`'${key}'`);
    }
    expect(up).toContain('ON CONFLICT (tenant_id, company_id, migration) DO UPDATE');
    expect(up.match(/ON CONFLICT/gu)?.length).toBe(up.match(/ON CONFLICT \(/gu)?.length);
  });

  it('down/: um único bloco DO (guarda de papel e de transação junto das mudanças) e volta cada item', () => {
    expect(down.match(/\bDO \$/gu)?.length).toBe(1);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F5_CORTE_LEGADO_DOWN_NOT_IN_TRANSACTION'");
    for (const statement of [
      'DROP TRIGGER trg_workspace_records_f5_retired_resources ON public.workspace_records;',
      'ALTER TABLE public.pos_cash_registers ALTER COLUMN terminal_id DROP NOT NULL;',
      'FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_register_terminal();',
      "FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync('unit_price', 'discount=0');",
      'DROP TRIGGER trg_inventory_stock_movements_location_required ON public.inventory_stock_movements;',
      'ALTER TABLE public.inventory_item_stock DROP CONSTRAINT inventory_item_stock_zero_value_check;',
      "DELETE FROM public.legacy_migration_reports WHERE migration = '20261213001200';",
    ]) expect(down, statement).toContain(statement);
    expect(down).not.toMatch(/DELETE FROM public\.(purchase_orders|appointments)/u);
  });
});
