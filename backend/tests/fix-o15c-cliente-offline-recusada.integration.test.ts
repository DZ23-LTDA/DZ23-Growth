import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O15C (R4-B-03, LGPD) no Postgres REAL (banco descartável dz23_o15c*, todas as migrações; dz23_app com RLS forçado). SINTETICO.
 *   1. Em qualquer desfecho da venda offline (aceita, recusada por cartão/desconto/forma de pagamento/offline desligado, repetição),
 *      o corpo guardado em pos_offline_sales e a lista de pendências nunca trazem o texto digitado no cliente; o id de pessoa da
 *      empresa continua (minúsculo).
 *   2. Legado: a migração 20261213002100 limpa o texto já gravado (nome, CPF, id de outra empresa, número/objeto), mantém o id válido
 *      da empresa e o trigger do corpo imutável volta ligado; up → down → up.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP_NAME = '20261213002100_f5_lgpd_pdv_cliente_offline_legado.sql';

const CPF_MASKED = '529.982.247-25';
const NAME = 'Consumidora SINTETICO Iracema';
const TRACE = /Iracema|529\.982|52998224725/iu;

describeWithDatabase('FIX-O15C: o texto digitado no cliente não fica em venda offline recusada (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unit = '';
  let terminal = '';
  let service = '';
  let shiftId = '';
  let deviceId = '';
  const owner = 'dono-fix-o15c';
  const key = (label: string) => `o15c-${label}-${randomUUID()}`;

  const posScope = () => ({ ...A, businessUnitIds: [unit] });
  const posCtx = (actorId = 'caixa-o15c'): SaleV2ActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (actorId = 'caixa-o15c'): PosActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found' });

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

  const body = (clientId: string, extra: Record<string, unknown> = {}) => ({
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId,
    items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0, name: 'Instalação SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro' as const, amountCents: 5000 }], changeCents: 0, offline: { soldAt: new Date(Date.now() - 60_000).toISOString() }, ...extra,
  });
  const card = { payments: [{ method: 'debito' as const, amountCents: 5000 }] };

  /** Todo o texto guardado da linha offline (a linha inteira como JSON), para provar que o texto digitado não está lá. */
  const storedText = async (offlineSaleId: string) =>
    (await rows<{ doc: string }>('SELECT pg_catalog.to_jsonb(o)::text AS doc FROM public.pos_offline_sales o WHERE o.id = $1', [offlineSaleId]))[0]!.doc;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    const created = await createTenantWithCompanies(admin, 'o15c', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    unit = await createBusinessUnit(admin, A, 'O15C');
    service = await createCatalogProduct(admin, A, { name: 'Instalação', type: 'servico', salePrice: '50.00' });
    terminal = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'Terminal O15C SINTETICO', $5, 'teste:o15c', 'teste:o15c')`, [terminal, A.tenantId, A.companyId, unit, `O15C-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste:o15c')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET offline_sales_enabled = true, updated_by = 'teste:o15c'`, [A.tenantId, A.companyId]);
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

  it('venda offline recusada (cartão, desconto) com texto, CPF ou id de outra empresa no cliente: corpo guardado e lista sem o texto', async () => {
    const foreign = await party(B, 'Pessoa SINTETICO de outra empresa', '39053344705');
    for (const clientId of [NAME, CPF_MASKED, foreign, randomUUID()]) {
      for (const [extra, code] of [[card, 'POS_OFFLINE_CARD_NOT_ALLOWED'], [{ discountCents: 100 }, 'POS_OFFLINE_DISCOUNT_NOT_ALLOWED']] as const) {
        const result = await sync.submit(posCtx(), deviceId, body(clientId, extra));
        expect(result, clientId).toMatchObject({ state: 'recusada', saleId: null, reason: { code } });
        const [row] = await rows<{ client: string | null; state: string; doc: string }>(
          "SELECT payload ->> 'clientId' AS client, state, pg_catalog.to_jsonb(o)::text AS doc FROM public.pos_offline_sales o WHERE o.id = $1", [result.offlineSaleId]);
        expect(row, clientId).toMatchObject({ state: 'recusada', client: null });
        for (const text of [NAME, CPF_MASKED, '52998224725', foreign, clientId]) expect(row!.doc, `${clientId} → ${text}`).not.toContain(text);
      }
    }
    const listed = await sync.listOfflineSales(posCtx(), { state: 'recusada', limit: 100 });
    expect(listed.items.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(listed)).not.toMatch(TRACE);
    expect(JSON.stringify(listed)).not.toContain(foreign);
    for (const item of listed.items) expect(item.payload.clientId).toBeNull();
  }, 180_000);

  it('o id de pessoa da empresa continua no corpo da venda recusada (minúsculo); a repetição devolve a mesma resposta sem o texto', async () => {
    const titular = await party(A, 'Cliente SINTETICO da empresa', '86288366757');
    const input = body(` ${titular.toUpperCase()} `, card);
    const first = await sync.submit(posCtx(), deviceId, input);
    expect(first).toMatchObject({ state: 'recusada' });
    expect((await rows<{ client: string }>("SELECT payload ->> 'clientId' AS client FROM public.pos_offline_sales WHERE id = $1", [first.offlineSaleId]))[0]).toEqual({ client: titular });
    const again = await sync.submit(posCtx(), deviceId, input);
    expect(again).toMatchObject({ state: 'recusada', replayed: true, offlineSaleId: first.offlineSaleId });
    const changed = await sync.submit(posCtx(), deviceId, { ...input, clientId: NAME });
    expect(changed).toMatchObject({ state: 'recusada', reason: { code: 'POS_IDEMPOTENCY_CONFLICT' } });
    expect(await storedText(first.offlineSaleId)).not.toMatch(TRACE);
  }, 120_000);

  it('a venda ACEITA com texto continua sem o texto (FIX-O14C) e a offline desligada também recusa sem o texto', async () => {
    const accepted = await sync.submit(posCtx(), deviceId, body(NAME));
    expect(accepted).toMatchObject({ state: 'aceita', conflicts: [{ kind: 'cliente_removido' }] });
    expect(await storedText(accepted.offlineSaleId)).not.toMatch(TRACE);
    await rows("UPDATE public.pos_settings SET offline_sales_enabled = false WHERE tenant_id = $1 AND company_id = $2", [A.tenantId, A.companyId]);
    try {
      const off = await sync.submit(posCtx(), deviceId, body(CPF_MASKED));
      expect(off).toMatchObject({ state: 'recusada', reason: { code: 'POS_OFFLINE_DISABLED' } });
      expect(await storedText(off.offlineSaleId)).not.toMatch(TRACE);
    } finally {
      await rows("UPDATE public.pos_settings SET offline_sales_enabled = true WHERE tenant_id = $1 AND company_id = $2", [A.tenantId, A.companyId]);
    }
  }, 120_000);

  it('migração 20261213002100: limpa o texto LEGADO, mantém o id válido da empresa, o trigger volta ligado; up → down → up', async () => {
    const UP = readSql(new URL(UP_NAME, scriptsDir));
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    expect(UP).toContain('DISABLE TRIGGER trg_pos_offline_sales_guard');
    const own = await party(A, 'Cliente SINTETICO legado', '11144477735');
    const deleted = await party(A, 'Cliente SINTETICO excluído', '15350946056');
    await rows('UPDATE public.parties SET deleted_at = pg_catalog.now() WHERE id = $1', [deleted]);
    const foreign = await party(B, 'Pessoa SINTETICO de outra empresa legada', '12345678909');
    const seed = await sync.submit(posCtx(), deviceId, body(NAME, card));

    const variants: Array<[string, string, string | null]> = [
      ['nome', JSON.stringify(NAME), null], ['cpf', JSON.stringify(CPF_MASKED), null], ['id de outra empresa', JSON.stringify(foreign), null],
      ['id inexistente', JSON.stringify(randomUUID()), null], ['numero', '12345678', null], ['objeto', '{"nome":"Iracema"}', null],
      ['id da empresa', JSON.stringify(own), own], ['id da empresa maiúsculo e com espaços', JSON.stringify(` ${own.toUpperCase()} `), ` ${own.toUpperCase()} `],
      ['id de pessoa excluída da empresa', JSON.stringify(deleted), deleted], ['sem cliente', 'null', 'null'],
    ];
    const ids = new Map<string, string>();
    for (const [label, json] of variants) {
      const [row] = await rows<{ id: string }>(`INSERT INTO public.pos_offline_sales (tenant_id, company_id, business_unit_id, device_id, client_sale_id, terminal_id, register_id,
          sale_id, fingerprint, sold_at, state, reason_code, reason_message, conflicts, late_sync, payload, created_by)
        SELECT tenant_id, company_id, business_unit_id, device_id, $2, terminal_id, register_id, sale_id, fingerprint, sold_at, state, reason_code, reason_message,
          conflicts, late_sync, pg_catalog.jsonb_set(payload, '{clientId}', $3::jsonb), created_by FROM public.pos_offline_sales WHERE id = $1 RETURNING id`,
      [seed.offlineSaleId, randomUUID(), json]);
      ids.set(label, row!.id);
    }
    const clientOf = async (label: string) => (await rows<{ client: unknown }>("SELECT payload -> 'clientId' AS client FROM public.pos_offline_sales WHERE id = $1", [ids.get(label)]))[0]!.client;
    expect(await clientOf('nome')).toBe(NAME);

    const check = async () => {
      for (const [label, , kept] of variants) {
        const value = await clientOf(label);
        if (kept === null) expect(value, label).toBeNull();
        else if (kept === 'null') expect(value, label).toBeNull();
        else expect(value, label).toBe(kept);
      }
      const all = (await rows<{ doc: string }>('SELECT pg_catalog.to_jsonb(o)::text AS doc FROM public.pos_offline_sales o WHERE o.tenant_id = $1', [A.tenantId])).map((row) => row.doc).join('\n');
      expect(all).not.toMatch(TRACE);
      expect(all).not.toContain(foreign);
    };

    await admin.query('BEGIN');
    try {
      await admin.query(UP);
      await check();
      await admin.query(DOWN);
      await admin.query(UP);
      await check();
      const [trigger] = (await admin.query("SELECT tgenabled FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.pos_offline_sales'::regclass AND tgname = 'trg_pos_offline_sales_guard'")).rows as Array<{ tgenabled: string }>;
      expect(trigger).toEqual({ tgenabled: 'O' });
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    // Depois da migração o corpo segue imutável (o trigger voltou) e o RLS segue ligado e forçado; dz23_app nem pode atualizar o corpo.
    await adminCompanyScope(admin, A);
    await expect(admin.query("UPDATE public.pos_offline_sales SET payload = pg_catalog.jsonb_set(payload, '{clientId}', '\"x\"') WHERE id = $1", [ids.get('id da empresa')]))
      .rejects.toMatchObject({ message: expect.stringContaining('POS_OFFLINE_SALE_IMMUTABLE') });
    const [flags] = (await admin.query("SELECT relrowsecurity AS rls, relforcerowsecurity AS forced, pg_catalog.has_column_privilege('dz23_app', 'public.pos_offline_sales', 'payload', 'UPDATE') AS app_update, pg_catalog.has_table_privilege('public', 'public.pos_offline_sales', 'SELECT') AS public_select FROM pg_catalog.pg_class WHERE oid = 'public.pos_offline_sales'::regclass")).rows as Array<Record<string, boolean>>;
    expect(flags).toEqual({ rls: true, forced: true, app_update: false, public_select: false });
  }, 180_000);
});
