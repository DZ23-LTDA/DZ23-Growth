import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceTitlesService, InMemoryFinanceAttachmentStore, postgresFinanceTitlesBackend } from '../api/src/finance/ledger/titles.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { TitlesContext } from '../api/src/finance/ledger/titles.service.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { ChargeKind, CreateChargeInput, PaymentProvider, ProviderCharge } from '../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../api/src/payments/payment-router.js';

/*
 * F3-B5 no Postgres real (banco descartável dz23_f3_b5, migrações até a 000600), como dz23_app, no
 * serviço da API de títulos (o mesmo que as rotas usam, sem HTTP):
 *   - o serviço do razão é montado por requisição: a trilha grava o id da requisição, na transação;
 *     trilha que falha desfaz o lançamento;
 *   - visibilidade: "só os seus" e escopo de centro (todo o rateio) na lista, no detalhe e nos totais;
 *     lista das duas direções com visões diferentes (junção) no banco;
 *   - reprogramar e cancelar parcela a receber cancelam a cobrança viva (fin_charges) depois do commit;
 *   - anexo: grava, empresa B não vê, apagar só antes da baixa;
 *   - sugestão de categoria pelo histórico do banco.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const NOW = new Date('2026-12-10T15:00:00.000Z');
const TODAY = '2026-12-10';
const OPENING_DATE = '2026-12-01';
const LEDGER_TABLES = ['fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_renegotiation_items', 'fin_document_attachments',
  'fin_installments', 'fin_allocations', 'fin_documents', 'fin_renegotiations'] as const;
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64, 0x20), Buffer.from('\n%%EOF')]);

const financeiro: EffectiveAccess = {
  profileId: 'p-fin', profileName: 'Financeiro', isOwner: false,
  grants: [
    { resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
    { resource: 'finance_payables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
  ],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};
const vendedor: EffectiveAccess = {
  profileId: 'p-ven', profileName: 'Vendedor', isOwner: false,
  grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: true }, { resource: 'finance_payables', actions: ['view'], ownOnly: false }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

class FakeProvider implements PaymentProvider {
  readonly id = 'simulador' as const;
  readonly supports: readonly ChargeKind[] = ['boleto_pix', 'pix', 'cartao_link'];
  readonly created = new Map<string, ProviderCharge>();
  readonly cancelled: string[] = [];
  failCancel = false;

  async createCharge(input: CreateChargeInput): Promise<ProviderCharge> {
    const charge: ProviderCharge = { providerChargeId: `pay_${input.chargeId.slice(0, 8)}`, status: 'ativa', pixCopiaECola: '00020126BRCODE',
      linhaDigitavel: '34191.79001 01043.510047 91020.150008 1 10010000040000', barcode: '34191100100000400001790001043510049102015000' };
    this.created.set(input.chargeId, charge);
    return { ...charge };
  }

  async getCharge(providerChargeId: string): Promise<ProviderCharge> {
    return { ...[...this.created.values()].find((item) => item.providerChargeId === providerChargeId)! };
  }

  async cancelCharge(providerChargeId: string): Promise<void> {
    if (this.failCancel) throw Object.assign(new Error('O parceiro está fora do ar agora.'), { code: 'PAYMENT_PROVIDER_UNAVAILABLE' });
    this.cancelled.push(providerChargeId);
  }

  verifyWebhook(): never {
    throw new Error('não usado');
  }

  async healthCheck() {
    return { status: 'ok' as const, checkedAt: NOW.toISOString(), latencyMs: 1, message: 'ok' };
  }
}

function fakeRouter(provider: FakeProvider): PaymentProviderRouter {
  const resolved = async (): Promise<ResolvedPaymentProvider> => ({ key: 'parceiro_asaas', simulated: true, provider, release: async () => undefined });
  return {
    resolve: resolved, resolveByKey: resolved,
    forKind: async () => provider, byId: async () => provider,
    pixAutomatico: async () => { throw new Error('não usado'); },
    partner: async () => { throw new Error('não usado'); },
  };
}

describeWithDatabase('F3-B5: API de títulos no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let titles: FinanceTitlesService<DatabaseTransaction>;
  let charges: ChargesService<DatabaseTransaction>;
  const provider = new FakeProvider();
  const attachments = new InMemoryFinanceAttachmentStore();
  let requestSeq = 0;

  function contextFor(scope: FinanceScope, actorId: string, access: EffectiveAccess, options: { failAudit?: boolean } = {}): TitlesContext & { requestId: string } {
    requestSeq += 1;
    const requestId = `req-b5-${requestSeq}-${randomUUID().slice(0, 8)}`;
    const request = { id: requestId, ip: '127.0.0.1', headers: {}, actor: { id: actorId } } as unknown as FastifyRequest;
    return {
      scope, actorId, access, requestId,
      audit: async (event, transaction) => {
        if (options.failAudit) throw new Error('AUDIT_DOWN');
        await auditService.recordInTransaction(request, { ...event, scope } as Parameters<AuditTrailService['recordInTransaction']>[1], transaction!);
      },
    };
  }

  async function addCompany(): Promise<FinanceScope & { costCenters: { comercial: string; operacoes: string }; party: string }> {
    const scope = { tenantId, companyId: randomUUID() };
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa F3-B5', 'active')",
      [scope.companyId, scope.tenantId, `company-f3b5-${scope.companyId}`]);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    // A conta padrão nasce aberta HOJE (relógio real); as datas deste teste são fixas: abre antes delas (determinístico).
    await admin.query('UPDATE fin_bank_accounts SET opening_date = $3 WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId, OPENING_DATE]);
    const comercial = randomUUID();
    const operacoes = randomUUID();
    for (const [id, name] of [[comercial, 'Comercial'], [operacoes, 'Operações']] as const) {
      await admin.query('INSERT INTO fin_cost_centers (id, tenant_id, company_id, name, created_by) VALUES ($1, $2, $3, $4, $5)', [id, scope.tenantId, scope.companyId, name, 'teste-b5']);
    }
    const party = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer', 'supplier'], 'Maria Souza Lima', 'cpf', '52998224725', 'maria@cliente.test', 'dono-b5', 'teste-b5', 'teste-b5')`,
    [party, scope.tenantId, scope.companyId]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua A', '10', 'Centro', 'São Paulo', 'SP', 'teste-b5', 'teste-b5')`, [scope.tenantId, scope.companyId, party]);
    return { ...scope, costCenters: { comercial, operacoes }, party };
  }

  const key = () => `b5-int-${randomUUID()}`;
  const receivable = (scope: FinanceScope, over: Record<string, unknown> = {}) => ({
    idempotencyKey: key(), direction: 'receber' as const, description: 'Venda de balcão', competenceDate: TODAY,
    allocations: [{ categoryId: defaultCategoryId(scope, 'vendas_produtos'), amountCents: 120_000 }],
    installments: { count: 3, firstDueDate: '2026-12-15', every: 'mes' as const }, ...over,
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const repository = new DrizzleChargesRepository(database);
    charges = new ChargesService<DatabaseTransaction>({
      backend: { repository, publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) },
      router: fakeRouter(provider), publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-de-teste-da-b5-com-32-bytes!!!', now: () => NOW,
    });
    titles = new FinanceTitlesService<DatabaseTransaction>({ backend: postgresFinanceTitlesBackend(database), attachments, charges, now: () => NOW });
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F3-B5', 'active')", [tenantId, `tenant-f3b5-${tenantId}`]);
  }, 60_000);

  afterAll(async () => {
    await admin.query('DELETE FROM outside_sends WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM fin_charges WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('BEGIN');
    try {
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of LEDGER_TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of LEDGER_TABLES) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch {
      await admin.query('ROLLBACK');
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM party_addresses WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    for (const table of ['fin_settings', 'fin_bank_accounts', 'fin_cost_centers']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    for (let round = 0; round < 4; round += 1) {
      await admin.query('DELETE FROM fin_categories AS c WHERE c.tenant_id = $1 AND NOT EXISTS (SELECT 1 FROM fin_categories AS child WHERE child.parent_id = c.id)', [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('trilha presa à requisição: título e baixa ("já pago") gravam o id da requisição; trilha que falha desfaz tudo', async () => {
    const scope = await addCompany();
    const context = contextFor(scope, 'financeiro-b5', financeiro);
    const view = await titles.createDocument(context, {
      idempotencyKey: key(), direction: 'pagar', description: 'Aluguel de dezembro', competenceDate: TODAY,
      allocations: [{ categoryId: defaultCategoryId(scope, 'aluguel'), amountCents: 35_000 }], installments: [{ dueDate: TODAY, amountCents: 35_000 }],
      settleNow: { paidOn: TODAY, bankAccountId: defaultBankAccountId(scope), method: 'pix' },
    });
    expect(view.installments[0]).toMatchObject({ status: 'paga', paidCents: 35_000 });
    // Mesma transação → mesmo instante: ordena pela ação.
    const audit = await admin.query('SELECT action, request_id, actor_id FROM audit_trail WHERE tenant_id = $1 AND company_id = $2 ORDER BY action',
      [scope.tenantId, scope.companyId]);
    expect(audit.rows).toEqual([
      { action: 'finance.document.create', request_id: context.requestId, actor_id: 'financeiro-b5' },
      { action: 'finance.settlement.create', request_id: context.requestId, actor_id: 'financeiro-b5' },
    ]);
    const cash = await admin.query("SELECT COALESCE(sum(amount_cents), 0)::int AS total FROM fin_ledger_entries WHERE company_id = $1 AND basis = 'caixa'", [scope.companyId]);
    expect(cash.rows[0].total).toBe(-35_000);

    const broken = contextFor(scope, 'financeiro-b5', financeiro, { failAudit: true });
    await expect(titles.createDocument(broken, receivable(scope))).rejects.toThrow('AUDIT_DOWN');
    const documents = await admin.query('SELECT count(*)::int AS total FROM fin_documents WHERE company_id = $1', [scope.companyId]);
    expect(documents.rows[0].total).toBe(1);
  });

  it('visibilidade no banco: "só os seus" e rateio fora do centro somem da lista, do detalhe e dos totais; direções com visões diferentes se juntam', async () => {
    const scope = await addCompany();
    const fin = contextFor(scope, 'financeiro-b5', financeiro);
    const mine = await titles.createDocument(fin, receivable(scope, { ownerId: 'vendedor-b5' }));
    const colleague = await titles.createDocument(fin, receivable(scope, { ownerId: 'outro-b5' }));
    const split = await titles.createDocument(fin, {
      idempotencyKey: key(), direction: 'pagar', description: 'Despesa rateada', competenceDate: TODAY,
      allocations: [
        { categoryId: defaultCategoryId(scope, 'aluguel'), costCenterId: scope.costCenters.comercial, amountCents: 21_000 },
        { categoryId: defaultCategoryId(scope, 'marketing'), costCenterId: scope.costCenters.operacoes, amountCents: 14_000 },
      ],
      installments: [{ dueDate: '2026-12-20', amountCents: 35_000 }],
    });
    const seller = contextFor(scope, 'vendedor-b5', vendedor);
    const list = await titles.list(seller, { pageSize: 2 });
    expect(list.total).toBe(4); // 3 parcelas do vendedor + 1 a pagar (ele vê todas as contas a pagar)
    expect(list.totals.amountCents).toBe(155_000);
    expect(list.partial).toBe(true);
    expect(list.items.map((item) => item.dueDate)).toEqual(['2026-12-15', '2026-12-20']);
    const page2 = await titles.list(seller, { pageSize: 2, page: 2 });
    expect(page2.items.map((item) => item.documentId)).toEqual([mine.document.id, mine.document.id]);
    await expect(titles.getDocument(seller, colleague.document.id)).rejects.toMatchObject({ code: 'FINANCE_DOCUMENT_NOT_FOUND' });

    const restricted = contextFor(scope, 'contador-b5', { ...financeiro, scopes: { bankAccountIds: 'all', costCenterIds: [scope.costCenters.comercial] } });
    const restrictedList = await titles.list(restricted, { direction: 'pagar' });
    expect(restrictedList.items).toEqual([]);
    expect(restrictedList.totals.amountCents).toBe(0);
    await expect(titles.getDocument(restricted, split.document.id)).rejects.toMatchObject({ code: 'FINANCE_DOCUMENT_NOT_FOUND' });
    const full = await titles.getDocument(fin, split.document.id);
    expect(full.allocations.map((row) => row.costCenterName)).toEqual(['Comercial', 'Operações']);
  });

  it('reprogramar e cancelar parcela a receber cancelam a cobrança viva no banco (depois do commit); provedor fora do ar não desfaz a parcela', async () => {
    const scope = await addCompany();
    const fin = contextFor(scope, 'financeiro-b5', financeiro);
    const view = await titles.createDocument(fin, receivable(scope, { partyId: scope.party }));
    const [first, second, third] = view.installments;
    const chargeContext = { actorId: 'financeiro-b5', audit: async () => undefined, authorize: () => undefined };
    const live = (await charges.create(chargeContext, scope, { installmentId: first!.id, kind: 'boleto_pix', idempotencyKey: key() })).charge;
    expect(live.status).toBe('ativa');

    const moved = await titles.reschedule(fin, first!.id, { dueDate: '2027-01-20', reason: 'Cliente pediu' });
    expect(moved.installment.dueDate).toBe('2027-01-20');
    expect(moved.charges).toEqual([{ installmentId: first!.id, status: 'cancelada', chargeId: live.id }]);
    const row = await admin.query('SELECT status, cancel_reason FROM fin_charges WHERE id = $1', [live.id]);
    expect(row.rows[0]).toEqual({ status: 'cancelada', cancel_reason: 'Parcela reprogramada para 20/01/2027: Cliente pediu' });
    expect(provider.cancelled).toContain(live.providerChargeId);
    const chargeAudit = await admin.query("SELECT request_id FROM audit_trail WHERE company_id = $1 AND action = 'charge.cancel'", [scope.companyId]);
    expect(chargeAudit.rows).toEqual([{ request_id: fin.requestId }]);

    const second_ = (await charges.create(chargeContext, scope, { installmentId: second!.id, kind: 'boleto_pix', idempotencyKey: key() })).charge;
    provider.failCancel = true;
    try {
      const result = await titles.cancelInstallments(fin, { installmentIds: [second!.id, third!.id], reason: 'Desistência' });
      expect(result.cancelled).toBe(2);
      expect(result.charges).toEqual([{ installmentId: second!.id, status: 'falhou', code: expect.any(String), message: expect.stringContaining('cobrança continua ativa') }]);
    } finally {
      provider.failCancel = false;
    }
    const statuses = await admin.query('SELECT status FROM fin_installments WHERE id = ANY($1::uuid[]) ORDER BY number', [[second!.id, third!.id]]);
    expect(statuses.rows.map((item: { status: string }) => item.status)).toEqual(['cancelada', 'cancelada']);
    expect((await admin.query('SELECT status FROM fin_charges WHERE id = $1', [second_.id])).rows[0].status).toBe('ativa');
  });

  it('anexo: grava, a empresa B não vê, apagar só antes da baixa (depois → 409 e o arquivo fica)', async () => {
    const scope = await addCompany();
    const other = await addCompany();
    const fin = contextFor(scope, 'financeiro-b5', financeiro);
    const view = await titles.createDocument(fin, receivable(scope, { installments: [{ dueDate: '2026-12-15', amountCents: 120_000 }] }));
    const kept = await titles.addAttachment(fin, view.document.id, { fileName: 'nota.pdf', content: PDF });
    const removable = await titles.addAttachment(fin, view.document.id, { fileName: 'rascunho.pdf', content: PDF });
    expect((await admin.query('SELECT count(*)::int AS total FROM fin_document_attachments WHERE document_id = $1', [view.document.id])).rows[0].total).toBe(2);
    await expect(titles.getAttachment(contextFor(other, 'financeiro-b5', financeiro), view.document.id, kept.id)).rejects.toMatchObject({ code: 'FINANCE_DOCUMENT_NOT_FOUND' });
    expect(Buffer.compare((await titles.getAttachment(fin, view.document.id, kept.id)).content, PDF)).toBe(0);
    await titles.deleteAttachment(fin, view.document.id, removable.id);
    await titles.settle(fin, view.installments[0]!.id, { paidOn: TODAY, bankAccountId: defaultBankAccountId(scope), method: 'pix', idempotencyKey: key() });
    await expect(titles.deleteAttachment(fin, view.document.id, kept.id)).rejects.toMatchObject({ code: 'FINANCE_ATTACHMENT_LOCKED', statusCode: 409 });
    const rows = await admin.query('SELECT id::text FROM fin_document_attachments WHERE document_id = $1', [view.document.id]);
    expect(rows.rows).toEqual([{ id: kept.id }]);
    const actions = await admin.query("SELECT action FROM audit_trail WHERE company_id = $1 AND action LIKE 'finance.attachment.%' ORDER BY action", [scope.companyId]);
    expect(actions.rows.map((item: { action: string }) => item.action)).toEqual(['finance.attachment.create', 'finance.attachment.create', 'finance.attachment.delete']);
  });

  it('sugestão de categoria pelo histórico do banco (12 meses, mesma direção e pessoa)', async () => {
    const scope = await addCompany();
    const fin = contextFor(scope, 'financeiro-b5', financeiro);
    const servicos = defaultCategoryId(scope, 'servicos');
    for (const amount of [1_000, 2_000]) {
      await titles.createDocument(fin, receivable(scope, { partyId: scope.party, allocations: [{ categoryId: servicos, amountCents: amount }],
        installments: [{ dueDate: '2026-12-15', amountCents: amount }] }));
    }
    await titles.createDocument(fin, receivable(scope, { partyId: scope.party }));
    expect(await titles.suggestCategory(fin, { direction: 'receber', partyId: scope.party })).toMatchObject({ categoryId: servicos, source: 'historico', uses: 2 });
    expect(await titles.suggestCategory(fin, { direction: 'pagar', partyId: scope.party })).toBeNull();
  });
});
