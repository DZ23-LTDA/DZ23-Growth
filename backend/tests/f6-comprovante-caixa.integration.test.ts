import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { ReceiptService, postgresReceiptReader } from '../api/src/pos/receipt/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess, PresetProfileKey } from '../shared/src/access-control.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F6-FINAL (R-F6-45, ponto 1) no Postgres REAL, como dz23_app com RLS: o comprovante do caixa e a trilha da impressão.
 * Empresa A em Manaus, com filial (terminal ligado ao estabelecimento); empresa B do mesmo inquilino. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const CPF = '52998224725';

function accessOf(preset: PresetProfileKey): EffectiveAccess {
  const { name, isOwner, grants } = PRESET_PROFILES[preset];
  return { profileId: preset, profileName: name, isOwner, grants: grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

describeWithDatabase('FIX-F6-FINAL: comprovante do caixa no Postgres real', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let receipts: ReceiptService<DatabaseTransaction>;
  let trail: AuditTrailService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unitId = '';
  let product = '';
  let client = '';
  let terminal = '';
  let shiftId = '';

  const ctx = (scope: EstoqueScope, actorId = 'caixa-1', extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => {
    const full = { ...scope, businessUnitIds: [] as string[] };
    return {
      scope: full, actorId, ownerOnly: false, foreignShift: 'not_found',
      audit: (event, tx) => trail.recordInTransaction({ id: 'teste' }, { ...event, scope, actorId }, tx!), ...extra,
    };
  };
  const dono = { access: accessOf('dono') };
  const caixa = { access: accessOf('operador_caixa') };
  const code = (work: Promise<unknown>) => work.then(() => 'sem erro', (error: { code?: string }) => error.code);
  const trilha = async (saleId: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ action: string; actor_id: string; changes: Record<string, [unknown, unknown]>; summary: string }>(
      "SELECT action, actor_id, changes, summary FROM public.audit_trail WHERE record_id = $1 AND action LIKE 'pos.receipt.%' ORDER BY occurred_at, id", [saleId])).rows;
  };

  async function sell(extra: Record<string, unknown> = {}) {
    return sales.finalize(ctx(A), {
      deviceId: randomUUID(), clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId: client, vendor: 'Bia Vendedora SINTETICO',
      observations: 'Entregar para CPF 529.982.247-25',
      items: [{ productId: product, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 100 }], discountCents: 400,
      payments: [{ method: 'dinheiro', amountCents: 3000 }, { method: 'pix', amountCents: 2000 }], changeCents: 500, ...extra,
    });
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const backend = postgresSaleV2Backend(database);
    sales = new SaleV2Service(backend);
    shifts = new ShiftService(postgresShiftBackend(database));
    receipts = new ReceiptService(backend, postgresReceiptReader());
    const created = await createTenantWithCompanies(admin, 'f6final', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    unitId = await createBusinessUnit(admin, A, `R${randomUUID().slice(0, 4).toUpperCase()}`);
    await admin.query("UPDATE public.companies SET timezone = 'America/Manaus' WHERE id::text = $1", [A.companyId]);
    product = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '33.33', costPrice: '7.77' });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, cnpj, legal_name, trade_name, phone, address, address_number, neighborhood, city, state, postal_code)
      VALUES ($1, $2, $3, '11222333000181', 'Papelaria SINTETICO Ltda', 'Papelaria SINTETICO', '(92) 3000-0000', 'Rua A', '10', 'Centro', 'Manaus', 'AM', '69000000')`, [randomUUID(), tenantId, A.companyId]);
    client = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Cliente SINTETICO', 'cpf', $4, 'dono', 'dono', 'dono')`, [client, tenantId, A.companyId, CPF]);
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa 1 SINTETICO', $4, 'teste', 'teste')`,
      [terminal, tenantId, A.companyId, `RC-${terminal.slice(0, 6).toUpperCase()}`]);
    const ledger = new StockLedgerService(new PostgresStockLedgerRepository());
    await database.withTenantScope({ ...A, businessUnitIds: [] }, async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, { ...A, businessUnitIds: [] }, 'dono', null);
      await ledger.post(tx, { ...A, businessUnitIds: [] }, 'dono', [{ kind: 'entry', productId: product, locationId: location.id, lotId: null, qtyMilli: 100_000, valueCents: 77_700,
        origin: { kind: 'teste', id: randomUUID(), lineId: product }, effectKey: `f6final:${randomUUID()}`, reason: 'Entrada SINTETICO' }]);
    });
    shiftId = (await shifts.open({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' }, { terminalId: terminal, initialAmountCents: 10_000, operator: 'Ana Caixa SINTETICO' }, `abrir-${randomUUID()}`)).shift.id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await adminCompanyScope(admin, A);
      await admin.query('DELETE FROM public.pos_offline_sales WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.pos_devices WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.company_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('traz empresa, hora e fuso da empresa, itens, desconto, pagamentos e troco; CPF mascarado; nada de custo; ler não grava trilha', async () => {
    const sale = await sell();
    const receipt = await receipts.get(ctx(A), sale.id, dono);
    expect(receipt).toMatchObject({
      saleId: sale.id, status: 'concluida', timeZone: 'America/Manaus', soldAt: sale.createdAt, terminal: 'Caixa 1 SINTETICO', operator: 'Ana Caixa SINTETICO', vendor: 'Bia Vendedora SINTETICO',
      company: { name: 'Papelaria SINTETICO', legalName: 'Papelaria SINTETICO Ltda', document: '11.222.333/0001-81', phone: '(92) 3000-0000' },
      items: [{ name: 'Caneta SINTETICO', qtyMilli: 1500, unitPriceCents: 3333, discountCents: 100, totalCents: 4900 }],
      subtotalCents: 4900, discountCents: 400, totalCents: 4500, changeCents: 500,
      payments: [{ method: 'dinheiro', amountCents: 3000, installments: null }, { method: 'pix', amountCents: 2000, installments: null }],
      client: { name: 'Maria Cliente SINTETICO', document: '***.982.247-**' }, clientHidden: false, canceled: null, prints: 0,
    });
    expect(receipt.company.address).toBe('Rua A, 10, Centro, Manaus/AM, CEP 69000-000');
    const text = JSON.stringify(receipt);
    expect(text).not.toContain(CPF);
    expect(text).not.toContain('529.982.247-25');
    expect(text).not.toMatch(/cost|custo|777|marg/iu);
    expect(await trilha(sale.id)).toEqual([]);
  });

  it('quem não vê clientes (operador de caixa) recebe o comprovante sem o nome e sem o CPF, e sabe que foi ocultado', async () => {
    const sale = await sell();
    const receipt = await receipts.get(ctx(A), sale.id, caixa);
    expect(receipt.client).toBeNull();
    expect(receipt.clientHidden).toBe(true);
    expect(JSON.stringify(receipt)).not.toContain('Maria');
  });

  it('a 1ª impressão é a primeira via, a seguinte é segunda via; a mesma impressão repetida não conta duas vezes; tudo na trilha, sem dado do cliente', async () => {
    const sale = await sell();
    const printId = randomUUID();
    expect(await receipts.registerPrint(ctx(A), sale.id, { printId, paper: '80mm' }, dono)).toMatchObject({ copy: 1, replayed: false });
    expect(await receipts.registerPrint(ctx(A), sale.id, { printId, paper: '80mm' }, dono)).toMatchObject({ copy: 1, replayed: true });
    expect(await receipts.registerPrint(ctx(A, 'dono-1'), sale.id, { printId: randomUUID(), paper: '58mm' }, dono)).toMatchObject({ copy: 2, replayed: false, receipt: { prints: 2 } });
    const events = await trilha(sale.id);
    expect(events.map((event) => [event.action, event.actor_id, event.changes.via?.[1], event.changes.papel?.[1]])).toEqual([
      ['pos.receipt.printed', 'caixa-1', 1, '80mm'], ['pos.receipt.reprinted', 'dono-1', 2, '58mm'],
    ]);
    expect(JSON.stringify(events)).not.toMatch(/Maria|52998224725/u);
    expect((await receipts.get(ctx(A), sale.id, dono)).prints).toBe(2);
  });

  it('duas impressões ao mesmo tempo: só uma é a primeira via', async () => {
    const sale = await sell();
    const copies = await Promise.all(Array.from({ length: 5 }, () => receipts.registerPrint(ctx(A), sale.id, { printId: randomUUID(), paper: '80mm' }, dono)));
    expect(copies.map((entry) => entry.copy).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('sem a trilha, a impressão não é liberada', async () => {
    const sale = await sell();
    await expect(receipts.registerPrint(ctx(A, 'caixa-1', { audit: async () => { throw new Error('trilha fora'); } }), sale.id, { printId: randomUUID(), paper: '80mm' }, dono)).rejects.toThrow('trilha fora');
    expect((await receipts.get(ctx(A), sale.id, dono)).prints).toBe(0);
  });

  it('"só os seus", outra empresa e unidade fora do alcance: 404 igual ao inexistente, e nada na trilha', async () => {
    const sale = await sell();
    const print = { printId: randomUUID(), paper: '80mm' as const };
    for (const context of [ctx(A, 'caixa-2', { ownerOnly: true }), ctx(B)]) {
      expect(await code(receipts.get(context, sale.id, dono))).toBe('POS_SALE_NOT_FOUND');
      expect(await code(receipts.registerPrint(context, sale.id, print, dono))).toBe('POS_SALE_NOT_FOUND');
    }
    expect(await code(receipts.get(ctx(A), randomUUID(), dono))).toBe('POS_SALE_NOT_FOUND');
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unitId]);
    await admin.query('UPDATE public.pos_sales SET business_unit_id = $2 WHERE id = $1', [sale.id, unitId]);
    expect(await code(receipts.get(ctx(A), sale.id, dono))).toBe('POS_SALE_NOT_FOUND');
    await admin.query('UPDATE public.pos_sales SET business_unit_id = NULL WHERE id = $1', [sale.id]);
    expect(await trilha(sale.id)).toEqual([]);
  });

  it('terminal de filial: nome, CNPJ e endereço são os do estabelecimento; a hora continua a da empresa', async () => {
    await adminCompanyScope(admin, A);
    const establishment = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, street, address_number, district, uf, postal_code, time_zone, created_by)
      VALUES ($1, $2, false, 'Filial Recife SINTETICO', '11222333000262', 'Rua da Aurora', '5', 'Boa Vista', 'PE', '50050000', 'America/Recife', 'teste') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await admin.query('UPDATE public.pos_terminals SET establishment_id = $2 WHERE id = $1', [terminal, establishment]);
    const sale = await sell();
    const receipt = await receipts.get(ctx(A), sale.id, dono);
    expect(receipt).toMatchObject({ timeZone: 'America/Manaus', company: { name: 'Papelaria SINTETICO', unit: 'Filial Recife SINTETICO', document: '11.222.333/0002-62' } });
    expect(receipt.company.address).toBe('Rua da Aurora, 5, Boa Vista, PE, CEP 50050-000');
    await admin.query('UPDATE public.pos_terminals SET establishment_id = NULL WHERE id = $1', [terminal]);
  });

  it('cabeçalho do terminal, para o aparelho guardar e imprimir sem internet: o mesmo do comprovante; terminal de outra empresa ou unidade → 404', async () => {
    const receipt = await receipts.get(ctx(A), (await sell()).id, dono);
    expect(await receipts.header(ctx(A), terminal)).toEqual({ timeZone: receipt.timeZone, terminal: receipt.terminal, company: receipt.company });
    expect(await code(receipts.header(ctx(B), terminal))).toBe('POS_TERMINAL_NOT_FOUND');
    expect(await code(receipts.header(ctx(A), randomUUID()))).toBe('POS_TERMINAL_NOT_FOUND');
  });

  it('venda cancelada sai marcada; venda sem internet leva a hora em que foi feita, não a do envio', async () => {
    const sale = await sell();
    const cancel = await sales.cancelPreview(ctx(A), sale.id);
    await sales.cancel(ctx(A), sale.id, { reason: 'Cliente desistiu da compra', previewHash: cancel.previewHash, idempotencyKey: `cancelar-${randomUUID()}` });
    expect((await receipts.get(ctx(A), sale.id, dono)).canceled).toMatchObject({ reason: 'Cliente desistiu da compra' });

    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by, updated_by) VALUES ($1, $2, true, 'dono', 'dono')", [tenantId, A.companyId]);
    const offline = new OfflineSyncService(postgresOfflineSyncBackend(database));
    const deviceId = randomUUID();
    await offline.registerDevice(ctx(A), { deviceId, terminalId: terminal });
    const soldAt = new Date(Date.now() - 1).toISOString();
    const sent = await offline.submit(ctx(A), deviceId, {
      deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, items: [{ productId: product, qtyMilli: 1000, unitPriceCents: 3333, discountCents: 0, name: 'Caneta' }],
      discountCents: 0, payments: [{ method: 'dinheiro', amountCents: 3333 }], changeCents: 0, offline: { soldAt },
    });
    expect(sent.state).toBe('aceita');
    expect(await receipts.get(ctx(A), sent.saleId!, dono)).toMatchObject({ soldAt, offline: true });
    // A 1ª via saiu no aparelho, sem internet: o registro chega depois, com a hora da impressão; a próxima é segunda via.
    expect(await receipts.registerPrint(ctx(A), sent.saleId!, { printId: randomUUID(), paper: '80mm', printedAt: soldAt }, dono)).toMatchObject({ copy: 1 });
    expect((await trilha(sent.saleId!))[0]!.changes.impressoEm?.[1]).toBe(soldAt);
    expect(await receipts.registerPrint(ctx(A), sent.saleId!, { printId: randomUUID(), paper: '80mm' }, dono)).toMatchObject({ copy: 2 });
  });
});