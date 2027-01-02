import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { PrivacySubjectsService, drizzlePrivacySubjectsStore } from '../api/src/privacy/subject-requests/index.js';
import { PosOverviewService, PostgresPosOverviewReader } from '../api/src/pos/overview/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real: a aprovação da venda feita sem internet fica gravada na própria linha, é decidida uma vez só, por quem
 * não vendeu nem enviou, e isso vale também para quem escreve direto na tabela. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('SEG-13: aprovação da venda sem internet no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let terminalId = '';
  let shiftId = '';
  let productId = '';
  let deviceId = '';

  const ctx = (actorId: string, scope: EstoqueScope = A, extra: Partial<SaleV2ActorContext> = {}): SaleV2ActorContext => ({
    scope: { ...scope, businessUnitIds: [] }, actorId, ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined, ...extra,
  });
  /** Quem aprova vendas da empresa inteira. */
  const approver = (actorId: string, scope: EstoqueScope = A) => ctx(actorId, scope, { canApproveCompanySales: true });
  /** Sem saldo no estoque: a venda também tem pendência de estoque, que é resolvida à parte. */
  const send = (unitPriceCents: number, clientSaleId: string = randomUUID(), soldAt = new Date().toISOString(), clientId?: string) => sync.submit(ctx('caixa-1'), deviceId, {
    deviceId, clientSaleId, terminalId, shiftId, items: [{ productId, qtyMilli: 1000, unitPriceCents, discountCents: 0 }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: unitPriceCents }], changeCents: 0, offline: { soldAt }, ...(clientId ? { clientId } : {}),
  });
  const write = async (id: string, set: string) => {
    await database.withTenantScope({ ...A, businessUnitIds: [] }, async (tx) => {
      const { sql } = await import('drizzle-orm');
      await tx.execute(sql`${sql.raw(`UPDATE public.pos_offline_sales SET ${set}`)} WHERE id = ${id}::uuid`);
    });
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    const created = await createTenantWithCompanies(admin, 'seg13b', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    productId = await createCatalogProduct(admin, A, { name: 'Caneta', salePrice: '100.00', costPrice: '10.00' });
    terminalId = randomUUID();
    deviceId = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal SINTETICO', $4, 'teste', 'teste')`, [terminalId, A.tenantId, A.companyId, terminalId.slice(0, 6).toUpperCase()]);
    await admin.query("INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste')", [A.tenantId, A.companyId]);
    await admin.query('INSERT INTO public.sales_settings (tenant_id, company_id, max_discount_bp) VALUES ($1, $2, 1000)', [A.tenantId, A.companyId]);
    shiftId = (await new ShiftService(postgresShiftBackend(database)).open({ scope: { ...A, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' },
      { terminalId, initialAmountCents: 0, operator: 'Operador SINTETICO' }, `abrir-${randomUUID()}`)).shift.id;
    await sync.registerDevice(ctx('caixa-1'), { deviceId, terminalId });
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await adminCompanyScope(admin, A).catch(() => undefined);
      await admin.query('DELETE FROM public.sales_settings WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('entra, fica gravada como pendente só para a própria empresa e é decidida uma vez, por outra pessoa', async () => {
    const pending = await send(1);
    expect(pending).toMatchObject({ approval: { state: 'pendente', diffCents: 9_999 } });
    expect(await send(9_000)).toMatchObject({ approval: null });
    const list = async (scope: EstoqueScope) => (await sync.listOfflineSales(ctx('dono-1', scope), { approval: 'pendente' })).items;
    expect(await list(A)).toMatchObject([{ id: pending.offlineSaleId, operatorName: 'Operador SINTETICO', deviceId, approval: { diffCents: 9_999 } }]);
    expect(await list(B)).toEqual([]);
    await expect(sync.decideApproval(approver('dono-1', B), pending.offlineSaleId, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'POS_OFFLINE_SALE_NOT_FOUND' });
    await expect(sync.decideApproval(ctx('dono-1'), pending.offlineSaleId, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
    await expect(sync.decideApproval(approver('caixa-1'), pending.offlineSaleId, { kind: 'aprovar' })).rejects.toMatchObject({ code: 'POS_OFFLINE_APPROVAL_OTHER_PERSON' });
    const both = await Promise.allSettled([
      sync.decideApproval(approver('dono-1'), pending.offlineSaleId, { kind: 'aprovar' }),
      sync.decideApproval(approver('dono-2'), pending.offlineSaleId, { kind: 'contestar', reason: 'Preço fora da tabela SINTETICO' }),
    ]);
    expect(both.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await list(A)).toEqual([]);
  });

  it('o mesmo envio repetido ao mesmo tempo grava uma venda só; quem não foi atendido na hora recebe o aviso de mandar de novo', async () => {
    const clientSaleId = randomUUID();
    const soldAt = new Date().toISOString();
    const settled = await Promise.allSettled(Array.from({ length: 6 }, () => send(9_000, clientSaleId, soldAt)));
    const answers = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value.saleId] : []));
    // O banco de teste tem menos conexões do que envios.
    for (const result of settled) if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'POS_SALE_CONCURRENT_UPDATE', statusCode: 409 });
    answers.push((await send(9_000, clientSaleId, soldAt)).saleId);
    expect(new Set(answers).size).toBe(1);
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.pos_offline_sales WHERE client_sale_id = $1', [clientSaleId])).rows).toEqual([{ n: 1 }]);
  });

  it('a venda não entra já decidida, nem escrevendo direto na tabela', async () => {
    const { offlineSaleId: id } = await send(1);
    const { sql } = await import('drizzle-orm');
    const copy = (decision: Record<string, unknown>) => database.withTenantScope({ ...A, businessUnitIds: [] }, (tx) => tx.execute(sql`
      INSERT INTO public.pos_offline_sales SELECT (pg_catalog.jsonb_populate_record(o, ${JSON.stringify({ id: randomUUID(), client_sale_id: randomUUID(), ...decision })}::jsonb)).* FROM public.pos_offline_sales AS o WHERE o.id = ${id}::uuid`));
    await expect(copy({ approval_state: 'aprovada', approval_decided_at: new Date().toISOString(), approval_decided_by: 'dono-9' })).rejects.toMatchObject({ cause: { message: expect.stringContaining('row-level security') } });
  });

  it('a anonimização do titular troca os dados dele no motivo da decisão; a decisão, a venda e o motivo das outras vendas ficam', async () => {
    const party = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, active, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Marina Alves', '(11) 98877-6655', true, 'dona', 'dona', 'dona')`, [party, A.tenantId, A.companyId]);
    const reason = 'Marina Alves (11 98877-6655) disse que o preço era outro';
    const [hers, other] = [await send(1, randomUUID(), new Date().toISOString(), party), await send(1)];
    for (const { offlineSaleId } of [hers, other]) await sync.decideApproval(approver('dono-1'), offlineSaleId, { kind: 'contestar', reason });
    const read = async (id: string) => { await adminCompanyScope(admin, A); return (await admin.query('SELECT approval_state, approval_note, approval_decided_by, sale_id::text, payload FROM public.pos_offline_sales WHERE id = $1', [id])).rows[0]; };
    const [before, untouched] = [await read(hers.offlineSaleId), await read(other.offlineSaleId)];
    const service = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(database) as never);
    const context = { scope: { tenantId: A.tenantId, companyId: A.companyId }, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    const { request } = await service.open(context, { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: party });
    const done = await service.anonymize(context, party, { requestId: request.id, confirm: true });
    expect(done.cleared.pos).toMatchObject({ approvalNotesRedacted: 1 });
    const after = await read(hers.offlineSaleId);
    expect(after.approval_note).not.toMatch(/marina|alves|98877/iu);
    expect(after.approval_note).toContain('disse que o preço era outro');
    expect({ ...after, approval_note: null }).toEqual({ ...before, approval_note: null });
    expect(await read(other.offlineSaleId)).toEqual(untouched);
  });

  it('o banco recusa decisão de quem vendeu, segunda decisão e mudança da diferença; a pendência de estoque segue à parte', async () => {
    const { offlineSaleId: id } = await send(1);
    const decide = (actor: string, state = 'aprovada') => write(id, `approval_state = '${state}', approval_decided_at = now(), approval_decided_by = '${actor}'`);
    const refused = (reason: string) => ({ cause: { message: expect.stringContaining(reason) } });
    await expect(decide('caixa-1')).rejects.toMatchObject(refused('POS_OFFLINE_APPROVAL_OTHER_PERSON'));
    // A diferença nem está nas colunas que a aplicação pode mudar.
    await expect(write(id, 'approval_diff_cents = 0')).rejects.toMatchObject(refused('permission denied for table pos_offline_sales'));
    await expect(write(id, 'approval_state = NULL')).rejects.toMatchObject(refused('POS_OFFLINE_APPROVAL_TRANSITION_INVALID'));
    // Contestar sem motivo.
    await expect(decide('dono-1', 'contestada')).rejects.toMatchObject(refused('pos_offline_sales_approval_check'));
    // A pendência de estoque resolvida antes não impede a decisão da alçada.
    await write(id, "resolved_at = now(), resolved_by = 'dono-1', resolution = 'baixada', state = 'aceita'");
    await decide('dono-1');
    await expect(decide('dono-2')).rejects.toMatchObject(refused('POS_OFFLINE_APPROVAL_TRANSITION_INVALID'));
    await expect(write(id, "state = 'recusada'")).rejects.toMatchObject(refused('POS_OFFLINE_SALE_TRANSITION_INVALID'));
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT state, resolution, approval_state, approval_diff_cents::int AS diff, approval_decided_by FROM public.pos_offline_sales WHERE id = $1', [id])).rows)
      .toEqual([{ state: 'aceita', resolution: 'baixada', approval_state: 'aprovada', diff: 9_999, approval_decided_by: 'dono-1' }]);
  });

  it('venda fora do normal entra igual, com o motivo gravado, e só quem aprova vendas daquela empresa a vê na lista e na contagem', async () => {
    const overview = new PosOverviewService({ reader: new PostgresPosOverviewReader(database) });
    const count = async (scope: EstoqueScope, approvals: boolean) => (await overview.overview({ ...scope, businessUnitIds: [] }, { ownerId: null, approvals })).offlineUnusual?.count;
    const before = await count(A, true);
    expect(before).toBeTypeOf('number');
    await send(9_000);
    expect(await count(A, true)).toBe(before);
    const high = await send(600_000);
    expect(high.saleId).toEqual(expect.any(String));
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.pos_devices SET last_heartbeat_at = now() - interval '6 days' WHERE tenant_id = $1", [A.tenantId]);
    const idle = await send(9_000);
    const list = async (scope: EstoqueScope) => (await sync.listOfflineSales(approver('dono-1', scope), { unusual: true })).items;
    const mine = await list(A);
    const reasons = (id: string) => mine.find((item) => item.id === id)?.conflicts.find((conflict) => conflict.kind === 'fora_do_normal')?.reasons;
    expect(reasons(high.offlineSaleId)).toEqual(['valor_alto']);
    expect(reasons(idle.offlineSaleId)).toEqual(['aparelho_parado']);
    expect(await list(B)).toEqual([]);
    expect([await count(A, true), await count(A, false), await count(B, true)]).toEqual([before! + 2, undefined, 0]);
    await expect(sync.listOfflineSales(ctx('caixa-1'), { unusual: true })).rejects.toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
  });

  it('no dia que foge do costume o banco deixa a conferir as vendas que já tinham entrado, menos a do dono no próprio turno', async () => {
    const own = await sync.submit(ctx('caixa-1', A, { isOwner: true }), deviceId, {
      deviceId, clientSaleId: randomUUID(), terminalId, shiftId, items: [{ productId, qtyMilli: 1000, unitPriceCents: 10_000, discountCents: 0 }], discountCents: 0,
      payments: [{ method: 'dinheiro', amountCents: 10_000 }], changeCents: 0, offline: { soldAt: new Date().toISOString() },
    });
    const sent: string[] = [];
    for (let n = 0; n < 6; n += 1) sent.push((await send(499_900)).offlineSaleId);
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ id: string; approval_state: string | null; approval_diff_cents: string | null }>(
      'SELECT id::text, approval_state, approval_diff_cents::text FROM public.pos_offline_sales WHERE device_id = $1 AND sale_id IS NOT NULL', [deviceId]);
    expect(rows.filter((row) => row.approval_state === null).map((row) => row.id)).toEqual([own.offlineSaleId]);
    for (const id of sent) expect(rows.find((row) => row.id === id)).toMatchObject({ approval_state: 'pendente', approval_diff_cents: '0' });
    // Direto na tabela: só a passagem para a conferência, sem decisão junto e sem voltar atrás.
    await expect(write(own.offlineSaleId, "approval_state = 'aprovada', approval_decided_at = now(), approval_decided_by = 'dono-9'")).rejects.toMatchObject({ cause: { message: expect.stringContaining('POS_OFFLINE_APPROVAL_TRANSITION_INVALID') } });
    await expect(write(sent[0]!, 'approval_state = NULL')).rejects.toMatchObject({ cause: { message: expect.stringContaining('POS_OFFLINE_APPROVAL_TRANSITION_INVALID') } });
    await sync.decideApproval(approver('dono-1'), sent[0]!, { kind: 'aprovar' });
  });
});
