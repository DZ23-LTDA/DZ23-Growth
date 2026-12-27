import { createHash, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { createDdaPartnerResolver } from '../api/src/banking/dda/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { StaticChannelResolver } from '../api/src/dunning/channels/simulated.channels.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createBatchPartnerResolver } from '../api/src/payments/batches/index.js';
import { NO_PAYMENT_CONNECTIONS } from '../api/src/payments/payment-connections.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { PRE_F5_PRESET_PROFILE_KEYS } from './helpers/access-matrix-history.js';
import { buildTestApp } from './helpers/app.js';
import { FakePaymentProvider, fakePaymentRouter } from './helpers/charges-fixtures.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import {
  FINANCE_ACCESS_MATRIX, MATRIX_PROFILE_KEYS, PROFILE_LABELS, READ_LIKE_WRITES, expectedFor, profileDefinition,
} from './finance-access-matrix.rules.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { MatrixProfileKey } from './finance-access-matrix.rules.js';

/*
 * F3-H2 (REQ-F3-047) no Postgres real (banco descartável dz23_f3_h2; a API inteira conecta como dz23_app, com RLS).
 * Perfis LIDOS DO BANCO: os 8 prontos provisionados na empresa (dz23_private.provision_company_access_presets) e 3
 * personalizados gravados em access_profiles/grants/scopes (só a conta X; só o centro "Comercial"; financeiro sem
 * aprovar). Os registros nascem pela própria API (dono e financeiro) e, onde a API depende de provedor ou rotina,
 * por SQL no formato das tarefas (pessoa, linhas do extrato, mensagem da régua).
 *   1. Portão no Postgres: cada perfil × cada rota F3 da matriz — nega (403 ACCESS_*) exatamente o que a matriz nega.
 *   2. Casos obrigatórios do plano (H2):
 *      - vendedor não vê título, cobrança, baixa, mensagem da régua nem total de colega;
 *      - restrito ao centro "Comercial" não vê título rateado com outro centro nem soma no DRE sem partial: true;
 *      - restrito à conta X não vê saldo, extrato, conciliação, lote nem transferência da conta Y;
 *      - contador lê e não escreve (nada gravado); somente leitura não vê lotes;
 *      - financeiro sem aprovar não aprova lote nem renegocia (o lote continua aguardando);
 *      - ninguém da empresa B (mesmo inquilino) vê nada da A por id direto (404).
 * Com H2_MATRIZ_POSTGRES_MD=<arquivo>, grava os casos (perfil × rota × esperado × obtido).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const scopeA = { tenantId, companyId: companyA };
const scopeB = { tenantId, companyId: companyB };

type UserKey = MatrixProfileKey | 'colega' | 'donoB';
const USER_KEYS: readonly UserKey[] = [...MATRIX_PROFILE_KEYS, 'colega', 'donoB'];
const users = Object.fromEntries(USER_KEYS.map((key) => [key, randomUUID()])) as Record<UserKey, string>;
const COMPANY_ROLE: Record<UserKey, string> = {
  dono: 'company_owner', administrador: 'company_admin', financeiro: 'financial', vendedor: 'sales', comprador: 'operator', atendente: 'operator',
  contador: 'accountant', somente_leitura: 'viewer', restrito_conta_x: 'financial', restrito_centro_comercial: 'financial', financeiro_sem_approve: 'financial',
  colega: 'sales', donoB: 'company_owner',
  // F5-A1: presets novos (fora da matriz da F3; papel só para o tipo completo).
  operador_caixa: 'operator', tecnico: 'operator', estoquista: 'operator',
};

type Caso = { perfil: string; caso: string; rota: string; esperado: string; obtido: string; ok: boolean };
const casos: Caso[] = [];
type Reply = { status: number; code: string; data: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithDatabase('F3-H2: matriz de acesso do financeiro no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const ids = {} as Record<string, string>;
  const gate = { cells: 0, byRole: 0, readLikeByRole: [] as string[], problems: [] as string[] };

  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[], scopeCompany = companyA): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, scopeCompany]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    const company = key === 'donoB' ? companyB : companyA;
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: company }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown): Promise<Reply> {
    const response = await context.app.inject({
      method, url, headers: { authorization: `Bearer ${await token(key)}`, 'idempotency-key': `h2-${randomUUID()}` },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    const body = ((): { data?: unknown; error?: { code?: string } | null } => {
      try { return response.json(); } catch { return {}; }
    })();
    return { status: response.statusCode, code: body.error?.code ?? '', data: body.data };
  }

  /** Chama, registra o caso para a matriz e confere status (e código, quando dado). */
  async function expectCall(key: UserKey, caso: string, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, expected: { status: number | number[]; code?: string | string[] },
    payload?: unknown): Promise<Reply> {
    const reply = await call(key, method, url, payload);
    const statuses = Array.isArray(expected.status) ? expected.status : [expected.status];
    const codes = expected.code === undefined ? undefined : Array.isArray(expected.code) ? expected.code : [expected.code];
    const ok = statuses.includes(reply.status) && (codes === undefined || codes.includes(reply.code));
    casos.push({ perfil: label(key), caso, rota: `${method} ${url.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, (id) => nameOf(id))}`,
      esperado: `${statuses.join('/')}${codes ? ` ${codes.join('/')}` : ''}`, obtido: `${reply.status}${reply.code ? ` ${reply.code}` : ''}`, ok });
    expect(ok, `${key} ${caso}: ${method} ${url} → ${reply.status} ${reply.code} (esperado ${statuses.join('/')} ${codes?.join('/') ?? ''})`).toBe(true);
    return reply;
  }

  /** Registra um caso de conteúdo (lista/total) para a matriz. */
  function note(key: UserKey, caso: string, rota: string, esperado: string, obtido: string): void {
    casos.push({ perfil: label(key), caso, rota, esperado, obtido, ok: esperado === obtido });
    expect(obtido, `${key} ${caso}`).toBe(esperado);
  }

  const label = (key: UserKey): string => (key === 'colega' ? 'Vendedor (colega)' : key === 'donoB' ? 'Dono da empresa B' : PROFILE_LABELS[key]);
  const nameOf = (id: string): string => Object.entries(ids).find(([, value]) => value === id)?.[0] ?? ':id';
  const key = (): string => `h2-${randomUUID()}`;

  /*
   * Tabelas que este teste grava (API e SQL). Só elas têm os gatilhos desligados, numa transação só (as só-inserção
   * recusam DELETE até do dono), para não travar as outras suítes que rodam junto no CI.
   */
  const WRITTEN_TABLES = ['fin_dunning_messages', 'outside_sends', 'fin_charges', 'fin_payment_approvals', 'fin_payment_batch_items', 'fin_payment_batches', 'fin_reconciliation_items',
    'fin_reconciliations', 'fin_bank_transactions', 'fin_statement_imports', 'accounting_events', 'fin_ledger_entries', 'fin_transfers', 'fin_settlements', 'fin_installments',
    'fin_allocations', 'fin_documents', 'party_addresses', 'parties', 'fin_dunning_steps', 'fin_dunning_policies', 'fin_dre_lines', 'fin_dre_layouts', 'fin_settings',
    'fin_bank_accounts', 'fin_cost_centers', 'fin_categories', 'access_profile_scopes', 'access_profile_grants', 'company_memberships', 'access_profiles',
    'tenant_memberships', 'companies'] as const;

  async function cleanup(): Promise<void> {
    const existing = (await admin.query<{ name: string }>('SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(\'public.\' || name) IS NOT NULL', [[...WRITTEN_TABLES]])).rows
      .map((row) => row.name);
    await admin.query('BEGIN');
    try {
      // Restrições adiadas conferidas na hora: senão ficam eventos pendentes e o ENABLE TRIGGER do fim é recusado.
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of existing) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      // Várias passadas: a ordem das chaves estrangeiras resolve sozinha (o que falha agora sai na próxima).
      for (let round = 0; round < 8; round += 1) {
        const pending: string[] = [];
        for (const table of existing) {
          await admin.query('SAVEPOINT limpa');
          try {
            await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
            await admin.query('RELEASE SAVEPOINT limpa');
          } catch (error) {
            await admin.query('ROLLBACK TO SAVEPOINT limpa');
            pending.push(`${table}: ${(error as Error).message}`);
          }
        }
        if (pending.length === 0) break;
        if (round === 7) throw new Error(`limpeza incompleta: ${pending.join(' | ')}`);
      }
      for (const table of existing) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM audit_trail WHERE tenant_id::text = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
    // Nada desta suíte sobra em tabela nenhuma com tenant_id (tabela nova gravada pelo teste aparece aqui).
    const leftovers = (await admin.query<{ table_name: string }>(`SELECT DISTINCT c.table_name FROM information_schema.columns AS c
        JOIN information_schema.tables AS t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id'`)).rows.map((row) => row.table_name);
    const remaining: string[] = [];
    for (const table of leftovers) {
      const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      if (rows[0]!.n > 0) remaining.push(`${table}=${rows[0]!.n}`);
    }
    if (remaining.length) throw new Error(`sobrou dado da suíte: ${remaining.join(', ')}`);
  }

  async function addMember(user: UserKey, company: string, profileId: string): Promise<void> {
    await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active') ON CONFLICT DO NOTHING",
      [randomUUID(), tenantId, users[user]]);
    await admin.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
      [randomUUID(), tenantId, company, users[user], COMPANY_ROLE[user], profileId]);
  }

  async function presetProfile(company: string, preset: string): Promise<string> {
    const rows = await admin.query<{ id: string }>('SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, company, preset]);
    return rows.rows[0]!.id;
  }

  async function customProfile(key: MatrixProfileKey): Promise<string> {
    const definition = profileDefinition(key, { contaX: ids.contaX!, comercial: ids.comercial! });
    const id = randomUUID();
    await asApp('INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, $4)', [id, tenantId, companyA, `${PROFILE_LABELS[key]} H2 ${run}`]);
    for (const grant of definition.grants) {
      await asApp('INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, tenantId, companyA, grant.resource, grant.actions, grant.ownOnly]);
    }
    if (definition.scopes.bankAccountIds !== 'all') {
      for (const scopeId of definition.scopes.bankAccountIds) {
        await asApp("INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'bank_account', $4)", [id, tenantId, companyA, scopeId]);
      }
    }
    if (definition.scopes.costCenterIds !== 'all') {
      for (const scopeId of definition.scopes.costCenterIds) {
        await asApp("INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'cost_center', $4)", [id, tenantId, companyA, scopeId]);
      }
    }
    return id;
  }

  async function statementLine(bankAccountId: string, amountCents: number, description: string): Promise<string> {
    const importId = randomUUID();
    const id = randomUUID();
    await admin.query(`INSERT INTO fin_statement_imports (id, tenant_id, company_id, bank_account_id, source, file_name, file_sha256, period_from, period_to,
        total_lines, new_lines, duplicate_lines, created_by) VALUES ($1, $2, $3, $4, 'ofx', 'h2.ofx', $5, '2026-12-05', '2026-12-05', 1, 1, 0, 'teste-h2')`,
    [importId, tenantId, companyA, bankAccountId, createHash('sha256').update(importId).digest('hex')]);
    await admin.query(`INSERT INTO fin_bank_transactions (id, tenant_id, company_id, bank_account_id, import_id, posted_on, amount_cents, description, dedupe_key, created_by)
        VALUES ($1, $2, $3, $4, $5, '2026-12-05', $6, $7, $8, 'teste-h2')`,
    [id, tenantId, companyA, bankAccountId, importId, amountCents, description, `hash:${createHash('sha256').update(id).digest('hex')}`]);
    return id;
  }

  /*
   * FIX-O15D: a data do lote é "hoje ou depois" no relógio DA EMPRESA (fuso de companies.timezone, F3-FUSO). Data fixa
   * no teste vence: '2026-12-20' passou a ser recusada (422 PAYMENT_BATCH_INPUT_INVALID) à 00h de 21/12 em Brasília
   * (CI #106, 03:19 UTC). Agora: hoje da empresa + 7 dias (folga para a suíte atravessar a meia-noite).
   */
  async function scheduledForBatch(company = companyA): Promise<string> {
    const zone = (await admin.query<{ timezone: string }>('SELECT timezone FROM companies WHERE id = $1', [company])).rows[0]!.timezone;
    const [year, month, day] = businessToday(new Date(), zone).split('-').map(Number) as [number, number, number];
    return new Date(Date.UTC(year, month - 1, day + 7)).toISOString().slice(0, 10);
  }

  const created = (reply: Reply, path: string): string => {
    expect(reply.status, JSON.stringify(reply)).toBeLessThan(300);
    const value = path.split('.').reduce<any>((node, part) => node?.[part], reply.data); // eslint-disable-line @typescript-eslint/no-explicit-any -- caminho no JSON
    expect(typeof value, path).toBe('string');
    return value as string;
  };

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino H2', 'active')", [tenantId, `h2-${run}`]);
    for (const [company, name] of [[companyA, 'Empresa A H2'], [companyB, 'Empresa B H2']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [company, tenantId, `h2-${company}`, name]);
      await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, company], company);
      await database.withTenantScope({ tenantId, companyId: company }, (tx) => provisionFinanceDefaults(tx, { tenantId, companyId: company }));
    }
    for (const user of USER_KEYS) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[user], `h2-${user}-${run}@exemplo.test`, `H2 ${user}`]);
    }
    // F5-A1: os 8 perfis prontos da F3 (a matriz do financeiro; os presets da F5 não têm financeiro).
    for (const preset of PRE_F5_PRESET_PROFILE_KEYS) await addMember(preset, companyA, await presetProfile(companyA, preset));
    await addMember('colega', companyA, await presetProfile(companyA, 'vendedor'));
    await addMember('donoB', companyB, await presetProfile(companyB, 'dono'));

    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '100000' },
      {
        moduleAccess: new InMemoryWorkspaceModuleAccessService(),
        billing: cobrancaComPlanoPara('business', [scopeA, scopeB]),
        // O financeiro inteiro no Postgres (sem backend → padrão do plugin: app.database, dz23_app com RLS).
        financeSetup: {}, financeTitles: {}, financeCashFlow: {}, financeDre: {}, financeRecurrences: {}, bankingStatements: {}, bankingReconciliation: {},
        paymentsCharges: { router: fakePaymentRouter(new FakePaymentProvider()), connections: NO_PAYMENT_CONNECTIONS },
        paymentsBatches: { partner: createBatchPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'none' }, connections: NO_PAYMENT_CONNECTIONS }) },
        bankingDda: { partner: createDdaPartnerResolver({ env: { PAYMENT_BOLETO_PROVIDER: 'none', PAYMENT_BATCH_PROVIDER: 'none' }, connections: NO_PAYMENT_CONNECTIONS }) },
        dunning: { channels: new StaticChannelResolver({}) },
      } as Parameters<typeof buildTestApp>[1],
    );
    await context.app.ready();

    // ---------------------------------------------------------------- cadastros (dono, pela API)
    ids.comercial = created(await call('dono', 'POST', '/api/finance/cost-centers', { idempotencyKey: key(), name: 'Comercial' }), 'costCenter.id');
    ids.administrativo = created(await call('dono', 'POST', '/api/finance/cost-centers', { idempotencyKey: key(), name: 'Administrativo' }), 'costCenter.id');
    ids.contaX = created(await call('dono', 'POST', '/api/finance/bank-accounts',
      { idempotencyKey: key(), name: 'Banco X', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 100_000 }), 'bankAccount.id');
    ids.contaY = created(await call('dono', 'POST', '/api/finance/bank-accounts',
      { idempotencyKey: key(), name: 'Banco Y', kind: 'corrente', openingDate: '2026-11-01', openingBalanceCents: 200_000 }), 'bankAccount.id');
    for (const custom of ['restrito_conta_x', 'restrito_centro_comercial', 'financeiro_sem_approve'] as const) await addMember(custom, companyA, await customProfile(custom));

    ids.cliente = randomUUID();
    await admin.query(`INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, email, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Maria Souza Lima', 'cpf', '52998224725', 'maria@cliente.test', '11987654321', $4, 'teste-h2', 'teste-h2')`,
    [ids.cliente, tenantId, companyA, users.dono]);
    await admin.query(`INSERT INTO party_addresses (tenant_id, company_id, party_id, kind, postal_code, street, number, district, city, state, created_by, updated_by)
      VALUES ($1, $2, $3, 'cobranca', '01001000', 'Rua A', '10', 'Centro', 'São Paulo', 'SP', 'teste-h2', 'teste-h2')`, [tenantId, companyA, ids.cliente]);

    // ---------------------------------------------------------------- títulos (dono, pela API; dono da parcela por ownerId)
    const vendas = defaultCategoryId(scopeA, 'vendas_produtos');
    const aluguel = defaultCategoryId(scopeA, 'aluguel');
    const title = async (name: string, body: Record<string, unknown>) => {
      const reply = await call('dono', 'POST', '/api/finance/documents', { idempotencyKey: key(), competenceDate: '2026-12-01', ...body });
      ids[name] = created(reply, 'document.document.id');
      ids[`${name}_parcela`] = (reply.data.document.installments as Array<{ id: string }>)[0]!.id;
    };
    const receber = (owner: string, allocations: unknown[], amountCents: number) => ({ direction: 'receber', partyId: ids.cliente, description: 'Venda H2', ownerId: owner,
      allocations, installments: [{ dueDate: '2026-12-20', amountCents }], expectedBankAccountId: ids.contaX });
    await title('tituloVendedor', receber(users.vendedor, [{ categoryId: vendas, costCenterId: ids.comercial, amountCents: 10_000 }], 10_000));
    await title('tituloColega', receber(users.colega, [{ categoryId: vendas, costCenterId: ids.comercial, amountCents: 25_000 }], 25_000));
    await title('tituloRateado', receber(users.dono, [{ categoryId: vendas, costCenterId: ids.comercial, amountCents: 6_000 },
      { categoryId: vendas, costCenterId: ids.administrativo, amountCents: 4_000 }], 10_000));
    const pagar = (center: string, account: string, amountCents: number, description: string) => ({ direction: 'pagar', description, allocations: [{ categoryId: aluguel, costCenterId: center, amountCents }],
      installments: [{ dueDate: '2026-12-20', amountCents }], expectedBankAccountId: account });
    await title('pagarY', pagar(ids.administrativo, ids.contaY, 5_000, 'Aluguel Y'));
    await title('pagarYPago', pagar(ids.administrativo, ids.contaY, 2_000, 'Tarifa Y'));
    await title('pagarX', pagar(ids.comercial, ids.contaX, 3_000, 'Aluguel X'));

    // Baixas: parte do título do colega na conta X; o pago da conta Y.
    ids.baixaColega = created(await call('dono', 'POST', `/api/finance/installments/${ids.tituloColega_parcela}/settle`,
      { paidOn: '2026-12-05', bankAccountId: ids.contaX, method: 'pix', principalCents: 5_000, idempotencyKey: key() }), 'settlement.id');
    created(await call('dono', 'POST', `/api/finance/installments/${ids.pagarYPago_parcela}/settle`,
      { paidOn: '2026-12-05', bankAccountId: ids.contaY, method: 'pix', idempotencyKey: key() }), 'settlement.id');
    ids.transferencia = created(await call('dono', 'POST', '/api/finance/transfers',
      { fromAccountId: ids.contaY, toAccountId: ids.contaX, amountCents: 7_000, transferDate: '2026-12-06', description: 'Reforço de caixa', idempotencyKey: key() }), 'transfer.id');

    // Cobranças (provedor de teste): a do colega e a do vendedor.
    ids.cobrancaColega = created(await call('dono', 'POST', `/api/finance/installments/${ids.tituloColega_parcela}/charges`, { kind: 'pix', idempotencyKey: key() }), 'charge.id');
    ids.cobrancaVendedor = created(await call('dono', 'POST', `/api/finance/installments/${ids.tituloVendedor_parcela}/charges`, { kind: 'pix', idempotencyKey: key() }), 'charge.id');

    // Mensagens da régua (formato da E7; o envio de verdade é da rotina): uma do colega, uma do vendedor.
    expect((await call('dono', 'GET', '/api/finance/dunning-policy')).status).toBe(200);
    const step = (await admin.query<{ id: string }>('SELECT id::text FROM fin_dunning_steps WHERE tenant_id = $1 AND company_id = $2 AND removed_at IS NULL ORDER BY 1 LIMIT 1', [tenantId, companyA])).rows[0];
    expect(step, 'a régua padrão tem passos').toBeDefined();
    for (const [name, installment] of [['mensagemColega', ids.tituloColega_parcela], ['mensagemVendedor', ids.tituloVendedor_parcela]] as const) {
      ids[name] = randomUUID();
      await admin.query(`INSERT INTO fin_dunning_messages (id, tenant_id, company_id, installment_id, step_id, party_id, channel, scheduled_for, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, 'email', '2026-12-18T11:00:00Z', 'teste-h2')`, [ids[name], tenantId, companyA, installment, step!.id, ids.cliente]);
    }

    // Extrato: uma linha em cada conta.
    ids.linhaX = await statementLine(ids.contaX, -1_590, 'TARIFA X');
    ids.linhaY = await statementLine(ids.contaY, -2_590, 'TARIFA Y');

    // Lote (financeiro monta da conta Y e manda para aprovação).
    const batch = await call('financeiro', 'POST', '/api/finance/payment-batches', { bankAccountId: ids.contaY, scheduledFor: await scheduledForBatch(), idempotencyKey: key(),
      items: [{ installmentId: ids.pagarY_parcela, method: 'pix_chave', target: 'fornecedor@exemplo.test' }] });
    ids.lote = created(batch, 'batch.id');
    ids.loteHash = batch.data.batch.itemsHash as string;
    expect((await call('financeiro', 'POST', `/api/finance/payment-batches/${ids.lote}/submit`, {})).status).toBe(200);
  }, 180_000);

  afterAll(async () => {
    try {
      try {
        const target = process.env.H2_MATRIZ_POSTGRES_MD;
        if (target) await writeReport(target);
      } finally {
        // Lote 16 (DeepSeek BAIXO): a limpeza roda mesmo se o relatório ou o close falharem.
        await context?.close().catch(() => undefined);
        await cleanup();
      }
    } finally {
      await database?.shutdown().catch(() => undefined);
      await appClient.end();
      await admin.end();
    }
  }, 120_000);

  async function writeReport(target: string): Promise<void> {
    const lines = [
      '# F3-H2 — Casos no PostgreSQL (perfil × rota × esperado × obtido)',
      '',
      'Gerado por `backend/tests/finance-access-matrix.integration.test.ts` (H2_MATRIZ_POSTGRES_MD) no banco descartável `dz23_f3_h2`,',
      'API inteira como `dz23_app` (RLS), perfis lidos do banco (8 prontos provisionados + 3 personalizados gravados com escopo).',
      '',
      `## 1. Portão no Postgres: ${gate.cells} células (perfil × rota), divergências: ${gate.problems.length}`,
      '',
      ...(gate.problems.length ? gate.problems.map((problem) => `- ${problem}`) : ['Nenhuma: cada perfil recebeu 403 exatamente nas rotas que a matriz nega (ver `matriz.md`).']),
      '',
      `Negadas pelo papel do vínculo antes do perfil (403 AUTH_PERMISSION_DENIED, papel "viewer" do somente leitura sem escrita no RBAC): ${gate.byRole}.`,
      'As demais negadas vieram do perfil (403 ACCESS_*).',
      ...(gate.readLikeByRole.length ? ['', `Observação: o somente leitura passa no perfil (charges.view) mas o papel "viewer" nega antes (403 AUTH_PERMISSION_DENIED) em: ${gate.readLikeByRole.map((route) => `\`${route}\``).join(', ')} (POST que só reconsulta a situação; falha fechada).`] : []),
      '',
      `## 2. Casos obrigatórios do plano: ${casos.length} verificações, ${casos.filter((item) => !item.ok).length} falhas`,
      '',
      '| Perfil | Caso | Rota | Esperado | Obtido | OK |',
      '| --- | --- | --- | --- | --- | --- |',
      ...casos.map((item) => `| ${item.perfil} | ${item.caso} | \`${item.rota}\` | ${item.esperado} | ${item.obtido} | ${item.ok ? 'sim' : '**NÃO**'} |`),
      '',
    ];
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, `${lines.join('\n')}\n`, 'utf8');
  }

  it('portão no Postgres: os 11 perfis lidos do banco × rotas F3 — nega exatamente o que a matriz nega', async () => {
    const concrete = (path: string) => path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => ({ provider: 'asaas', kind: 'pix', line: '1' } as Record<string, string>)[name] ?? randomUUID());
    for (const profile of MATRIX_PROFILE_KEYS) {
      for (const [route, row] of Object.entries(FINANCE_ACCESS_MATRIX)) {
        if (row.rule === 'public') continue;
        const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', string];
        // PATCH das configurações da empresa: a empresa da sessão (outra empresa responderia antes do perfil).
        const url = route === 'PATCH /api/companies/:id/settings' ? `/api/companies/${companyA}/settings` : concrete(path);
        const reply = await call(profile, method, url, method === 'GET' || method === 'DELETE' ? undefined : {});
        gate.cells += 1;
        const expected = expectedFor(profile, route);
        // Negado pelo perfil (ACCESS_*) ou, antes dele, pelo papel do vínculo (AUTH_PERMISSION_DENIED: o papel "viewer" do
        // somente leitura não tem escrita no RBAC). Os dois são 403 sem dado; a matriz só exige que o negado seja 403.
        const byRole = reply.status === 403 && reply.code === 'AUTH_PERMISSION_DENIED';
        const denied = (reply.status === 403 && reply.code.startsWith('ACCESS_')) || byRole;
        if (byRole) gate.byRole += 1;
        // A reconsulta da cobrança é leitura na A1 (charges.view), mas é POST: o papel "viewer" não escreve no RBAC e nega
        // antes do perfil (falha fechada; anotado em evidencias/F03/H2/README.md).
        if (byRole && profile === 'somente_leitura' && READ_LIKE_WRITES.includes(route)) { gate.readLikeByRole.push(route); continue; }
        if (expected.allowed === denied) gate.problems.push(`${profile} ${route}: esperado ${expected.label}, veio ${reply.status} ${reply.code}`);
        else if (reply.status >= 500 && reply.status !== 503) gate.problems.push(`${profile} ${route}: ${reply.status} ${reply.code}`);
      }
    }
    expect(gate.problems).toEqual([]);
    expect(gate.cells).toBeGreaterThan(1_200);
  }, 300_000);

  it('vendedor não vê título, cobrança, baixa, mensagem da régua nem total de colega', async () => {
    const list = await expectCall('vendedor', 'lista de títulos só com os seus', 'GET', '/api/finance/titles', { status: 200 });
    note('vendedor', 'títulos visíveis', 'GET /api/finance/titles', 'tituloVendedor', [...new Set((list.data.items as Array<{ documentId: string }>).map((item) => nameOf(item.documentId)))].join(','));
    note('vendedor', 'total soma só os seus (R$ 100,00) e partial', 'GET /api/finance/titles', '10000 partial=true', `${list.data.totals.amountCents} partial=${list.data.partial}`);
    const byParty = await expectCall('vendedor', 'títulos da pessoa só com os seus', 'GET', `/api/finance/parties/${ids.cliente}/titles`, { status: 200 });
    note('vendedor', 'total da ficha da pessoa sem o do colega', `GET /api/finance/parties/:cliente/titles`, '10000', String(byParty.data.totals.amountCents));
    await expectCall('vendedor', 'título do colega por id', 'GET', `/api/finance/documents/${ids.tituloColega}`, { status: 404 });
    await expectCall('vendedor', 'valor a pagar da parcela do colega', 'GET', `/api/finance/installments/${ids.tituloColega_parcela}/amount-due`, { status: 404 });
    await expectCall('vendedor', 'próprio título por id (controle)', 'GET', `/api/finance/documents/${ids.tituloVendedor}`, { status: 200 });
    // Baixa do colega: só aparece no detalhe do título (404 acima); estornar exige aprovar (403 antes de ler).
    await expectCall('vendedor', 'estornar a baixa do colega', 'POST', `/api/finance/settlements/${ids.baixaColega}/reverse`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, {});
    const paid = await expectCall('vendedor', 'títulos com baixa (parcial)', 'GET', '/api/finance/titles?status=parcial', { status: 200 });
    note('vendedor', 'baixa parcial do colega não aparece', 'GET /api/finance/titles?status=parcial', '0', String(paid.data.items.length));
    const charges = await expectCall('vendedor', 'lista de cobranças', 'GET', '/api/finance/charges', { status: 200 });
    note('vendedor', 'cobranças visíveis', 'GET /api/finance/charges', 'cobrancaVendedor', (charges.data.items as Array<{ id: string }>).map((item) => nameOf(item.id)).join(','));
    await expectCall('vendedor', 'cobrança do colega por id', 'GET', `/api/finance/charges/${ids.cobrancaColega}`, { status: [403, 404], code: ['ACCESS_OWN_ONLY', 'CHARGE_NOT_FOUND'] });
    await expectCall('vendedor', 'cobrar a parcela do colega', 'POST', `/api/finance/installments/${ids.tituloColega_parcela}/charges`,
      { status: [403, 404], code: ['ACCESS_OWN_ONLY', 'FINANCE_INSTALLMENT_NOT_FOUND'] }, { kind: 'pix', idempotencyKey: key() });
    const messages = await expectCall('vendedor', 'mensagens da régua', 'GET', '/api/finance/dunning/messages', { status: 200 });
    note('vendedor', 'mensagens visíveis', 'GET /api/finance/dunning/messages', 'mensagemVendedor', (messages.data.items as Array<{ id: string }>).map((item) => nameOf(item.id)).join(','));
    await expectCall('vendedor', 'régua da parcela do colega', 'GET', `/api/finance/installments/${ids.tituloColega_parcela}/dunning`, { status: [403, 404], code: ['ACCESS_OWN_ONLY', 'FINANCE_INSTALLMENT_NOT_FOUND'] });
    for (const url of ['/api/finance/balances', '/api/finance/cash-flow', '/api/finance/dre?from=2026-12&to=2026-12']) {
      await expectCall('vendedor', 'total da empresa (saldo, fluxo, DRE)', 'GET', url, { status: 403, code: ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY'] });
    }
    // Controle: o colega vê o dele e não o do vendedor.
    const colega = await expectCall('colega', 'lista do colega (controle)', 'GET', '/api/finance/titles', { status: 200 });
    note('colega', 'títulos visíveis ao colega', 'GET /api/finance/titles', 'tituloColega', [...new Set((colega.data.items as Array<{ documentId: string }>).map((item) => nameOf(item.documentId)))].join(','));
  });

  it('restrito ao centro "Comercial": não vê o título rateado com outro centro; DRE soma só o visível com partial: true', async () => {
    const list = await expectCall('restrito_centro_comercial', 'lista de títulos', 'GET', '/api/finance/titles', { status: 200 });
    const visible = [...new Set((list.data.items as Array<{ documentId: string }>).map((item) => nameOf(item.documentId)))].sort().join(',');
    note('restrito_centro_comercial', 'títulos visíveis (sem o rateado nem os do Administrativo)', 'GET /api/finance/titles', 'pagarX,tituloColega,tituloVendedor', visible);
    note('restrito_centro_comercial', 'lista avisa que é parcial', 'GET /api/finance/titles', 'true', String(list.data.partial));
    await expectCall('restrito_centro_comercial', 'título rateado Comercial/Administrativo por id', 'GET', `/api/finance/documents/${ids.tituloRateado}`, { status: 404 });
    await expectCall('restrito_centro_comercial', 'baixar a parcela do rateado', 'POST', `/api/finance/installments/${ids.tituloRateado_parcela}/settle`, { status: 404 },
      { paidOn: '2026-12-07', bankAccountId: ids.contaX, method: 'pix', idempotencyKey: key() });
    await expectCall('restrito_centro_comercial', 'centro Administrativo por id', 'GET', `/api/finance/cost-centers/${ids.administrativo}`, { status: 404 });
    const report = await expectCall('restrito_centro_comercial', 'DRE do mês', 'GET', '/api/finance/dre?from=2026-12&to=2026-12&basis=competencia', { status: 200 });
    const full = await expectCall('dono', 'DRE do mês (controle)', 'GET', '/api/finance/dre?from=2026-12&to=2026-12&basis=competencia', { status: 200 });
    const revenue = (body: Reply) => (body.data.report.lines as Array<{ key: string; totalCents: number }>).find((line) => line.key === 'receita_bruta')!.totalCents;
    note('restrito_centro_comercial', 'DRE com partial: true', 'GET /api/finance/dre', 'true', String(report.data.report.partial));
    note('dono', 'DRE da empresa inteira sem partial', 'GET /api/finance/dre', 'false', String(full.data.report.partial));
    note('restrito_centro_comercial', 'receita bruta só do visível (< empresa)', 'GET /api/finance/dre', 'menor', revenue(report) < revenue(full) ? 'menor' : `igual (${revenue(report)} × ${revenue(full)})`);
    note('restrito_centro_comercial', 'receita bruta não soma o rateado (só R$ 350,00 dos títulos do Comercial)', 'GET /api/finance/dre', '35000', String(revenue(report)));
    await expectCall('restrito_centro_comercial', 'DRE filtrado pelo centro de fora', 'GET', `/api/finance/dre?from=2026-12&to=2026-12&costCenterIds=${ids.administrativo}`,
      { status: 403, code: 'ACCESS_SCOPE_DENIED' });
  });

  it('restrito à conta X não vê saldo, extrato, conciliação, lote nem transferência da conta Y', async () => {
    const who = 'restrito_conta_x';
    const balances = await expectCall(who, 'saldos', 'GET', '/api/finance/balances', { status: 200 });
    note(who, 'saldo da conta Y fora', 'GET /api/finance/balances', 'false', String((balances.data.accounts as Array<{ bankAccountId: string }>).some((row) => row.bankAccountId === ids.contaY)));
    note(who, 'saldos avisam que é parcial', 'GET /api/finance/balances', 'true', String(balances.data.partial));
    await expectCall(who, 'fluxo da conta Y', 'GET', `/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia&bankAccountIds=${ids.contaY}`, { status: 404 });
    await expectCall(who, 'conta Y por id', 'GET', `/api/finance/bank-accounts/${ids.contaY}`, { status: 404 });
    const accounts = await expectCall(who, 'lista de contas', 'GET', '/api/finance/bank-accounts', { status: 200 });
    note(who, 'conta Y fora da lista', 'GET /api/finance/bank-accounts', 'false', String((accounts.data.items as Array<{ id: string }>).some((row) => row.id === ids.contaY)));
    await expectCall(who, 'extratos da conta Y', 'GET', `/api/finance/bank-accounts/${ids.contaY}/statements`, { status: 404 });
    await expectCall(who, 'lançamentos do extrato da conta Y', 'GET', `/api/finance/bank-transactions?bankAccountId=${ids.contaY}`, { status: 404 });
    const lines = await expectCall(who, 'lançamentos do extrato', 'GET', '/api/finance/bank-transactions', { status: 200 });
    note(who, 'só a linha da conta X', 'GET /api/finance/bank-transactions', 'linhaX', (lines.data.items as Array<{ id: string }>).map((row) => nameOf(row.id)).join(','));
    await expectCall(who, 'conciliação da conta Y', 'GET', `/api/finance/reconciliation?bankAccountId=${ids.contaY}`, { status: 404 });
    await expectCall(who, 'resumo da conciliação da conta Y', 'GET', `/api/finance/reconciliation/summary?bankAccountId=${ids.contaY}`, { status: 404 });
    await expectCall(who, 'ignorar a linha da conta Y', 'POST', '/api/finance/reconciliation/ignore', { status: 404, code: 'RECONCILIATION_TRANSACTION_NOT_FOUND' },
      { transactionId: ids.linhaY, reason: 'não é nosso' });
    const batchRec = await expectCall(who, 'lote da conciliação com a linha da conta Y', 'POST', '/api/finance/reconciliation/batch', { status: 200 },
      { items: [{ transactionId: ids.linhaY, suggestionIndex: 0 }] });
    note(who, 'item da conta Y volta ok:false', 'POST /api/finance/reconciliation/batch', 'ok=0 falhas=1', `ok=${batchRec.data.okCount} falhas=${batchRec.data.failedCount}`);
    const batches = await expectCall(who, 'lotes de pagamento', 'GET', '/api/finance/payment-batches', { status: 200 });
    note(who, 'lote da conta Y fora da lista', 'GET /api/finance/payment-batches', 'false', String((batches.data.items as Array<{ id: string }>).some((row) => row.id === ids.lote)));
    await expectCall(who, 'lote da conta Y por id', 'GET', `/api/finance/payment-batches/${ids.lote}`, { status: 404 });
    await expectCall(who, 'transferir da conta Y', 'POST', '/api/finance/transfers', { status: 403, code: 'FINANCE_SCOPE_DENIED' },
      { fromAccountId: ids.contaY, toAccountId: ids.contaX, amountCents: 100, transferDate: '2026-12-07', description: 'Tentativa', idempotencyKey: key() });
    await expectCall(who, 'estornar a transferência Y→X', 'POST', `/api/finance/transfers/${ids.transferencia}/reverse`, { status: [403, 404], code: ['FINANCE_SCOPE_DENIED', 'FINANCE_TRANSFER_NOT_FOUND'] },
      { reason: 'Tentativa de estorno' });
    const transfers = (await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM fin_transfers WHERE tenant_id = $1 AND company_id = $2', [tenantId, companyA])).rows[0]!.n;
    note(who, 'nada gravado (só a transferência do dono)', 'fin_transfers', '1', String(transfers));
  });

  it('contador lê e não escreve; somente leitura não vê lotes', async () => {
    for (const url of ['/api/finance/titles', '/api/finance/balances', '/api/finance/dre?from=2026-12&to=2026-12', '/api/finance/reconciliation', '/api/finance/payment-batches',
      '/api/finance/charges', '/api/finance/dunning/messages', `/api/finance/documents/${ids.tituloColega}`, `/api/finance/payment-batches/${ids.lote}`]) {
      await expectCall('contador', 'lê', 'GET', url, { status: 200 });
    }
    const before = (await admin.query<{ n: number }>('SELECT (SELECT count(*) FROM fin_documents WHERE tenant_id = $1) + (SELECT count(*) FROM fin_settlements WHERE tenant_id = $1) AS n', [tenantId])).rows[0]!.n;
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/api/finance/documents', { idempotencyKey: key(), direction: 'pagar', description: 'x', competenceDate: '2026-12-01', allocations: [{ categoryId: defaultCategoryId(scopeA, 'aluguel'), amountCents: 100 }], installments: [{ dueDate: '2026-12-20', amountCents: 100 }] }],
      ['POST', `/api/finance/installments/${ids.pagarX_parcela}/settle`, { paidOn: '2026-12-07', bankAccountId: ids.contaX, method: 'pix', idempotencyKey: key() }],
      ['POST', '/api/finance/transfers', { fromAccountId: ids.contaX, toAccountId: ids.contaY, amountCents: 100, transferDate: '2026-12-07', description: 'x', idempotencyKey: key() }],
      ['POST', '/api/finance/categories', { idempotencyKey: key(), name: 'Categoria do contador', kind: 'despesa' }],
      ['POST', '/api/finance/reconciliation/ignore', { transactionId: ids.linhaX, reason: 'contador' }],
      ['POST', '/api/finance/payment-batches', { bankAccountId: ids.contaX, scheduledFor: await scheduledForBatch(), idempotencyKey: key(), items: [{ installmentId: ids.pagarX_parcela, method: 'pix_chave', target: 'a@b.test' }] }],
      ['POST', `/api/finance/installments/${ids.pagarX_parcela}/charges`, { kind: 'pix', idempotencyKey: key() }],
      ['POST', `/api/finance/payment-batches/${ids.lote}/approve`, { itemsHash: ids.loteHash }],
      ['PATCH', '/api/finance/settings', { defaultFineBp: 200 }],
    ];
    for (const [method, url, payload] of writes) {
      await expectCall('contador', 'não escreve', method as 'POST' | 'PATCH', url, { status: 403, code: 'ACCESS_ACTION_DENIED' }, payload);
    }
    const after = (await admin.query<{ n: number }>('SELECT (SELECT count(*) FROM fin_documents WHERE tenant_id = $1) + (SELECT count(*) FROM fin_settlements WHERE tenant_id = $1) AS n', [tenantId])).rows[0]!.n;
    note('contador', 'nada gravado (títulos + baixas)', 'fin_documents + fin_settlements', String(before), String(after));

    for (const url of ['/api/finance/payment-batches', `/api/finance/payment-batches/${ids.lote}`, '/api/finance/dda', '/api/finance/approval-policies']) {
      await expectCall('somente_leitura', 'não vê lotes', 'GET', url, { status: 403, code: 'ACCESS_ACTION_DENIED' });
    }
    await expectCall('somente_leitura', 'lê títulos (controle)', 'GET', '/api/finance/titles', { status: 200 });
  });

  it('financeiro sem aprovar não aprova lote nem renegocia (o lote continua aguardando aprovação)', async () => {
    const who = 'financeiro_sem_approve';
    await expectCall(who, 'aprovar o lote', 'POST', `/api/finance/payment-batches/${ids.lote}/approve`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, { itemsHash: ids.loteHash });
    await expectCall(who, 'recusar o lote', 'POST', `/api/finance/payment-batches/${ids.lote}/reject`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, { reason: 'não quero' });
    await expectCall(who, 'renegociar', 'POST', '/api/finance/renegotiations', { status: 403, code: 'ACCESS_ACTION_DENIED' },
      { installmentIds: [ids.tituloVendedor_parcela], adjustmentCents: 0, reason: 'Renegociação H2', installments: [{ dueDate: '2027-01-20', amountCents: 10_000 }], idempotencyKey: key() });
    await expectCall(who, 'estornar baixa', 'POST', `/api/finance/settlements/${ids.baixaColega}/reverse`, { status: 403, code: 'ACCESS_ACTION_DENIED' }, { reason: 'Estorno H2', idempotencyKey: key() });
    const batch = await expectCall('dono', 'situação do lote (controle)', 'GET', `/api/finance/payment-batches/${ids.lote}`, { status: 200 });
    note(who, 'lote continua aguardando aprovação', 'GET /api/finance/payment-batches/:lote', 'aguardando_aprovacao', String(batch.data.batch.status));
    await expectCall(who, 'lê o lote (controle: tem ver)', 'GET', `/api/finance/payment-batches/${ids.lote}`, { status: 200 });
  });

  it('ninguém da empresa B (mesmo inquilino) vê nada da A por id direto: 404', async () => {
    const who = 'donoB';
    const direct: Array<[string, string, unknown?]> = [
      ['GET', `/api/finance/documents/${ids.tituloColega}`],
      ['GET', `/api/finance/installments/${ids.tituloColega_parcela}/amount-due`],
      ['POST', `/api/finance/installments/${ids.tituloColega_parcela}/settle`, { paidOn: '2026-12-07', bankAccountId: ids.contaX, method: 'pix', idempotencyKey: key() }],
      ['GET', `/api/finance/charges/${ids.cobrancaColega}`],
      ['GET', `/api/finance/installments/${ids.tituloColega_parcela}/dunning`],
      ['GET', `/api/finance/payment-batches/${ids.lote}`],
      ['GET', `/api/finance/bank-accounts/${ids.contaX}`],
      ['GET', `/api/finance/bank-accounts/${ids.contaX}/statements`],
      ['GET', `/api/finance/bank-transactions?bankAccountId=${ids.contaX}`],
      ['GET', `/api/finance/reconciliation?bankAccountId=${ids.contaX}`],
      ['GET', `/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia&bankAccountIds=${ids.contaX}`],
      ['GET', `/api/finance/cost-centers/${ids.comercial}`],
      ['POST', `/api/finance/transfers/${ids.transferencia}/reverse`, { reason: 'Outra empresa' }],
      ['POST', '/api/finance/reconciliation/ignore', { transactionId: ids.linhaX, reason: 'outra empresa' }],
    ];
    for (const [method, url, payload] of direct) {
      await expectCall(who, 'id da empresa A', method as 'GET' | 'POST', url, { status: 404 }, payload);
    }
    const titles = await expectCall(who, 'lista de títulos da B', 'GET', '/api/finance/titles', { status: 200 });
    note(who, 'nenhum título da A na lista da B', 'GET /api/finance/titles', '0', String(titles.data.total));
    const charges = await expectCall(who, 'lista de cobranças da B', 'GET', '/api/finance/charges', { status: 200 });
    note(who, 'nenhuma cobrança da A na lista da B', 'GET /api/finance/charges', '0', String(charges.data.items.length));
  });
});
