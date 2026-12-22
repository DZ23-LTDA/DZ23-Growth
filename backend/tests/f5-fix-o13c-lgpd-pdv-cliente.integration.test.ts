import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { SaleV2Service, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O13C (hipótese H-01 da revisão independente 2) no Postgres REAL (banco descartável dz23_o13c*, todas as migrações; dz23_app
 * com RLS forçado). Dados SINTETICO.
 *   H-01 confirmada: as rotas novas do PDV gravavam `clientId` como texto livre (nome, documento, UUID em maiúsculas ou com
 *   espaços) em pos_sales.client_id, e a LGPD do PDV (20261213001800) casa a venda online só por `client_id = id::text` — a
 *   observação dessa venda não era redigida na anonimização do titular.
 *   1. Entrada: a venda online (SaleV2Service, POST /api/pos/v2/sales) recusa com 422 POS_SALE_INVALID em pt-BR o cliente que não
 *      é o id de uma pessoa DA EMPRESA; a venda offline sincronizada (POST /api/pos/v2/devices/:id/sales) entrava `recusada` GUARDADA
 *      (a partir da FIX-O14C a offline, já paga no aparelho, entra sem cliente com o aviso `cliente_removido`). O id certo em maiúsculas/espaços grava minúsculo.
 *   2. Legado (vendas gravadas antes da validação): a migração 20261213002000 faz a LGPD casar por lower(btrim(client_id)).
 *   3. A 002000: SECURITY DEFINER, dono dz23_migrator, search_path=pg_catalog, EXECUTE só para dz23_app; up → down → up.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const UP_NAME = '20261213002000_f5_lgpd_pdv_cliente_texto.sql';

const CPF = '52998224725';
const CPF_MASKED = '529.982.247-25';
const NAME = 'Consumidora SINTETICO Iracema';
const EMAIL = 'iracema.sintetico@exemplo.test';

describeWithDatabase('FIX-O13C: cliente da venda do PDV é o id da pessoa da empresa; LGPD acha a venda legada (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let sales: SaleV2Service<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;
  let privacy: PrivacySubjectsService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let unit = '';
  let terminal = '';
  let service = '';
  let shiftId = '';
  let deviceId = '';
  const owner = 'dono-fix-o13c';
  const key = (label: string) => `o13c-${label}-${randomUUID()}`;

  const posScope = () => ({ ...A, businessUnitIds: [unit] });
  const posCtx = (actorId = 'caixa-o13c'): SaleV2ActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (actorId = 'caixa-o13c'): PosActorContext => ({ scope: posScope(), actorId, ownerOnly: false, foreignShift: 'not_found' });
  const privacyContext = (scope: EstoqueScope = A): PrivacyContext => ({ scope, actorId: owner, authorizeParty: () => undefined, audit: async () => undefined });

  async function rows<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unit]);
    return (await admin.query(text, params)).rows as T[];
  }

  async function party(scope: EstoqueScope, name: string, cpf: string, email: string | null = null): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by, document_kind, document_value, email)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $5, $5, 'cpf', $6, $7)`, [id, scope.tenantId, scope.companyId, name, owner, cpf, email]);
    return id;
  }

  const online = (clientId: string, observations?: string) => sales.finalize(posCtx(), {
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId, ...(observations ? { observations } : {}),
    items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0,
  });
  const offline = (clientId: string, observations?: string) => sync.submit(posCtx(), deviceId, {
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, clientId, ...(observations ? { observations } : {}),
    items: [{ productId: service, qtyMilli: 1000, unitPriceCents: 5000, discountCents: 0, name: 'Instalação SINTETICO' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0, offline: { soldAt: new Date(Date.now() - 60_000).toISOString() },
  });
  const failureOf = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message?: string; details?: unknown });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    sales = new SaleV2Service(postgresSaleV2Backend(database));
    shifts = new ShiftService(postgresShiftBackend(database));
    privacy = new PrivacySubjectsService(drizzlePrivacySubjectsStore(database), () => new Date('2026-12-20T15:00:00.000Z'));
    const created = await createTenantWithCompanies(admin, 'o13c', 2);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    unit = await createBusinessUnit(admin, A, 'O13C');
    service = await createCatalogProduct(admin, A, { name: 'Instalação', type: 'servico', salePrice: '50.00' });
    terminal = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, 'Terminal O13C SINTETICO', $5, 'teste:o13c', 'teste:o13c')`, [terminal, A.tenantId, A.companyId, unit, `O13C-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste:o13c')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET offline_sales_enabled = true, updated_by = 'teste:o13c'`, [A.tenantId, A.companyId]);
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

  it('venda online: cliente que não é id de pessoa da empresa (nome, CPF, UUID de outra empresa ou inexistente) → 422 POS_SALE_INVALID em pt-BR, nada gravado', async () => {
    const other = await party(B, 'Pessoa SINTETICO de outra empresa', '39053344705');
    const before = await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sales WHERE tenant_id = $1', [A.tenantId]);
    for (const clientId of [NAME, CPF_MASKED, other, randomUUID()]) {
      const error = await failureOf(online(clientId, 'Sem dado pessoal.'));
      expect(error, clientId).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422, details: { field: 'clientId' } });
      expect(String(error!.message)).toMatch(/^Cliente não encontrado nesta empresa/u);
    }
    const after = await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_sales WHERE tenant_id = $1', [A.tenantId]);
    expect(after).toEqual(before);
  }, 120_000);

  it('o id da pessoa em maiúsculas e com espaços grava minúsculo (online e offline); offline com texto livre entra sem cliente, com aviso (FIX-O14C)', async () => {
    const titular = await party(A, 'Cliente SINTETICO Maiúsculas', '86288366757');
    const sold = await online(`  ${titular.toUpperCase()}  `);
    const synced = await offline(` ${titular.toUpperCase()} `);
    expect(synced.state).toBe('aceita');
    const stored = await rows<{ client: string }>('SELECT client_id AS client FROM public.pos_sales WHERE id = ANY($1::uuid[]) ORDER BY id', [[sold.id, synced.saleId]]);
    expect(stored).toEqual([{ client: titular }, { client: titular }]);

    // FIX-O14C (R3-B-04): a venda offline já paga NÃO é mais recusada por cliente desconhecido: entra sem cliente, com o aviso, sem o texto.
    const unknown = await offline(NAME, `Cliente ${NAME}.`);
    expect(unknown).toMatchObject({ state: 'aceita', conflicts: [{ kind: 'cliente_removido' }] });
    const [kept] = await rows<{ state: string; client: string | null; sale: string | null }>(
      "SELECT o.state, o.payload ->> 'clientId' AS client, s.client_id AS sale FROM public.pos_offline_sales o JOIN public.pos_sales s ON s.id = o.sale_id WHERE o.id = $1", [unknown.offlineSaleId]);
    expect(kept).toEqual({ state: 'aceita', client: null, sale: null });
  }, 120_000);

  it('venda legada (gravada antes da validação) com o id em maiúsculas/espaços: a anonimização acha e redige a observação, sem mudar a venda', async () => {
    const titular = await party(A, NAME, CPF, EMAIL);
    const observations = `Cliente ${NAME}, CPF ${CPF_MASKED}, e-mail ${EMAIL}. Entregar à tarde.`;
    const sold = await online(titular, observations);
    // O que a rota gravava antes da FIX-O13C (texto livre do corpo, sem normalizar).
    await rows('UPDATE public.pos_sales SET client_id = $2 WHERE id = $1', [sold.id, ` ${titular.toUpperCase()} `]);
    const [legacy] = await rows<{ client: string; total: string }>('SELECT client_id AS client, total_cents::text AS total FROM public.pos_sales WHERE id = $1', [sold.id]);
    expect(legacy!.client).toBe(` ${titular.toUpperCase()} `);

    const { request } = await privacy.open(privacyContext(), { requesterName: NAME, channel: 'email', type: 'anonimizacao', partyId: titular });
    const result = await privacy.anonymize(privacyContext(), titular, { requestId: request.id, confirm: true });

    const [after] = await rows<{ client: string; total: string; text: string }>(
      'SELECT client_id AS client, total_cents::text AS total, observations AS text FROM public.pos_sales WHERE id = $1', [sold.id]);
    expect(after!.client).toBe(legacy!.client);
    expect(after!.total).toBe(legacy!.total);
    expect(after!.text).not.toMatch(/Iracema|52998224725|529\.982\.247-25|iracema\.sintetico/u);
    expect(after!.text).toContain('Entregar à tarde');
    expect(after!.text).toContain(`Titular anonimizado ${request.protocol}`);
    expect((result.cleared as unknown as Record<string, unknown>).pos).toMatchObject({ posSales: 1, posSalesRedacted: 1 });
  }, 180_000);

  it('a 002000 existe com dono dz23_migrator, SECURITY DEFINER, search_path=pg_catalog, EXECUTE só para dz23_app; pos_sales com RLS ENABLE+FORCE', async () => {
    expect(readSql(new URL(UP_NAME, scriptsDir))).toContain('pg_catalog.lower(pg_catalog.btrim(s.client_id))');
    const funcs = (await admin.query<{ proname: string; owner: string; definer: boolean; config: string[] }>(`SELECT p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef AS definer, p.proconfig AS config FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'dz23_private' AND p.proname IN ('f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos') ORDER BY p.proname`)).rows;
    expect(funcs).toEqual([
      { proname: 'f5_anonymize_party_pos', owner: 'dz23_migrator', definer: true, config: ['search_path=pg_catalog'] },
      { proname: 'f5_privacy_pos_consumer_texts', owner: 'dz23_migrator', definer: true, config: ['search_path=pg_catalog'] },
    ]);
    const [grants] = (await admin.query<Record<string, boolean>>(`SELECT
        has_function_privilege('dz23_app', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE') AS texts,
        has_function_privilege('dz23_app', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE') AS apply,
        has_function_privilege('public', 'dz23_private.f5_privacy_pos_consumer_texts(text, text, uuid, text)', 'EXECUTE') AS pub_texts,
        has_function_privilege('public', 'dz23_private.f5_anonymize_party_pos(text, text, uuid, text, jsonb)', 'EXECUTE') AS pub_apply,
        (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.pos_sales'::regclass) AS rls`)).rows;
    expect(grants).toEqual({ texts: true, apply: true, pub_texts: false, pub_apply: false, rls: true });
  });

  it('down/ da 002000 numa transação desfeita volta o casamento exato da 001800; a up volta o lower(btrim) (up → down → up)', async () => {
    const UP = readSql(new URL(UP_NAME, scriptsDir));
    const DOWN = readSql(new URL(`down/${UP_NAME}`, scriptsDir));
    const normalized = async () => Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'dz23_private' AND p.proname IN ('f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos')
         AND pg_catalog.strpos(p.prosrc, 'pg_catalog.lower(pg_catalog.btrim(s.client_id))') > 0 AND p.prosecdef`)).rows[0]!.n);
    expect(await normalized()).toBe(2);
    await admin.query('BEGIN');
    try {
      await admin.query(DOWN);
      expect(await normalized()).toBe(0);
      const [still] = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'dz23_private' AND p.proname IN ('f5_privacy_pos_consumer_texts', 'f5_anonymize_party_pos') AND p.prosecdef
           AND pg_catalog.pg_get_userbyid(p.proowner) = 'dz23_migrator'`)).rows;
      expect(still!.n).toBe(2);
      await admin.query(UP);
      expect(await normalized()).toBe(2);
      await admin.query(DOWN);
      await admin.query(UP);
      expect(await normalized()).toBe(2);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await normalized()).toBe(2);
  });
});
