import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O14C (R3-B-04 da revisão independente 3) no Postgres REAL (banco descartável dz23_o14c*, todas as migrações; dz23_app com RLS
 * forçado). Dados SINTETICO.
 *   A venda OFFLINE já paga no aparelho não é recusada quando o cliente foi excluído (ou é de outra empresa, ou é texto livre) no
 *   meio-tempo: entra SEM cliente (client_id nulo), com o aviso `cliente_removido`, e nada do texto digitado é gravado (venda,
 *   corpo guardado da venda offline, financeiro/outbox). A venda ONLINE continua 422 e o cliente da empresa continua ligado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const CPF_MASKED = '529.982.247-25';
const NAME = 'Consumidora SINTETICO Iracema';

describeWithDatabase('FIX-O14C: venda offline com cliente que não existe mais entra sem cliente, com aviso (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unit = '';
  let terminal = '';
  let service = '';
  let shiftId = '';
  let deviceId = '';
  const owner = 'dono-fix-o14c';
  const key = (label: string) => `o14c-${label}-${randomUUID()}`;

  const posScope = () => ({ ...A, businessUnitIds: [unit] });
  const posCtx = (actorId = 'caixa-o14c'): SaleV2ActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (actorId = 'caixa-o14c'): PosActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found' });

  async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unit]);
    return (await admin.query(text, params)).rows as T[];
  }

  async function party(scope: EstoqueScope, name: string, cpf: string): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6)`, [id, scope.tenantId, scope.companyId, name, owner, cpf]);
    return id;
  }

  const online = (clientId: string) => sales.finalize(posCtx(), {
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId,
    items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0,
  });
  const offline = (clientId: string) => sync.submit(posCtx(), deviceId, {
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId,
    items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0, name: 'Instalação SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0, offline: { soldAt: new Date(Date.now() - 60_000).toISOString() },
  });
  const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number });

  /** Tudo o que o servidor guardou desta venda (venda, venda offline, financeiro e outbox) como texto, para provar que o texto digitado não está lá. */
  async function everythingStored(saleId: string, offlineSaleId: string): Promise<string> {
    const parts = await rows<{ doc: string }>(`SELECT pg_catalog.to_jsonb(s)::text AS doc FROM public.pos_sales s WHERE s.id = $1
      UNION ALL SELECT pg_catalog.to_jsonb(o)::text FROM public.pos_offline_sales o WHERE o.id = $2
      UNION ALL SELECT pg_catalog.to_jsonb(x)::text FROM public.pos_sale_integration_outbox x WHERE x.sale_id = $1`, [saleId, offlineSaleId]);
    return parts.map((part) => part.doc).join('\n');
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    sales = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    const created = await createTenantWithCompanies(admin, 'o14c', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    unit = await createBusinessUnit(admin, A, 'O14C');
    service = await createCatalogProduct(admin, A, { name: 'Instalação', type: 'servico', salePrice: '50.00' });
    terminal = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'Terminal O14C SINTETICO', $5, 'teste:o14c', 'teste:o14c')`, [terminal, A.tenantId, A.companyId, unit, `O14C-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste:o14c')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET offline_sales_enabled = true, updated_by = 'teste:o14c'`, [A.tenantId, A.companyId]);
    shiftId = (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10000, operator: 'Operador SINTETICO' }, key('turno'))).shift.id;
    deviceId = randomUUID();
    await sync.registerDevice(posCtx(), { deviceId, terminalId: terminal });
  }, 180_000);

  afterAll(async () => {
    // Banco descartável (apagado no fim da tarefa): limpeza de melhor esforço do que os auxiliares conhecem.
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('cliente excluído no meio-tempo, de outra empresa, texto livre ou CPF: a venda offline entra aceita SEM cliente, com o aviso, e nada do texto é gravado', async () => {
    const removed = await party(A, NAME, '52998224725');
    await rows('UPDATE public.parties SET deleted_at = pg_catalog.now() WHERE id = $1', [removed]);
    const foreign = await party(B, 'Pessoa SINTETICO de outra empresa', '39053344705');
    for (const clientId of [removed, foreign, NAME, CPF_MASKED, randomUUID()]) {
      const result = await offline(clientId);
      expect(result, clientId).toMatchObject({ state: 'aceita', replayed: false, conflicts: [{ kind: 'cliente_removido' }] });
      expect(result.saleId).toEqual(expect.any(String));
      const [sale] = await rows<{ client: string | null; total: string }>('SELECT client_id AS client, total_cents::text AS total FROM public.pos_sales WHERE id = $1', [result.saleId]);
      expect(sale, clientId).toEqual({ client: null, total: '5000' });
      const [stored] = await rows<{ state: string; client: string | null; kinds: string }>(
        "SELECT state, payload ->> 'clientId' AS client, conflicts::text AS kinds FROM public.pos_offline_sales WHERE id = $1", [result.offlineSaleId]);
      expect(stored, clientId).toMatchObject({ state: 'aceita', client: null });
      expect(JSON.parse(stored!.kinds)).toEqual([{ kind: 'cliente_removido' }]);
      const everything = await everythingStored(result.saleId!, result.offlineSaleId!);
      for (const text of [NAME, '529.982.247-25', '52998224725', removed, foreign, clientId]) expect(everything, `${clientId} → ${text}`).not.toContain(text);
      // O dinheiro entrou no caixa do turno (a venda não ficou de fora do fechamento).
      const [cash] = await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_cash_movements WHERE sale_id = $1', [result.saleId]);
      expect(cash!.n).toBeGreaterThan(0);
    }
  }, 180_000);

  it('a repetição da mesma venda devolve a mesma resposta (sem segunda venda)', async () => {
    const clientSaleId = randomUUID();
    const body = {
      deviceId, clientSaleId, terminalId: terminal, shiftId, clientId: NAME,
      items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0, name: 'Instalação SINTETICO' }], discountCents: 0,
      payments: [{ method: 'dinheiro' as const, amountCents: 5000 }], changeCents: 0, offline: { soldAt: new Date(Date.now() - 60_000).toISOString() },
    };
    const first = await sync.submit(posCtx(), deviceId, body);
    const again = await sync.submit(posCtx(), deviceId, body);
    expect(again).toMatchObject({ replayed: true, state: 'aceita', saleId: first.saleId });
    expect(again.conflicts).toEqual([{ kind: 'cliente_removido' }]);
  }, 120_000);

  it('o cliente da empresa continua ligado, sem aviso; a venda ONLINE com cliente desconhecido continua 422', async () => {
    const titular = await party(A, 'Cliente SINTETICO da empresa', '86288366757');
    const synced = await offline(` ${titular.toUpperCase()} `);
    expect(synced).toMatchObject({ state: 'aceita', conflicts: [] });
    const [linked] = await rows<{ client: string }>('SELECT client_id AS client FROM public.pos_sales WHERE id = $1', [synced.saleId]);
    expect(linked).toEqual({ client: titular });
    for (const clientId of [NAME, CPF_MASKED, randomUUID()]) {
      expect(await failureOf(online(clientId)), clientId).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422 });
    }
  }, 120_000);
});
