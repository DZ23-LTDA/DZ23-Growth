import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { PostgresMissionsRepository } from '../api/src/onboarding-missions/missions.repository.js';
import { computeOwnerMissions as computeMissions } from './helpers/owner-missions.js';
import { PosOverviewService, PostgresPosOverviewReader } from '../api/src/pos/overview/index.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { SearchService } from '../api/src/search/search.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { SearchAccessPort } from '../api/src/search/search.service.js';
import type { AccessGrant, EffectiveAccess } from '../shared/src/access-control.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-H3 (REQ-F5-110, 024, 029) no Postgres REAL (banco descartável dz23_f5_h3; leituras como dz23_app, com RLS forçado). Prova o que os
 * testes sem banco só descrevem: as consultas rodam no esquema de verdade e respeitam empresa (A × B), unidade de negócio (lista vazia =
 * só sem unidade) e "só os seus":
 *   1. missões da F5 — os quatro fatos (saldo, recebimento confirmado, turno, OS) viram verdadeiros só na empresa que fez a coisa;
 *   2. busca — ordem de serviço por número e cliente (dono, técnico "só os seus", unidade) e produto com saldo (soma dos depósitos que a
 *      pessoa enxerga; milésimos inteiros; B não vê o saldo da A);
 *   3. visão do caixa — turnos abertos, abertos há mais de 14 h e vendas offline com pendência (dono, unidade, "só os seus"; B isolada).
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const NOW = new Date('2026-12-19T20:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

function access(grants: AccessGrant[], isOwner = false): EffectiveAccess {
  return { profileId: 'teste', profileName: 'Teste', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}

describeWithDatabase('F5-H3: início, busca e missões da F5 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};
  const inScope = <T>(scope: EstoqueScope, work: (tx: DatabaseTransaction) => Promise<T>, businessUnitIds: string[] = []) => database.withTenantScope({ ...scope, businessUnitIds }, work);

  async function insertParty(scope: EstoqueScope, name: string, extra: { anonymized?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], $4, 'dono', 'teste:h3', 'teste:h3')`, [id, scope.tenantId, scope.companyId, name]);
    if (extra.anonymized) await admin.query('UPDATE public.parties SET anonymized_at = now() WHERE id = $1', [id]);
    return id;
  }

  let sequence = 0;
  async function insertServiceOrder(scope: EstoqueScope, customerId: string, options: { technician?: string | null; vendor?: string | null; unit?: string | null; status?: string }): Promise<string> {
    const id = randomUUID();
    sequence += 1;
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, technician_member_id, vendor_member_id,
        business_unit_id, status, reported_issue, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Tela não acende SINTETICO', 'teste:h3')`,
    [id, scope.tenantId, scope.companyId, `OS-${String(sequence).padStart(6, '0')}`, sequence, customerId, options.technician ?? null, options.vendor ?? null, options.unit ?? null, options.status ?? 'aberta']);
    return id;
  }

  /** O PDV tem RLS também pelas unidades da sessão: o migrador do teste enxerga as duas unidades da empresa A. */
  async function seeUnits(scope: EstoqueScope): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [[ids.u1, ids.u2].join(',')]);
  }

  async function insertTerminal(scope: EstoqueScope, code: string, unit: string | null = null): Promise<string> {
    const id = randomUUID();
    await seeUnits(scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'teste:h3', 'teste:h3')`, [id, scope.tenantId, scope.companyId, unit, `Caixa ${code} SINTETICO`, `${code}-${id.slice(0, 6).toUpperCase()}`]);
    return id;
  }

  async function insertShift(scope: EstoqueScope, terminalId: string, options: { owner: string; operator: string; openedAt: string; status?: string; unit?: string | null }): Promise<string> {
    const id = randomUUID();
    await seeUnits(scope);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, $8, $9)`, [id, scope.tenantId, scope.companyId, options.unit ?? null, terminalId, options.operator, options.status ?? 'aberto', options.openedAt, options.owner]);
    return id;
  }

  async function insertOffline(scope: EstoqueScope, terminalId: string, shiftId: string, state: string, options: { resolved?: boolean; unit?: string | null } = {}): Promise<void> {
    await seeUnits(scope);
    // Recusada não tem venda e traz o motivo; as outras apontam a venda do PDV que nasceu (regra `pos_offline_sales_outcome_check`).
    let saleId: string | null = null;
    if (state !== 'recusada') {
      saleId = randomUUID();
      await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents)
        VALUES ($1, $2, $3, $4, $5, $6, 0, 10, 10, 'concluida', 0, 1000, 1000)`, [saleId, scope.tenantId, scope.companyId, options.unit ?? null, shiftId, terminalId]);
    }
    await admin.query(`INSERT INTO public.pos_offline_sales (tenant_id, company_id, business_unit_id, device_id, client_sale_id, terminal_id, register_id, sale_id, fingerprint, sold_at, state,
        reason_code, resolved_at, resolved_by, resolution, payload, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10, $11, $12, $13, $14, '{}'::jsonb, 'teste:h3', 'teste:h3')`,
    [scope.tenantId, scope.companyId, options.unit ?? null, randomUUID(), randomUUID(), terminalId, shiftId, saleId, (randomUUID() + randomUUID()).replace(/-/gu, '').slice(0, 64), state,
      state === 'recusada' ? 'POS_OFFLINE_PRECO_DIVERGENTE' : null, options.resolved ? new Date().toISOString() : null, options.resolved ? 'teste:h3' : null, options.resolved ? 'baixada' : null]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'f5h3', 2);
    A = created.scopes[0]!;
    B = created.scopes[1]!;
    ids.u1 = await createBusinessUnit(admin, A, `H3U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.u2 = await createBusinessUnit(admin, A, `H3U2${randomUUID().slice(0, 4).toUpperCase()}`);
  });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('missões: os quatro fatos da F5 começam falsos e viram verdadeiros só na empresa que fez a coisa (A × B)', async () => {
    const facts = async (scope: EstoqueScope) => (await new PostgresMissionsRepository(database).loadContext({ ...scope, businessUnitIds: [] })).facts;
    const empty = await facts(A);
    expect(empty).toMatchObject({ hasStockSetup: false, hasPurchaseEntry: false, hasShift: false, hasServiceOrder: false });

    // Saldo: o depósito e a entrada passam pelo razão (único que grava saldo).
    ids.locA = '';
    await adminCompanyScope(admin, A);
    ids.locA = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
      VALUES ($1, $2, 'PRINCIPAL', 'Depósito principal SINTETICO', true, 'teste:h3') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    ids.locU1 = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, 'LOJA1', 'Depósito da unidade 1 SINTETICO', 'teste:h3') RETURNING id::text AS id`, [A.tenantId, A.companyId, ids.u1])).rows[0]!.id;
    ids.farinha = await createCatalogProduct(admin, A, { name: 'Farinha' });
    ids.servico = await createCatalogProduct(admin, A, { name: 'Corte', type: 'servico' });
    ids.vazio = await createCatalogProduct(admin, A, { name: 'Pedra' });
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-19' });
    const post = (location: string, qtyMilli: number) => inScope(A, (tx) => ledger.post(tx, A, 'teste', [{
      kind: 'opening_balance', productId: ids.farinha!, locationId: location, lotId: null, qtyMilli, valueCents: qtyMilli,
      origin: { kind: 'estoque_manual', id: `h3-${randomUUID()}` }, effectKey: `teste-h3:${randomUUID()}`, reason: 'Saldo inicial SINTETICO',
    }]));
    await post(ids.locA!, 3_000);
    await post(ids.locU1!, 12_500);
    expect((await facts(A)).hasStockSetup).toBe(true);
    expect((await facts(B)).hasStockSetup).toBe(false);

    // Recebimento confirmado.
    const supplier = await insertParty(A, 'Distribuidora Joia SINTETICO');
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.purchase_receipts (tenant_id, company_id, supplier_party_id, location_id, idempotency_key, request_fingerprint, created_by, status, confirmed_at, confirmed_by, confirm_idempotency_key, confirm_fingerprint)
      VALUES ($1, $2, $3, $4, $5, $6, 'teste:h3', 'confirmado', now(), 'teste:h3', $7, $6)`,
    [A.tenantId, A.companyId, supplier, ids.locA, `h3-${randomUUID()}`, 'f'.repeat(64), `h3c-${randomUUID()}`]);
    // Turno.
    ids.termA = await insertTerminal(A, 'T0');
    await insertShift(A, ids.termA, { owner: 'u-caixa', operator: 'Ana SINTETICO', openedAt: hoursAgo(1), status: 'fechado' });
    // OS.
    ids.maria = await insertParty(A, 'Maria Souza SINTETICO');
    await insertServiceOrder(A, ids.maria, { technician: 'u-tecnico' });

    const after = await facts(A);
    expect(after).toMatchObject({ hasStockSetup: true, hasPurchaseEntry: true, hasShift: true, hasServiceOrder: true });
    expect(await facts(B)).toMatchObject({ hasStockSetup: false, hasPurchaseEntry: false, hasShift: false, hasServiceOrder: false });
    // E as missões do ramo misto na F5 ficam todas feitas.
    const done = computeMissions({ branch: 'misto', facts: after, dismissed: [] }, { phase: 'F5' }).missions.filter((mission) => ['primeiro_deposito', 'primeira_entrada_compra', 'primeiro_turno_caixa', 'primeira_os'].includes(mission.id));
    expect(done.map((mission) => mission.status)).toEqual(['feita', 'feita', 'feita', 'feita']);
  });

  const serviceOrderPort = (grants: AccessGrant[], isOwner = false): SearchAccessPort => ({ effectiveFor: async () => access(grants, isOwner) });
  // FIX-O15A (R4-M-01): o repositório do Postgres também é a porta das contagens cegas (como o plugin liga).
  const search = (port: SearchAccessPort, scope: EstoqueScope, actorId: string, query: string, types: Array<'service_order' | 'product'>, businessUnitIds: string[] = []) => {
    const repository = new PostgresSearchRepository(database);
    return new SearchService({ repository, access: port, phase: 'F5', blindCounts: repository }).search({ tenantId: scope.tenantId, companyId: scope.companyId, actorId, query, types, businessUnitIds });
  };

  it('busca da OS: por número e por cliente; dono vê todas as unidades; unidade por lista (vazia = só sem unidade); técnico "só os seus"; B isolada', async () => {
    const maria = ids.maria!;
    const bruna = await insertParty(A, 'Bruna Lima SINTETICO');
    const anon = await insertParty(A, 'Cliente Sigiloso SINTETICO', { anonymized: true });
    await adminCompanyScope(admin, A);
    await admin.query('UPDATE public.parties SET trade_name = $2 WHERE id = $1', [anon, 'Nome Fantasia Antigo']);
    const os1 = (await admin.query<{ id: string }>("SELECT id::text AS id FROM public.service_orders WHERE tenant_id = $1 AND company_id = $2 AND number = 'OS-000001'", [A.tenantId, A.companyId])).rows[0]!.id;
    const os2 = await insertServiceOrder(A, maria, { technician: 'u-outro', vendor: 'u-tecnico', unit: ids.u1!, status: 'em_execucao' });
    const os3 = await insertServiceOrder(A, bruna, { technician: 'u-outro', unit: ids.u2!, status: 'aguardando_aceite' });
    const os4 = await insertServiceOrder(A, anon, { technician: 'u-outro' });
    const clientB = await insertParty(B, 'Maria Souza SINTETICO');
    await insertServiceOrder(B, clientB, { technician: 'u-tecnico' });

    const everyone = serviceOrderPort([{ resource: 'service_orders', actions: ['view'], ownOnly: false }]);
    const byCustomer = (await search(everyone, A, 'u-gerente', 'maria souza', ['service_order'], [ids.u1!, ids.u2!])).results;
    expect(byCustomer.map((result) => result.id).sort()).toEqual([os1, os2].sort());
    expect(byCustomer.find((result) => result.id === os2)).toMatchObject({ title: 'Ordem de serviço OS-000002', subtitle: 'Maria Souza SINTETICO · Em execução', href: `/dashboard/ordens-de-servico?registro=${os2}` });

    // Por número, com e sem o hífen.
    expect((await search(everyone, A, 'u-gerente', 'OS-000003', ['service_order'], [ids.u1!, ids.u2!])).results.map((result) => result.id)).toEqual([os3]);
    expect((await search(everyone, A, 'u-gerente', 'os000003', ['service_order'], [ids.u1!, ids.u2!])).results.map((result) => result.id)).toEqual([os3]);

    // Unidade: o dono vê as duas; quem é da U1 não vê a da U2; sem unidade nenhuma só vê a sem unidade.
    const owner = serviceOrderPort([], true);
    expect((await search(owner, A, 'u-dono', 'bruna', ['service_order'], [])).results.map((result) => result.id)).toEqual([os3]);
    expect((await search(everyone, A, 'u-gerente', 'bruna', ['service_order'], [ids.u1!])).results).toEqual([]);
    expect((await search(everyone, A, 'u-gerente', 'maria souza', ['service_order'], [])).results.map((result) => result.id)).toEqual([os1]);

    // "Só os seus": técnico OU vendedor da OS.
    const own = serviceOrderPort([{ resource: 'service_orders', actions: ['view'], ownOnly: true }]);
    expect((await search(own, A, 'u-tecnico', 'maria souza', ['service_order'], [ids.u1!, ids.u2!])).results.map((result) => result.id).sort()).toEqual([os1, os2].sort());
    expect((await search(own, A, 'u-tecnico', 'bruna', ['service_order'], [ids.u1!, ids.u2!])).results).toEqual([]);

    // Cliente anonimizado: o nome fantasia antigo não acha a OS; o nome atual (anonimizado) acha.
    expect((await search(everyone, A, 'u-gerente', 'fantasia antigo', ['service_order'], [])).results).toEqual([]);
    expect((await search(everyone, A, 'u-gerente', 'OS-000004', ['service_order'], [])).results.map((result) => result.id)).toEqual([os4]);

    // A empresa B só vê as dela.
    const inB = (await search(everyone, B, 'u-gerente-b', 'maria souza', ['service_order'], [])).results;
    expect(inB).toHaveLength(1);
    expect(inB[0]!.id).not.toBe(os1);
  });

  it('busca do produto com saldo: soma em milésimos inteiros dos depósitos que a pessoa enxerga; serviço sem saldo; sem permissão, sem saldo', async () => {
    const catalog: AccessGrant = { resource: 'products', actions: ['view'], ownOnly: false };
    const stockAll: AccessGrant = { resource: 'inventory', actions: ['view'], ownOnly: false };
    const manager = serviceOrderPort([catalog, stockAll]);
    const subtitleOf = async (port: SearchAccessPort, actor: string, term: string, units: string[], scope: EstoqueScope = A) => (await search(port, scope, actor, term, ['product'], units)).results[0]?.subtitle;

    // 3,000 no depósito sem unidade e 12,500 no da unidade 1.
    expect(await subtitleOf(serviceOrderPort([], true), 'u-dono', 'farinha', [])).toMatch(/Saldo 15,500$/u);
    expect(await subtitleOf(manager, 'u-gerente', 'farinha', [ids.u1!])).toMatch(/Saldo 15,500$/u);
    expect(await subtitleOf(manager, 'u-gerente', 'farinha', [ids.u2!])).toMatch(/Saldo 3,000$/u);
    // Lista vazia = só os depósitos sem unidade (nunca "sem filtro").
    expect(await subtitleOf(manager, 'u-gerente', 'farinha', [])).toMatch(/Saldo 3,000$/u);
    // Produto sem movimento: zero real. Serviço: sem saldo.
    expect(await subtitleOf(manager, 'u-gerente', 'pedra', [])).toMatch(/Saldo 0,000$/u);
    expect(await subtitleOf(manager, 'u-gerente', 'corte', [])).toMatch(/Serviço$/u);
    // Sem ver o estoque da empresa inteira, o saldo nunca vem.
    expect(await subtitleOf(serviceOrderPort([catalog]), 'u-catalogo', 'farinha', [ids.u1!])).not.toMatch(/Saldo/u);
    expect(await subtitleOf(serviceOrderPort([catalog, { resource: 'inventory', actions: ['view'], ownOnly: true }]), 'u-so-seus', 'farinha', [ids.u1!])).not.toMatch(/Saldo/u);
    // A empresa B não vê o saldo (nem o produto) da A.
    expect(await subtitleOf(manager, 'u-gerente-b', 'farinha', [], B)).toBeUndefined();
  });

  it('visão do caixa: turnos abertos, há mais de 14 h e vendas offline pendentes; dono, unidade, "só os seus" e B isolada', async () => {
    const t1 = await insertTerminal(A, 'T1');
    const t2 = await insertTerminal(A, 'T2', ids.u1!);
    const t3 = await insertTerminal(A, 'T3');
    const t4 = await insertTerminal(A, 'T4');
    const s1 = await insertShift(A, t1, { owner: 'u-caixa', operator: 'Ana SINTETICO', openedAt: hoursAgo(20) });
    const s2 = await insertShift(A, t2, { owner: 'u-outro', operator: 'Beto SINTETICO', openedAt: hoursAgo(2), unit: ids.u1! });
    const s3 = await insertShift(A, t3, { owner: 'u-outro', operator: 'Carla SINTETICO', openedAt: hoursAgo(30), status: 'fechado' });
    const s4 = await insertShift(A, t4, { owner: 'u-outro', operator: 'Duda SINTETICO', openedAt: hoursAgo(15), status: 'fechando' });
    await insertOffline(A, t1, s1, 'pendencia_estoque');
    await insertOffline(A, t1, s1, 'recusada');
    await insertOffline(A, t1, s1, 'aceita');
    await insertOffline(A, t1, s1, 'pendencia_estoque', { resolved: true });
    await insertOffline(A, t2, s2, 'pendencia_estoque', { unit: ids.u1! });
    await insertOffline(A, t3, s3, 'recusada');
    const tB = await insertTerminal(B, 'TB');
    const sB = await insertShift(B, tB, { owner: 'u-caixa', operator: 'Bia SINTETICO', openedAt: hoursAgo(40) });
    await insertOffline(B, tB, sB, 'pendencia_estoque');

    const service = new PosOverviewService({ reader: new PostgresPosOverviewReader(database), now: () => NOW });
    // Dono (todas as unidades): 3 abertos (s1, s2, s4), 2 longos (s1 há 20 h, s4 há 15 h) e 4 pendências (s1 ×2, s2, s3).
    const owner = await service.overview({ ...A, businessUnitIds: [ids.u1!, ids.u2!] }, { ownerId: null });
    expect(owner.openShifts.count).toBe(3);
    expect(owner.openShifts.longOpen).toMatchObject({ thresholdHours: 14, count: 2 });
    expect(owner.openShifts.longOpen.items.map((item) => [item.id, item.operator, item.terminalName, item.hoursOpen])).toEqual([
      [s1, 'Ana SINTETICO', expect.stringContaining('Caixa T1'), 20], [s4, 'Duda SINTETICO', expect.stringContaining('Caixa T4'), 15],
    ]);
    expect(owner.offlinePending.count).toBe(4);
    // Unidade: sem a U1, o turno e a venda offline da U1 somem (lista vazia = só sem unidade).
    const noUnit = await service.overview({ ...A, businessUnitIds: [] }, { ownerId: null });
    expect(noUnit.openShifts.count).toBe(2);
    expect(noUnit.offlinePending.count).toBe(3);
    // "Só os seus": o operador vê só o turno que abriu e as vendas offline dele.
    const mine = await service.overview({ ...A, businessUnitIds: [ids.u1!, ids.u2!] }, { ownerId: 'u-caixa' });
    expect(mine.openShifts).toMatchObject({ count: 1, longOpen: { count: 1 } });
    expect(mine.offlinePending.count).toBe(2);
    expect(JSON.stringify(mine)).not.toContain('Beto');
    // A empresa B conta só o que é dela.
    const inB = await service.overview({ ...B, businessUnitIds: [] }, { ownerId: null });
    expect(inB.openShifts.count).toBe(1);
    expect(inB.offlinePending.count).toBe(1);
    // Empresa sem nada: zeros reais.
    const created = await createTenantWithCompanies(admin, 'f5h3-vazia', 1);
    const empty = await service.overview({ ...created.scopes[0]!, businessUnitIds: [] }, { ownerId: null });
    expect(empty).toMatchObject({ openShifts: { count: 0, longOpen: { count: 0, items: [] } }, offlinePending: { count: 0 } });
    // Só leitura: nada foi gravado pela visão (as linhas continuam as mesmas).
    const rows = await inScope(A, async (tx) => (await tx.execute(sql`SELECT pg_catalog.count(*)::text AS n FROM public.pos_cash_registers`)).rows[0] as { n: string }, [ids.u1!, ids.u2!]);
    expect(Number(rows.n)).toBe(5);
  });

  it('FIX-O9 D-02: "MAIS de 14 h" no Postgres — aberto há exatamente 14 h fica fora; há 14 h e 1 ms entra', async () => {
    const created = await createTenantWithCompanies(admin, 'f5h3-fronteira', 1);
    const scope = created.scopes[0]!;
    const exact = await insertShift(scope, await insertTerminal(scope, 'E14'), { owner: 'u-caixa', operator: 'Exata SINTETICO', openedAt: hoursAgo(14) });
    const over = await insertShift(scope, await insertTerminal(scope, 'P14'), { owner: 'u-caixa', operator: 'Passou SINTETICO', openedAt: new Date(NOW.getTime() - 14 * 3_600_000 - 1).toISOString() });
    const overview = await new PosOverviewService({ reader: new PostgresPosOverviewReader(database), now: () => NOW }).overview({ ...scope, businessUnitIds: [] }, { ownerId: null });
    expect(overview.openShifts.count).toBe(2);
    expect(overview.openShifts.longOpen.count).toBe(1);
    expect(overview.openShifts.longOpen.items.map((item) => [item.id, item.hoursOpen])).toEqual([[over, 14]]);
    expect(overview.openShifts.longOpen.items.map((item) => item.id)).not.toContain(exact);
  });
});
