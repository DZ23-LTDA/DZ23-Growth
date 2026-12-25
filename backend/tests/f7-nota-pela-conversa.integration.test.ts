import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { DrizzleInboxRepository } from '../api/src/inbox/drizzle-inbox.repository.js';
import { type LedgerSqlClient, PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { NFE_RULE, NOW, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F7 JUNCAO-W2: a trava de 2027 na nota pela conversa, por HTTP e no Postgres. A conversa chama a mesma emissão da tela de vendas; aqui se
 * confere que ela não é um caminho por fora. O cálculo é o motor real com regras SINTETICAS; o emissor é falso e conta as chamadas.
 *
 * Nesta cópia quem recusa é o motor: falta a alíquota de 2027 na fonte (422). A trava de liberação (409 FISCAL_RELEASE_BLOCKED, R27-A1) ainda
 * não está aqui. No merge com a R27 este teste fica vermelho de propósito: troque LOCK pela resposta dela.
 */
const LOCK = { status: 422, code: 'TAX_CALCULATION_GAPS' };
vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });
const SECRET = 'placeholder-jwt-secret-at-least-32-chars';

/** Só o que este teste lê das respostas (painel, venda e prévia). */
interface Payload { actions?: Record<string, { key: string }>; record?: { id: string }; previewHash?: string }

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7: trava de 2027 na nota pela conversa, por HTTP', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let fiscal: Awaited<ReturnType<typeof salesFiscalHarness>>;
  let scope: { tenantId: string; companyId: string };
  let call: (method: string, path: string, body?: object, key?: string) => Promise<{ status: number; data: Payload; code: string | undefined }>;
  let base = '';
  let itemId = '';

  beforeAll(async () => {
    await admin.connect();
    scope = (await createTenantWithCompanies(admin, 'f7-nota-2027', 1)).scopes[0]!;
    fiscal = await salesFiscalHarness(scope);
    // `{}` e `undefined` = o padrão de produção (Postgres), não a memória do app de teste.
    context = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000' }, {
      sales: {}, crm: {}, parties: {}, establishments: {}, fiscalProfile: {}, financeTitles: {}, financeSetup: {}, paymentsBatches: {}, bankingDda: {}, paymentsCharges: {},
      fiscalDocuments: { providers: fiscal.providers, quota: fiscal.quota, clock: { now: () => new Date(NOW) } }, fiscalPreview: { service: fiscal.preview },
      salesFiscal: { sources: undefined, links: undefined, drafts: fiscal.drafts, issuer: async () => null },
    } as unknown as Parameters<typeof buildTestApp>[1]);
    const { dono } = PRESET_PROFILES;
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({ profileId: 'teste', profileName: dono.name, isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    vi.spyOn(context.app.billing.licenses, 'validateLicense').mockResolvedValue({ allowed: true } as Awaited<ReturnType<typeof context.app.billing.licenses.validateLicense>>);
    Object.assign(context.app.inbox, { repository: new DrizzleInboxRepository(context.database) });

    const { database } = context;
    const [user, queue, contact, conversation] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const party = await database.withTenantScope(scope, (tx) => new DrizzlePartiesRepository(database).create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: '11222333000181' }, stateRegistration: '110042490114', stateRegistrationUf: 'SP', taxpayerIndicator: 'contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, 'teste'));
    itemId = (await database.withTenantScope(scope, (tx) => new DrizzleCatalogRepository(database).create(tx, scope, { type: 'produto', format: 'simples', name: 'Caneca SINTETICA', sku: `CAN-${scope.companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 4990, fiscal: { ncm: '94036000', origin: 0 } }, 'teste'))).id;
    const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
    const place = await database.withTenantScope(scope, (tx) => stock.resolveDefaultSalesLocation(tx, scope, 'teste', null));
    await database.withTenantScope(scope, (tx) => stock.post(tx, scope, 'teste', [{ kind: 'entry', productId: itemId, locationId: place.id, lotId: null, qtyMilli: 10_000, valueCents: 10_000, origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura:${randomUUID()}`, reason: 'SINTETICO' }]));
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.company_establishments (id, tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, $3, true, 'Matriz SINTETICA', '12345678000195', 'America/Sao_Paulo', 'teste:f7', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')`, [MATRIZ, scope.tenantId, scope.companyId]);
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Pessoa SINTETICA', 'active')", [user, `f7-${user}@exemplo.test`]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", [scope.tenantId, user]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'company_owner', 'active')", [scope.tenantId, scope.companyId, user]);
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name, routing_mode, max_concurrent_per_agent, timezone, active) VALUES ($1, $2, $3, 'Fila SINTETICO', 'manual', 5, 'UTC', true)", [queue, scope.tenantId, scope.companyId]);
    await admin.query(`INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, party_id, party_link_status, party_linked_by, party_linked_at, created_at, updated_at)
      VALUES ($1::uuid, $2, $3, 'meta_whatsapp', $1::text, 'Pessoa SINTETICA', $4, 'confirmado', 'teste', now(), now(), now())`, [contact, scope.tenantId, scope.companyId, party.id]);
    await admin.query(`INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, customer_name, channel, status, priority, version, unread_count, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'SINTETICO', 'meta_whatsapp', 'open', 'normal', 1, 0, now(), now())`, [conversation, scope.tenantId, scope.companyId, contact, queue]);

    await context.app.listen({ port: 0, host: '127.0.0.1' });
    const origin = `http://127.0.0.1:${String((context.app.server.address() as { port: number }).port)}`;
    const issued = Math.floor(Date.now() / 1_000);
    const token = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test')
      .setAudience('dz23-api-test').setSubject(user).setIssuedAt(issued).setExpirationTime(issued + 3_600).sign(new TextEncoder().encode(SECRET));
    base = `/api/inbox/v2/conversations/${conversation}`;
    call = async (method, path, body, key) => {
      const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'idempotency-key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const json = await response.json() as { data?: Payload; error?: { code?: string } };
      return { status: response.status, data: json.data ?? {}, code: json.error?.code };
    };
  });
  // O estabelecimento tem número fixo no cálculo de teste: sem limpar, `f7-confirmacao-nota` não consegue criar o dele no mesmo banco.
  afterAll(async () => { await context?.close().catch(() => undefined); const left = scope ? await wipeTenant(admin, [scope]) : []; await admin.end(); expect(left).toEqual([]); });

  const keyOf = async (action: string) => (await call('GET', `${base}/panel`)).data.actions?.[action]?.key;
  const sell = async (issueDate: string) => {
    const sale = await call('POST', `${base}/actions/sale`, { items: [{ itemId, quantity: '1', unitPriceCents: 4990 }], fiscalOperationRuleId: NFE_RULE, issueDate }, await keyOf('sale'));
    expect(sale, JSON.stringify(sale.code)).toMatchObject({ status: 201 });
    return sale.data.record?.id;
  };
  const written = async () => {
    await adminCompanyScope(admin, scope);
    const { rows: [row] } = await admin.query(`SELECT (SELECT count(*) FROM public.fiscal_documents WHERE company_id::text = $1)::int AS notas,
      (SELECT count(*) FROM public.inbox_conversation_links WHERE company_id::text = $1 AND kind = 'nota')::int AS vinculos`, [scope.companyId]);
    return { ...row, envios: fiscal.provider.issued.length };
  };

  it('venda de 2027: a prévia e a nota são recusadas, e nada é gravado, vinculado nem enviado; a de 2026, na mesma conversa, sai', async () => {
    const blocked = { saleId: await sell('2027-01-04'), type: 'nfe' };
    expect(await call('POST', `${base}/actions/invoice-preview`, blocked)).toMatchObject(LOCK);
    expect(await call('POST', `${base}/actions/invoice`, { ...blocked, previewHash: 'b'.repeat(64) }, await keyOf('invoice'))).toMatchObject(LOCK);
    expect(await written()).toEqual({ notas: 0, vinculos: 0, envios: 0 });

    // Controle: só a data muda. Sem ele, qualquer 4xx passaria por trava.
    const open = { saleId: await sell('2026-12-10'), type: 'nfe' };
    const preview = await call('POST', `${base}/actions/invoice-preview`, open);
    expect(preview.status, JSON.stringify(preview.code)).toBe(200);
    expect(await call('POST', `${base}/actions/invoice`, { ...open, previewHash: preview.data.previewHash }, await keyOf('invoice'))).toMatchObject({ status: 201 });
    expect(await written()).toEqual({ notas: 1, vinculos: 1, envios: 1 });
  });
});
