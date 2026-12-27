import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { isValidLinhaDigitavel } from '../shared/src/boleto.js';
import { isValidBrCode } from '../shared/src/pix.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { DrizzleFinanceSetupRepository, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { chargeTokenHash } from '../api/src/payments/charges/public-charge.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { createPaymentProviderRouter } from '../api/src/payments/payment-router.js';
import { startPartnerSimulator, type PartnerSimulator } from '../scripts/simuladores/parceiro-simulador.js';
import { validEnv } from './helpers/env.js';
import { ledgerFixture, titleDraft } from './helpers/finance-ledger-contract.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { ChargeContext, NewCharge } from '../api/src/payments/charges/index.js';
import type { PaymentProviderRouter } from '../api/src/payments/payment-router.js';
import type { FinanceLedgerHarness } from './helpers/finance-ledger-contract.js';

/*
 * F3-E1 no Postgres real (migração 20261203000600_f3_cobrancas.sql), banco descartável dz23_f3_e1, como
 * dz23_app, com o adaptador do parceiro (Asaas) falando HTTP de verdade com o SIMULADOR local:
 *   - boleto híbrido da parcela 2 → 'ativa' com linha digitável válida e Pix copia e cola válido; o id do
 *     parceiro gravado; a página pública acha a empresa só pelo hash do token (SECURITY DEFINER);
 *   - uma viva por parcela (índice único parcial), chave única por empresa e autor, (provedor, id) único;
 *   - gatilho de guarda: retrato imutável, transições, id do provedor gravado uma vez; app sem DELETE;
 *   - empresa B não lê, não altera e não pendura cobrança na parcela da A;
 *   - F3-FIX2: duas conexões ao mesmo tempo sobre a mesma tentativa parada ou incerta → o simulador do
 *     parceiro recebe 1 criação só daquela tentativa; o banco recusa outra tentativa viva enquanto houver
 *     uma incerta na parcela; empresa C do MESMO inquilino da A também não lê nem pendura nada na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const scopes: { a: FinanceScope; b: FinanceScope; c: FinanceScope } = {
  a: { tenantId: tenants.a, companyId: randomUUID() },
  b: { tenantId: tenants.b, companyId: randomUUID() },
  // F3-FIX2: empresa C no MESMO inquilino da A (uma política só por tenant_id passaria no teste A×B).
  c: { tenantId: tenants.a, companyId: randomUUID() },
};
const NOW = new Date('2026-12-03T15:00:00.000Z');
type PgError = { code?: string; message?: string; hint?: string };

describeWithDatabase('F3-E1: cobranças no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  /** F3-FIX2: o parceiro segura o POST da cobrança "… lento" por 400 ms (a janela da corrida fica certa). */
  let simulator: PartnerSimulator;
  let router: PaymentProviderRouter;
  let service: ChargesService<DatabaseTransaction>;
  let repository: DrizzleChargesRepository;
  const installments: string[] = [];
  let installmentB = '';
  let partyA = '';

  const harness = (): FinanceLedgerHarness => ({
    repository: new DrizzleFinanceLedgerRepository(),
    setup: new DrizzleFinanceSetupRepository(),
    run: (scope, work) => database.withTenantScope(scope, work),
    provision: (scope) => database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope)),
    freshScope: async () => scopes.a,
  });

  const context = (actorId = 'user-financeiro'): ChargeContext => ({ actorId, audit: async () => undefined, authorize: () => undefined });

  async function seedTitle(scope: FinanceScope, partyId: string | null): Promise<string[]> {
    const fx = await ledgerFixture(harness(), scope);
    const draft = titleDraft(fx, { partyId, description: 'Venda nº 777', dueDates: ['2026-12-01', '2026-12-10', '2027-01-11'] });
    await database.withTenantScope(scope, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scope, draft.doc, draft.allocations, draft.installments));
    return draft.installments.map((item) => item.id);
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-E1', 'active')", [tenantId, `tenant-f3e1-${key}-${tenantId}`]);
    }
    for (const scope of [scopes.a, scopes.b, scopes.c]) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa A Cobranças', 'active')",
        [scope.companyId, scope.tenantId, `company-f3e1-${scope.companyId}`]);
    }
    const partyId = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Souza Lima', 'cpf', '52998224725', 'maria@cliente.test', 'usuario-b2', 'teste-e1', 'teste-e1')`,
    [partyId, scopes.a.tenantId, scopes.a.companyId]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua A', '10', 'Centro', 'São Paulo', 'SP', 'teste-e1', 'teste-e1')`, [scopes.a.tenantId, scopes.a.companyId, partyId]);
    partyA = partyId;
    installments.push(...await seedTitle(scopes.a, partyId));
    installmentB = (await seedTitle(scopes.b, null))[0]!;

    simulator = await startPartnerSimulator({ slowDelayMs: 400 });
    router = createPaymentProviderRouter({
      env: { NODE_ENV: 'test', APP_PUBLIC_URL: 'https://app.dz23.test', PAYMENT_PIX_PROVIDER: 'none', PIX_SIMULATOR_URL: 'http://127.0.0.1:4630',
        PAYMENT_BOLETO_PROVIDER: 'simulador', PARTNER_SIMULATOR_URL: simulator.url, PAYMENT_CARD_PROVIDER: 'none' },
      connections: NO_PAYMENT_CONNECTIONS,
    });
    repository = new DrizzleChargesRepository(database);
    service = new ChargesService<DatabaseTransaction>({
      backend: { repository, publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router, publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-e1-com-32-bytes!!', now: () => NOW,
    });
  }, 90_000);

  afterAll(async () => {
    await simulator?.close().catch(() => undefined);
    const ids = Object.values(tenants);
    await admin.query('DELETE FROM outside_sends WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM fin_charges WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    const tables = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'];
    await admin.query('BEGIN');
    try {
      for (const table of tables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]);
      for (const table of tables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM parties WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = ANY($1::text[])`, [ids]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = ANY($1::text[]) AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [ids]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = ANY($1::text[])', [ids]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = ANY($1::text[])', [ids]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 60_000);

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  async function asApp<T>(scope: FinanceScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK').catch(() => undefined);
    }
  }

  let chargeId = '';
  let publicToken = '';

  it('boleto híbrido da parcela 2 pelo parceiro (simulador): ativa, linha digitável e Pix válidos, id do parceiro gravado', async () => {
    const { charge } = await service.create(context(), scopes.a, { installmentId: installments[1]!, kind: 'boleto_pix', idempotencyKey: 'e1-integracao-0001' });
    expect(charge).toMatchObject({ status: 'ativa', provider: 'parceiro_asaas', simulated: true, amountCents: 40_000, dueDate: '2026-12-10' });
    expect(isValidLinhaDigitavel(charge.linhaDigitavel!)).toBe(true);
    expect(isValidBrCode(charge.pixCopiaECola!)).toBe(true);
    chargeId = charge.id;
    publicToken = charge.publicUrl.split('/').pop()!;
    const row = (await admin.query('SELECT status, provider_charge_id, payer->>\'name\' AS payer_name, public_token_hash FROM fin_charges WHERE id = $1', [chargeId])).rows[0];
    expect(row).toMatchObject({ status: 'ativa', payer_name: 'Maria Souza Lima', public_token_hash: chargeTokenHash(publicToken) });
    expect(row.provider_charge_id).toMatch(/^pay_/u);
    // A mesma chave: a mesma cobrança, sem outro pedido ao parceiro.
    const before = simulator.requests.length;
    expect((await service.create(context(), scopes.a, { installmentId: installments[1]!, kind: 'boleto_pix', idempotencyKey: 'e1-integracao-0001' })).charge.id).toBe(chargeId);
    expect(simulator.requests.length).toBe(before);
  });

  it('página pública: a empresa sai do hash (SECURITY DEFINER) e só o necessário é devolvido', async () => {
    const view = await service.publicView(publicToken);
    expect(view).toMatchObject({ companyName: 'Empresa A Cobranças', payerFirstName: 'Maria', status: 'ativa', amountCents: 40_000 });
    expect(JSON.stringify(view)).not.toMatch(/52998224725|maria@cliente|Rua A/u);
    expect(await service.publicView(publicToken.replace(/.$/u, publicToken.endsWith('A') ? 'B' : 'A'))).toBeNull();
    const scoped = await asApp({ tenantId: '', companyId: '' }, async () => (await app.query('SELECT tenant_id, company_id FROM dz23_private.fin_charge_public_scope($1)', [chargeTokenHash(publicToken)])).rows);
    expect(scoped).toEqual([{ tenant_id: scopes.a.tenantId, company_id: scopes.a.companyId }]);
  });

  it('segunda cobrança viva da mesma parcela → 409 no serviço e 23505 no banco (índice único parcial)', async () => {
    await expect(service.create(context(), scopes.a, { installmentId: installments[1]!, kind: 'pix', idempotencyKey: 'e1-integracao-0002' })).rejects.toMatchObject({ code: 'CHARGE_ALREADY_ACTIVE' });
    const error = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-01', 'teste')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, installments[1], 'b'.repeat(64)])));
    expect(error.code).toBe('23505');
  });

  it('gatilho: retrato imutável, transição inválida e id do provedor gravado uma vez são recusados; o app não apaga', async () => {
    const immutable = await errorOf(asApp(scopes.a, () => app.query('UPDATE fin_charges SET amount_cents = 1 WHERE id = $1', [chargeId])));
    expect(immutable.code).toBe('42501'); // sem privilégio de coluna
    const owner = await errorOf(admin.query('UPDATE fin_charges SET amount_cents = 1 WHERE id = $1', [chargeId]));
    expect(owner.hint).toBe('DZ23_CHARGE_IMMUTABLE');
    const transition = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_charges SET status = 'criando' WHERE id = $1", [chargeId])));
    expect(transition.hint).toBe('DZ23_CHARGE_STATUS_TRANSITION');
    const providerId = await errorOf(asApp(scopes.a, () => app.query("UPDATE fin_charges SET provider_charge_id = 'pay_outro' WHERE id = $1", [chargeId])));
    expect(providerId.hint).toBe('DZ23_CHARGE_PROVIDER_DATA_IMMUTABLE');
    const insertActive = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, status, amount_cents, description,
        terms, payer, public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 'ativa', 100, 'x', '{}', '{}', $5, 'chave-direta-02', 'teste')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, installments[2], 'c'.repeat(64)])));
    expect(insertActive.hint).toBe('DZ23_CHARGE_STATUS_INVALID');
    const deleted = await errorOf(asApp(scopes.a, () => app.query('DELETE FROM fin_charges WHERE id = $1', [chargeId])));
    expect(deleted.code).toBe('42501');
  });

  it('empresa B não lê nem altera a cobrança da A e não pendura cobrança na parcela da A', async () => {
    const seen = await asApp(scopes.b, async () => (await app.query('SELECT id FROM fin_charges WHERE id = $1', [chargeId])).rows);
    expect(seen).toEqual([]);
    const updated = await asApp(scopes.b, async () => (await app.query("UPDATE fin_charges SET failure_message = 'x' WHERE id = $1", [chargeId])).rowCount);
    expect(updated).toBe(0);
    const crossed = await errorOf(asApp(scopes.b, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-03', 'teste')`,
    [randomUUID(), scopes.b.tenantId, scopes.b.companyId, installments[2], 'd'.repeat(64)])));
    expect(crossed.code).toBe('23503'); // FK composta: a parcela da A não existe na B
    const sneaky = await errorOf(asApp(scopes.b, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-04', 'teste')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, installments[2], 'e'.repeat(64)])));
    expect(sneaky.code).toBe('42501'); // RLS: linha de outra empresa
    await expect(service.get(context(), scopes.b, chargeId)).rejects.toMatchObject({ code: 'CHARGE_NOT_FOUND' });
    // Título da B sem pessoa: boleto pede os dados do pagador.
    await expect(service.create(context(), scopes.b, { installmentId: installmentB, kind: 'boleto_pix', idempotencyKey: 'e1-integracao-b-01' }))
      .rejects.toMatchObject({ code: 'CHARGE_PAYER_DATA_REQUIRED', details: { missing: ['pessoa'] } });
  });

  it('cancelar no parceiro e no banco; a lista filtra pela empresa e pela situação', async () => {
    const cancelled = await service.cancel(context(), scopes.a, { chargeId, reason: 'Teste de cancelamento' });
    expect(cancelled).toMatchObject({ status: 'cancelada', cancelReason: 'Teste de cancelamento' });
    const list = await service.list(scopes.a, { page: 1, pageSize: 50, status: 'cancelada' }, { costCenterIds: 'all', bankAccountIds: 'all' });
    expect(list.items.map((item) => item.id)).toEqual([chargeId]);
    expect((await service.list(scopes.a, { page: 1, pageSize: 50 }, { ownerId: 'outro-dono', costCenterIds: 'all', bankAccountIds: 'all' })).total).toBe(0);
    // Parcela vencida (01/12): devido hoje com multa e juros, vencimento hoje (03/12, dia útil).
    const overdue = await service.create(context(), scopes.a, { installmentId: installments[0]!, kind: 'boleto_pix', idempotencyKey: 'e1-integracao-0003' });
    expect(overdue.charge).toMatchObject({ status: 'ativa', dueDate: '2026-12-03', amountCents: 40_000 + 800 + 27 });
  });

  /* ------------------------------------------------------------------------------------- F3-FIX2 */

  /**
   * Serviço com o relógio 10 min à frente (a tentativa gravada agora já parece parada, > 2 min) e uma
   * BARREIRA na leitura da tentativa viva/incerta: as duas requisições leem a mesma tentativa antes de
   * qualquer uma seguir — a pior ordem possível, sem depender da sorte do agendador.
   */
  const later = (barrierOn: 'liveForInstallment' | 'uncertainForInstallment') => {
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    setTimeout(() => release(), 3_000).unref();
    const wrapped = Object.create(repository) as DrizzleChargesRepository;
    const original = repository[barrierOn].bind(repository) as (tx: DatabaseTransaction, scope: FinanceScope, id: string) => Promise<never>;
    wrapped[barrierOn] = (async (tx: DatabaseTransaction, scope: FinanceScope, id: string) => {
      const found = await original(tx, scope, id);
      arrived += 1;
      if (arrived >= 2) release();
      await gate;
      return found;
    }) as never;
    return later0(wrapped);
  };
  /** Dez minutos depois: a hora que vale é a do banco. */
  const later0 = (barrierRepository: DrizzleChargesRepository) => new ChargesService<DatabaseTransaction>({
    backend: { repository: Object.assign(Object.create(barrierRepository) as DrizzleChargesRepository, { currentTime: async () => new Date(Date.now() + 10 * 60_000) }), publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
    router, publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-e1-com-32-bytes!!', now: () => new Date(Date.now() + 10 * 60_000),
  });
  const creations = (chargeId: string) => simulator.requests.filter((request) => request.method === 'POST' && request.path === '/v3/payments'
    && (request.body as { externalReference?: unknown } | undefined)?.externalReference === chargeId).length;
  const codeOrOk = (result: PromiseSettledResult<unknown>) => (result.status === 'rejected' ? String((result.reason as { code?: string }).code) : 'ok');

  /** Tentativa gravada como o serviço grava (retrato da parcela), sem chamar o provedor; descrição "… lento" (POST segurado). */
  async function attemptFor(installmentId: string, key: string): Promise<string> {
    const context = (await database.withTenantScope(scopes.a, (tx) => repository.installmentContext(tx, scopes.a, installmentId)))!;
    const row: NewCharge = { id: randomUUID(), installmentId, kind: 'boleto_pix', provider: 'parceiro_asaas', simulated: true, amountCents: context.amountCents,
      dueDate: context.dueDate, expiresAt: null, description: `${context.description} — parcela ${context.number}/${context.installmentsCount} lento`,
      terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 }, maxInstallments: null, payer: context.payer!,
      publicTokenHash: randomUUID().replaceAll('-', '').padEnd(64, '0'), replacesChargeId: null, idempotencyKey: key, createdBy: 'user-financeiro' };
    expect(await database.withTenantScope(scopes.a, (tx) => repository.insert(tx, scopes.a, row))).toBe('inserted');
    return row.id;
  }

  async function freshInstallments(): Promise<string[]> {
    const fx = await ledgerFixture(harness(), scopes.a);
    const draft = titleDraft(fx, { partyId: partyA, description: 'Venda FIX2', dueDates: ['2027-02-10', '2027-03-10', '2027-04-12'] });
    await database.withTenantScope(scopes.a, (tx) => new DrizzleFinanceLedgerRepository().insertDocument(tx, scopes.a, draft.doc, draft.allocations, draft.installments));
    return draft.installments.map((item) => item.id);
  }

  it('FIX2: duas conexões ao mesmo tempo sobre a mesma tentativa PARADA em "criando" → o parceiro recebe 1 criação só; a outra recebe 409', async () => {
    const [target] = await freshInstallments();
    const staleId = await attemptFor(target!, `fix2-parada-${randomUUID()}`);
    const service2 = later('liveForInstallment');
    const results = await Promise.allSettled([
      service2.create(context(), scopes.a, { installmentId: target!, kind: 'boleto_pix', idempotencyKey: `fix2-p1-${randomUUID()}` }),
      service2.create(context(), scopes.a, { installmentId: target!, kind: 'boleto_pix', idempotencyKey: `fix2-p2-${randomUUID()}` }),
    ]);
    expect(creations(staleId)).toBe(1);
    expect(results.map(codeOrOk).sort()).toEqual(['CHARGE_ALREADY_ACTIVE', 'CHARGE_CREATION_IN_PROGRESS']);
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [staleId])).rows[0]).toEqual({ status: 'ativa' });
  });

  it('FIX2: duas conexões ao mesmo tempo sobre a mesma tentativa INCERTA → 1 reconsulta só no parceiro; a outra não chama o provedor', async () => {
    const [target] = await freshInstallments();
    const uncertainId = await attemptFor(target!, `fix2-incerta-${randomUUID()}`);
    await database.withTenantScope(scopes.a, (tx) => repository.update(tx, scopes.a, uncertainId, 'criando', { attemptedAt: new Date().toISOString(), updatedBy: 'user-financeiro' }));
    await database.withTenantScope(scopes.a, (tx) => repository.update(tx, scopes.a, uncertainId, 'criando', { status: 'falhou', failureCode: 'PAYMENT_PROVIDER_TIMEOUT',
      failureMessage: 'O parceiro não respondeu no prazo.', outcomeUncertain: true, updatedBy: 'user-financeiro' }));
    const service2 = later('uncertainForInstallment');
    const results = await Promise.allSettled([
      service2.create(context(), scopes.a, { installmentId: target!, kind: 'boleto_pix', idempotencyKey: `fix2-i1-${randomUUID()}` }),
      service2.create(context(), scopes.a, { installmentId: target!, kind: 'boleto_pix', idempotencyKey: `fix2-i2-${randomUUID()}` }),
    ]);
    // Reconsultar é procurar pela referência: nada é criado para tirar a dúvida.
    expect(creations(uncertainId)).toBe(0);
    expect(results.map(codeOrOk).sort()).toEqual(['CHARGE_CREATION_IN_PROGRESS', 'ok']);
    const row = (await admin.query('SELECT status, outcome_uncertain, sending_at FROM fin_charges WHERE id = $1', [uncertainId])).rows[0];
    expect(row).toEqual({ status: 'falhou', outcome_uncertain: false, sending_at: null });
  });

  it('FIX2 defesa no banco: com tentativa incerta na parcela, outra tentativa viva é recusada (23505) e o repositório diz uncertain_conflict', async () => {
    const [target] = await freshInstallments();
    const uncertainId = await attemptFor(target!, `fix2-defesa-${randomUUID()}`);
    await database.withTenantScope(scopes.a, (tx) => repository.update(tx, scopes.a, uncertainId, 'criando', { status: 'falhou', failureCode: 'PAYMENT_PROVIDER_TIMEOUT',
      failureMessage: 'O parceiro não respondeu no prazo.', outcomeUncertain: true, updatedBy: 'user-financeiro' }));
    const direct = await errorOf(asApp(scopes.a, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-fix2', 'teste')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, target, 'f'.repeat(64)])));
    expect(direct).toMatchObject({ code: '23505', constraint: 'fin_charges_one_open_attempt_per_installment' });
    const outcome = await database.withTenantScope(scopes.a, async (tx) => {
      const context = (await repository.installmentContext(tx, scopes.a, target!))!;
      return repository.insert(tx, scopes.a, { id: randomUUID(), installmentId: target!, kind: 'boleto_pix', provider: 'parceiro_asaas', simulated: true, amountCents: 100,
        dueDate: context.dueDate, expiresAt: null, description: 'x', terms: { fineBp: 0, interestMonthlyBp: 0, discountCents: 0, discountUntil: null, graceDays: 0 },
        maxInstallments: null, payer: context.payer!, publicTokenHash: 'e'.repeat(63) + '1', replacesChargeId: null, idempotencyKey: `fix2-defesa-3-${randomUUID()}`, createdBy: 'teste' });
    });
    expect(outcome).toBe('uncertain_conflict');
  });

  it('FIX2: empresa C do MESMO inquilino não lê, não altera e não pendura cobrança na parcela da A', async () => {
    expect(scopes.c.tenantId).toBe(scopes.a.tenantId);
    const seen = await asApp(scopes.c, async () => (await app.query('SELECT id FROM fin_charges WHERE id = $1', [chargeId])).rows);
    expect(seen).toEqual([]);
    const updated = await asApp(scopes.c, async () => (await app.query("UPDATE fin_charges SET failure_message = 'x' WHERE id = $1", [chargeId])).rowCount);
    expect(updated).toBe(0);
    const crossed = await errorOf(asApp(scopes.c, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-c-01', 'teste')`,
    [randomUUID(), scopes.c.tenantId, scopes.c.companyId, installments[2], '1'.repeat(64)])));
    expect(crossed.code).toBe('23503'); // FK composta: a parcela da A não existe na C
    const sneaky = await errorOf(asApp(scopes.c, () => app.query(`INSERT INTO fin_charges (id, tenant_id, company_id, installment_id, kind, provider, amount_cents, description, terms, payer,
        public_token_hash, idempotency_key, created_by) VALUES ($1, $2, $3, $4, 'pix', 'pix_bcb', 100, 'x', '{}', '{}', $5, 'chave-direta-c-02', 'teste')`,
    [randomUUID(), scopes.a.tenantId, scopes.a.companyId, installments[2], '2'.repeat(64)])));
    expect(sneaky.code).toBe('42501'); // RLS: linha de outra empresa do mesmo inquilino
    await expect(service.get(context(), scopes.c, chargeId)).rejects.toMatchObject({ code: 'CHARGE_NOT_FOUND' });
    expect((await service.list(scopes.c, { page: 1, pageSize: 50 }, { costCenterIds: 'all', bankAccountIds: 'all' })).total).toBe(0);
    await expect(service.create(context(), scopes.c, { installmentId: installments[2]!, kind: 'boleto_pix', idempotencyKey: 'fix2-c-cria-01' }))
      .rejects.toMatchObject({ code: 'FINANCE_INSTALLMENT_NOT_FOUND' });
  });
});
