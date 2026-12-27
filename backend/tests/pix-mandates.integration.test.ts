import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { businessToday } from '../shared/src/finance.js';
import { isValidBrCode } from '../shared/src/pix.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { chargePublicToken, chargeTokenHash } from '../api/src/payments/charges/public-charge.js';
import { DrizzlePaymentWebhookRepository } from '../api/src/payments/webhooks/unapplied-payments.repository.js';
import { addDays, DrizzlePixMandatesRepository, MandateChargesScheduler, mandateChargeId, PixMandatesService } from '../api/src/payments/mandates/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { createPixProvider } from '../api/src/payments/pix-bcb/index.js';
import { startPixBcbSimulator, type PixBcbSimulator } from '../scripts/simuladores/pix-bcb-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { Server } from 'node:http';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { NewCharge } from '../api/src/payments/charges/charges.repository.js';
import type { MandateContext } from '../api/src/payments/mandates/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { PixBcbAdapter } from '../api/src/payments/pix-bcb/index.js';
import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';

/*
 * F3-E6 no Postgres real (migração 20261203001300_f3_pix_automatico.sql), banco descartável dz23_f3_e6, como
 * dz23_app, com o adaptador do Pix (E2) falando HTTP de verdade com o SIMULADOR local do PSP:
 *   - 'pix_automatico' vale como forma do contrato e da parcela da venda; outra forma qualquer, não;
 *   - pedido → recorrência no PSP com BR Code válido; o id do PSP gravado; o webhook de autorização (formato
 *     do PSP, lido pelo adaptador) acha a empresa pelo SECURITY DEFINER e ativa o mandato (porta da E5);
 *   - rotina: só a parcela da janela (hoje + 2 a hoje + 10) vira cobrança `pix_automatico` agendada no PSP,
 *     uma vez (duas rodadas → uma cobrança, uma no PSP); a de amanhã vira aviso; o pagamento simulado gera
 *     `charge.paid` com o txid que acha a cobrança gravada (o que a E5 usa para dar baixa);
 *   - guarda: pedido imutável, id do PSP gravado uma vez, transições; avisos só inserção; app sem DELETE;
 *   - empresa B (e C, do MESMO inquilino da A) não lê nem pendura nada no contrato da A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope; c: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
  c: { tenantId: tenants.a, companyId: randomUUID() },
};
type PgError = { code?: string; message?: string; hint?: string };
const SECRET = 'segredo-de-teste-da-e6-com-32-bytes!!';

describeWithDatabase('F3-E6: Pix Automático no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let simulator: PixBcbSimulator;
  let adapter: PixBcbAdapter;
  let hookServer: Server;
  const hooks: Array<{ path: string; body: Buffer }> = [];
  let service: PixMandatesService<DatabaseTransaction>;
  let scheduler: MandateChargesScheduler<DatabaseTransaction>;
  const contract = randomUUID();
  const sale = randomUUID();
  const party = randomUUID();
  const partyB = randomUUID();
  const installments: string[] = [];
  const today = businessToday(new Date());

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });
  const context = (actorId = 'user-dono'): MandateContext => ({ actorId, audit: async () => undefined, authorize: () => undefined });
  const asApp = <T>(scope: FinanceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const pgFailure = (promise: Promise<unknown>) => promise.then(() => ({} as PgError), (error: unknown) => {
    let current = error as PgError & { cause?: unknown };
    for (let depth = 0; depth < 5 && current && !current.code; depth += 1) current = current.cause as PgError & { cause?: unknown };
    return current ?? {};
  });
  const events = (path: string): PaymentWebhookEvent[] => hooks.filter((hook) => hook.path === path).flatMap((hook) => adapter.verifyWebhook(hook.body, {}));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-E6', 'active')", [tenantId, `tenant-f3e6-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa Pix Automático', 'active')",
        [scope.companyId, scope.tenantId, `company-f3e6-${scope.companyId}`]);
    }
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Souza Lima', 'cpf', '52998224725', 'maria@cliente.test', 'user-dono', 'teste-e6', 'teste-e6')`,
    [party, scopes.a.tenantId, scopes.a.companyId]);
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente da B', 'cpf', '11144477735', 'user-b', 'teste-e6', 'teste-e6')`, [partyB, scopes.b.tenantId, scopes.b.companyId]);
    // Contrato da A: rascunho → ativo (pela guarda de estado da F2), cobrado por Pix Automático.
    await admin.query(`INSERT INTO sales_contracts (id, tenant_id, company_id, number, party_id, start_date, billing_day, owner_id, payment_method, created_by, updated_by)
      VALUES ($1, $2, $3, 4201, $4, $5, 10, 'user-dono', 'pix_automatico', 'teste-e6', 'teste-e6')`, [contract, scopes.a.tenantId, scopes.a.companyId, party, today]);
    await admin.query("UPDATE sales_contracts SET status = 'ativo', activated_at = now() WHERE id = $1", [contract]);
    const item = randomUUID();
    await admin.query(`INSERT INTO catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'servico', 'Mensalidade E6', $4, 900.00, 'user-dono')`,
      [item, scopes.a.tenantId, scopes.a.companyId, `SKU-E6-${randomUUID()}`]);
    await admin.query('BEGIN');
    await admin.query(`INSERT INTO sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, owner_id, contract_id, origin, created_by, updated_by)
      VALUES ($1, $2, $3, 'venda', 940001, 'confirmada', $4, $5, 900.00, 900.00, 'user-dono', $6, 'contrato', 'teste-e6', 'teste-e6')`,
    [sale, scopes.a.tenantId, scopes.a.companyId, party, today, contract]);
    await admin.query(`INSERT INTO sales_document_items (tenant_id, company_id, document_id, position, item_id, description, quantity, unit_price, line_total)
      VALUES ($1, $2, $3, 1, $4, 'Mensalidade E6', 1, 900.00, 900.00)`, [scopes.a.tenantId, scopes.a.companyId, sale, item]);
    await admin.query(`INSERT INTO sales_document_installments (tenant_id, company_id, document_id, number, due_date, amount, method)
      VALUES ($1, $2, $3, 1, $4, 900.00, 'pix_automatico')`, [scopes.a.tenantId, scopes.a.companyId, sale, addDays(today, 9)]);
    await admin.query('COMMIT');
    // Título do contrato no razão: parcelas a 9, 15 e 1 dia.
    const fx = await ledgerFixture(harness(), scopes.a);
    const draft = titleDraft(fx, { partyId: party, origin: 'contrato', originRef: sale, description: 'Contrato nº 4201', parts: [30_000, 30_000, 30_000],
      dueDates: [addDays(today, 9), addDays(today, 15), addDays(today, 1)], ownerId: 'user-dono' });
    await asApp(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    installments.push(...draft.installments.map((item) => item.id));

    simulator = await startPixBcbSimulator();
    hookServer = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        hooks.push({ path: request.url ?? '', body: Buffer.concat(chunks) });
        response.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const address = hookServer.address() as { port: number };
    const env = { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'simulador' as const, PIX_SIMULATOR_URL: simulator.url,
      PAYMENT_BOLETO_PROVIDER: 'none' as const, PAYMENT_CARD_PROVIDER: 'none' as const };
    adapter = createPixProvider(env, null);
    await adapter.configureWebhooks(`http://127.0.0.1:${address.port}/hook`);
    const router = createPaymentProviderRouter({ env, connections: NO_PAYMENT_CONNECTIONS });
    const repository = new DrizzlePixMandatesRepository(database);
    service = new PixMandatesService<DatabaseTransaction>({
      backend: { repository, owners: repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router, simulated: true, systemAudit: async () => undefined,
    });
    scheduler = new MandateChargesScheduler<DatabaseTransaction>({
      mandates: repository, charges: new DrizzleChargesRepository(database), transaction: (scope, work) => database.withTenantScope(scope, work),
      router, tokenSecret: SECRET, simulated: true, audit: async () => undefined, now: () => new Date(),
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    await adapter?.close().catch(() => undefined);
    await new Promise<void>((resolve) => (hookServer ? hookServer.close(() => resolve()) : resolve()));
    const ids = Object.values(tenants);
    await admin.query('BEGIN');
    try {
      const tables = ['fin_pix_mandate_notices', 'fin_pix_mandates', 'outside_sends', 'fin_charges', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items',
        'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations',
        'sales_document_installments', 'sales_document_items', 'sales_documents', 'sales_contracts'];
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    for (const table of ['catalog_items', 'parties']) {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
    }
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [ids]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [ids]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it("'pix_automatico' vale como forma do contrato e da parcela da venda; forma desconhecida é recusada", async () => {
    const contracts = await admin.query('SELECT payment_method FROM sales_contracts WHERE id = $1', [contract]);
    expect(contracts.rows[0].payment_method).toBe('pix_automatico');
    const wrong = await pgFailure(admin.query("UPDATE sales_contracts SET payment_method = 'pix_magico' WHERE id = $1", [contract]));
    expect(wrong.code).toBe('23514');
    // A parcela da venda confirmada foi gravada com 'pix_automatico' no beforeAll (venda confirmada não muda: a guarda da F2 recusa UPDATE).
    const installment = await admin.query('SELECT method FROM sales_document_installments WHERE document_id = $1', [sale]);
    expect(installment.rows).toEqual([{ method: 'pix_automatico' }]);
    const check = await admin.query(`SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname = 'sales_document_installments_method_check'`);
    expect(check.rows[0]).toMatchObject({ convalidated: true, def: expect.stringContaining("'pix_automatico'") });
    expect(check.rows[0].def).not.toContain('pix_magico');
  });

  it('pedido → BR Code válido no PSP; autorização (webhook do PSP lido pelo adaptador) acha a empresa e ativa o mandato', async () => {
    const { mandate } = await service.request(context(), scopes.a, { contractId: contract, maxAmountCents: 40_000, idempotencyKey: 'mandato-int-0001' });
    expect(mandate.status).toBe('aguardando_autorizacao');
    expect(isValidBrCode(mandate.authorizationPayload!)).toBe(true);
    const row = await admin.query('SELECT provider, provider_mandate_id, status FROM fin_pix_mandates WHERE id = $1', [mandate.id]);
    const idRec = row.rows[0].provider_mandate_id as string;
    expect(row.rows[0]).toMatchObject({ provider: 'pix_bcb', status: 'aguardando_autorizacao' });
    // Repetir a chave: o mesmo, sem nova recorrência no PSP.
    const recsBefore = simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v2/rec').length;
    expect((await service.request(context(), scopes.a, { contractId: contract, maxAmountCents: 40_000, idempotencyKey: 'mandato-int-0001' })).mandate.id).toBe(mandate.id);
    expect(simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v2/rec').length).toBe(recsBefore);

    await simulator.authorizeMandate(idRec);
    const [authorized] = events('/hook/rec');
    expect(authorized).toMatchObject({ type: 'mandate.authorized', providerMandateId: idRec });
    // A E5 faz isto: dono pelo SECURITY DEFINER (como dz23_app, sem sessão) e aplica na transação da empresa.
    const owner = await service.ownerOf('pix_bcb', idRec);
    expect(owner).toEqual(scopes.a);
    await asApp(owner!, (tx) => service.apply(tx, owner!, authorized!));
    const after = await admin.query('SELECT status, authorized_at FROM fin_pix_mandates WHERE id = $1', [mandate.id]);
    expect(after.rows[0].status).toBe('ativa');
    expect(after.rows[0].authorized_at).not.toBeNull();
  });

  it('rotina: só a parcela da janela vira cobrança agendada, uma vez; a de amanhã vira aviso; o pagamento gera charge.paid que acha a cobrança', async () => {
    const [nine, fifteen, one] = installments as [string, string, string];
    const first = await scheduler.run(scopes.a);
    const second = await scheduler.run(scopes.a);
    expect(first).toMatchObject({ scheduled: 1, failed: 0, notices: 1 });
    expect(second).toMatchObject({ scheduled: 0, failed: 0, notices: 0 });
    const charges = await admin.query('SELECT id, installment_id, kind, provider, status, provider_charge_id, due_date::text AS due_date, amount_cents::text AS amount_cents FROM fin_charges WHERE tenant_id = $1', [tenants.a]);
    expect(charges.rows).toEqual([expect.objectContaining({ id: mandateChargeId(nine), installment_id: nine, kind: 'pix_automatico', provider: 'pix_bcb', status: 'ativa',
      due_date: addDays(today, 9), amount_cents: '30000' })]);
    expect(charges.rows.some((charge) => charge.installment_id === fifteen)).toBe(false);
    expect(simulator.requests.filter((request) => request.method === 'PUT' && request.path.startsWith('/v2/cobr/')).length).toBe(1);
    const notices = await admin.query('SELECT installment_id, code FROM fin_pix_mandate_notices WHERE tenant_id = $1', [tenants.a]);
    expect(notices.rows).toEqual([{ installment_id: one, code: 'fora_da_janela' }]);

    const txid = charges.rows[0].provider_charge_id as string;
    await simulator.pay(txid);
    const paid = events('/hook/cobr').find((event) => event.type === 'charge.paid');
    expect(paid).toMatchObject({ type: 'charge.paid', providerChargeId: txid, paidCents: 30_000 });
    // A E5 acha a cobrança por (provedor lógico, id do provedor) na empresa dona.
    const found = await asApp(scopes.a, (tx) => tx.execute(sql`SELECT id FROM public.fin_charges WHERE provider = 'pix_bcb' AND provider_charge_id = ${txid}`));
    expect(found.rows).toEqual([{ id: mandateChargeId(nine) }]);
  });

  it('guarda: pedido imutável, id do PSP gravado uma vez, transição proibida; avisos só inserção; app sem DELETE', async () => {
    const mandate = (await admin.query('SELECT id FROM fin_pix_mandates WHERE contract_id = $1', [contract])).rows[0].id as string;
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`UPDATE public.fin_pix_mandates SET max_amount_cents = 1 WHERE id = ${mandate}::uuid`)))).code).toBe('42501');
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`UPDATE public.fin_pix_mandates SET provider_mandate_id = 'RRoutro1234' WHERE id = ${mandate}::uuid`)))).code).toBe('42501');
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`UPDATE public.fin_pix_mandates SET status = 'aguardando_autorizacao' WHERE id = ${mandate}::uuid`)))).code).toBe('23514');
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`DELETE FROM public.fin_pix_mandates WHERE id = ${mandate}::uuid`)))).code).toBe('42501');
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`UPDATE public.fin_pix_mandate_notices SET message = 'x'`)))).code).toBe('42501');
    expect((await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`DELETE FROM public.fin_pix_mandate_notices`)))).code).toBe('42501');
    // Nem o dono da tabela apaga aviso.
    expect((await pgFailure(admin.query('DELETE FROM fin_pix_mandate_notices WHERE tenant_id = $1', [tenants.a]))).code).toBe('42501');
  });

  it('empresa B e empresa C (mesmo inquilino da A) não leem nem penduram mandato no contrato da A', async () => {
    for (const scope of [scopes.b, scopes.c]) {
      const read = await asApp(scope, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM public.fin_pix_mandates`));
      expect(read.rows[0]).toEqual({ n: 0 });
      const notices = await asApp(scope, (tx) => tx.execute(sql`SELECT count(*)::int AS n FROM public.fin_pix_mandate_notices`));
      expect(notices.rows[0]).toEqual({ n: 0 });
      // O serviço também não acha o contrato da A.
      await expect(service.request(context(), scope, { contractId: contract, idempotencyKey: 'mandato-int-0009' })).rejects.toMatchObject({ code: 'PIX_MANDATE_CONTRACT_NOT_FOUND' });
    }
    // INSERT direto apontando o contrato da A com a empresa B: a FK composta recusa.
    const forged = await pgFailure(asApp(scopes.b, (tx) => tx.execute(sql`
      INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, frequency, start_date, idempotency_key, created_by)
      VALUES (${randomUUID()}::uuid, ${scopes.b.tenantId}, ${scopes.b.companyId}, ${contract}::uuid, ${partyB}::uuid, 'pix_bcb', 'mensal', ${today}::date, 'forjado-0001', 'user-b')`)));
    expect(forged.code).toBe('23503');
    // INSERT com a empresa A a partir da sessão da B: o RLS recusa.
    const crossed = await pgFailure(asApp(scopes.b, (tx) => tx.execute(sql`
      INSERT INTO public.fin_pix_mandates (id, tenant_id, company_id, contract_id, party_id, provider, frequency, start_date, idempotency_key, created_by)
      VALUES (${randomUUID()}::uuid, ${scopes.a.tenantId}, ${scopes.a.companyId}, ${contract}::uuid, ${party}::uuid, 'pix_bcb', 'mensal', ${today}::date, 'forjado-0002', 'user-b')`)));
    expect(crossed.code).toBe('42501');
    const roles = await admin.query(`SELECT has_function_privilege('dz23_scheduler', 'dz23_private.find_mandate_owner(text, text)', 'EXECUTE') AS scheduler,
      has_function_privilege('dz23_app', 'dz23_private.find_mandate_owner(text, text)', 'EXECUTE') AS app`);
    expect(roles.rows[0]).toEqual({ scheduler: false, app: true });
  });

  it('onda 5 (pedido da E6): parcela com Pix Automático em "criando" não aceita boleto nem Pix manual — os índices únicos barram', async () => {
    const fifteen = installments[1]!;
    const charges = new DrizzleChargesRepository(database);
    const charge = (kind: NewCharge['kind'], provider: string): NewCharge => {
      const id = randomUUID();
      return {
        id, installmentId: fifteen, kind, provider, simulated: true, amountCents: 30_000, dueDate: addDays(today, 15), expiresAt: null,
        description: `Teste onda 5 (${kind})`, terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 },
        maxInstallments: null, payer: { name: 'Maria Souza Lima', document: null, email: null, phone: null, address: null },
        publicTokenHash: chargeTokenHash(chargePublicToken(SECRET, id)), replacesChargeId: null, idempotencyKey: `onda5-${kind}-${id}`, createdBy: 'user-dono',
      };
    };
    // O agendamento do Pix Automático gravou a cobrança e ainda não teve resposta do PSP: fica 'criando'.
    const pending = charge('pix_automatico', 'pix_bcb');
    expect(await asApp(scopes.a, (tx) => charges.insert(tx, scopes.a, pending))).toBe('inserted');
    const stored = await admin.query('SELECT status, kind FROM fin_charges WHERE id = $1', [pending.id]);
    expect(stored.rows[0]).toEqual({ status: 'criando', kind: 'pix_automatico' });

    // Boleto (parceiro) e Pix manual na MESMA parcela: o repositório recebe a recusa do índice único (→ 409 no serviço).
    expect(await asApp(scopes.a, (tx) => charges.insert(tx, scopes.a, charge('boleto_pix', 'parceiro_asaas')))).toBe('live_conflict');
    expect(await asApp(scopes.a, (tx) => charges.insert(tx, scopes.a, charge('pix', 'pix_bcb')))).toBe('live_conflict');
    // O serviço de cobranças enxerga a 'criando' como viva da parcela (CHARGE_CREATION_IN_PROGRESS antes de chamar o provedor).
    expect((await asApp(scopes.a, (tx) => charges.liveForInstallment(tx, scopes.a, fifteen)))?.id).toBe(pending.id);

    // Direto no banco, como dz23_app, sem passar pelo repositório: 23505 (um dos índices da 000600/000650).
    const direct = charge('pix', 'pix_bcb');
    const raw = await pgFailure(asApp(scopes.a, (tx) => tx.execute(sql`
      INSERT INTO public.fin_charges (id, tenant_id, company_id, installment_id, kind, provider, simulated, amount_cents, due_date, description, terms, payer,
                                      public_token_hash, idempotency_key, created_by)
      VALUES (${direct.id}::uuid, ${scopes.a.tenantId}, ${scopes.a.companyId}, ${fifteen}::uuid, 'pix', 'pix_bcb', true, 30000, ${addDays(today, 15)}::date,
              'Pix manual direto', ${JSON.stringify(direct.terms)}::jsonb, ${JSON.stringify(direct.payer)}::jsonb, ${direct.publicTokenHash}, ${direct.idempotencyKey}, 'user-dono')`)));
    expect(raw.code).toBe('23505');
    const indexes = await admin.query(`SELECT indexrelid::regclass::text AS name FROM pg_index
      WHERE indrelid = 'public.fin_charges'::regclass AND indisunique AND indexrelid::regclass::text IN ('fin_charges_one_live_per_installment', 'fin_charges_one_open_attempt_per_installment')
      ORDER BY 1`);
    expect(indexes.rows.map((row) => row.name)).toEqual(['fin_charges_one_live_per_installment', 'fin_charges_one_open_attempt_per_installment']);
    const count = await admin.query('SELECT count(*)::int AS n FROM fin_charges WHERE installment_id = $1', [fifteen]);
    expect(count.rows[0]).toEqual({ n: 1 });
  });

  it('cancelar → cancelada no PSP e no DZ23; a rotina para de agendar', async () => {
    const mandate = (await admin.query("SELECT id FROM fin_pix_mandates WHERE contract_id = $1 AND status = 'ativa'", [contract])).rows[0].id as string;
    const cancelled = await service.cancel(context(), scopes.a, { mandateId: mandate, reason: 'Cliente pediu boleto' });
    expect(cancelled.status).toBe('cancelada');
    expect(simulator.requests.some((request) => request.method === 'PATCH' && request.path.startsWith('/v2/rec/'))).toBe(true);
    expect(await scheduler.run(scopes.a)).toEqual({ processed: 0, failed: 0, scheduled: 0, notices: 0 });
  });

  it('tentativa parada, já sem mandato: a rotina pergunta ao PSP; o que ele tem é gravado, o que não tem é encerrado; nada é mandado de novo', async () => {
    const [nine, fifteen] = installments as [string, string, string];
    const charges = new DrizzleChargesRepository(database);
    const live = await asApp(scopes.a, (tx) => charges.liveForInstallment(tx, scopes.a, fifteen));
    expect(live).toMatchObject({ status: 'criando', kind: 'pix_automatico' });
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const staleBefore = new Date(Date.now() - 2 * 60_000).toISOString();
    const stalled = (scope: FinanceScope, kind: NewCharge['kind'] = 'pix_automatico') => asApp(scope, (tx) => charges.stalledCreations(tx, scope, kind, staleBefore, 10));
    expect(await stalled(scopes.a)).toEqual([]);
    await asApp(scopes.a, (tx) => charges.update(tx, scopes.a, live!.id, 'criando', { attemptedAt: old, updatedBy: 'teste-e6' }));
    expect((await stalled(scopes.a)).map((item) => item.id)).toEqual([live!.id]);
    expect(await stalled(scopes.a, 'pix')).toEqual([]);
    for (const other of [scopes.b, scopes.c]) expect(await stalled(other)).toEqual([]);

    const puts = () => simulator.requests.filter((request) => request.method === 'PUT').length;
    const before = puts();
    expect(await scheduler.run(scopes.a)).toMatchObject({ failed: 0, scheduled: 0 });
    expect(puts()).toBe(before);
    expect((await admin.query('SELECT status, provider_charge_id FROM fin_charges WHERE id = $1', [live!.id])).rows[0]).toEqual({ status: 'cancelada', provider_charge_id: null });

    // O débito agendado para uma data que a parcela não tem mais entra na lista de cancelamentos pendentes.
    const repository = new DrizzlePaymentWebhookRepository();
    const pending = () => asApp(scopes.a, (tx) => repository.listCancelPending(tx, scopes.a, 50));
    expect(await pending()).toEqual([]);
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE fin_installments DISABLE TRIGGER USER');
    await admin.query('UPDATE fin_installments SET due_date = due_date - 1 WHERE id = $1', [nine]);
    await admin.query('ALTER TABLE fin_installments ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    expect(await pending()).toEqual([{ chargeId: mandateChargeId(nine), installmentId: nine, reason: 'parcela_reprogramada' }]);

    // Data certa e uma parte já paga: o débito do valor cheio também precisa sair.
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE fin_installments DISABLE TRIGGER USER');
    await admin.query("UPDATE fin_installments SET due_date = due_date + 1, paid_cents = 10000, status = 'parcial' WHERE id = $1", [nine]);
    await admin.query('ALTER TABLE fin_installments ENABLE TRIGGER USER');
    await admin.query('COMMIT');
    expect(await pending()).toEqual([{ chargeId: mandateChargeId(nine), installmentId: nine, reason: 'parcela_valor_mudou' }]);
    for (const other of [scopes.b, scopes.c]) expect(await asApp(other, (tx) => repository.listCancelPending(tx, other, 50))).toEqual([]);
  });
});
