import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { SelectingAuditTrailRepository } from '../api/src/audit-trail/selecting-audit-trail.repository.js';
import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { DispatchError } from '../api/src/function-catalog/dispatcher.js';
import { type LedgerSqlClient, PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/parties.repository.js';
import { buildTestApp } from './helpers/app.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { companyRows, seedPeopleAndPlan } from './helpers/f7-api-v1-real.js';
import { validEnv } from './helpers/env.js';
import { wipeTenant } from './helpers/f7-consultas-dados.js';
import { EMITIR, FICHAS, GRUPOS } from './helpers/f7-fichas-acao.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { authorizedOutcome, outcome } from './helpers/fiscal-issuance-fakes.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { NFE_RULE, NOW, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { ConnectionOperations } from '../api/src/function-catalog/confirm.service.js';
import type { DispatchPrincipal } from '../api/src/function-catalog/dispatcher.js';
import type * as KeyedRoutes from '../api/src/function-catalog/keyed-routes.js';
import type { OperationView } from '../api/src/function-catalog/outcome.service.js';

/*
 * F7-K4: a NOTA pedida por uma IA, pela rota da tela de vendas, no Postgres. O cálculo é o motor real com regras SINTETICAS; o emissor é falso, conta
 * os envios e pode ficar mudo como a SEFAZ. Dados SINTETICOS, nenhuma rede.
 */
vi.mock('../api/src/function-catalog/keyed-routes.js', async (original) => {
  const { KEYED_ROUTES } = await original<typeof KeyedRoutes>();
  return { KEYED_ROUTES: { ...KEYED_ROUTES, 'POST /api/sales/:saleId/fiscal-documents': 'idempotencyKey', 'POST /api/sales/documents/:id/convert': 'idempotencyKey' } };
});
vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
const API = 'http://localhost:3333/api/v1';
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL'])('F7-K4: nota pedida por uma IA', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const connection = randomUUID();
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let fiscal: Awaited<ReturnType<typeof salesFiscalHarness>>;
  let scope: { tenantId: string; companyId: string };
  let second: typeof scope;
  let trailDatabase: DatabaseService | undefined;
  let operations: ConnectionOperations;
  let ana = '';
  let itemId = '';
  let partyId = '';

  const rows = (text: string, ...values: unknown[]) => companyRows(admin, scope, text, ...values) as Promise<Json[]>;
  const SCOPES = ['consultar', 'vender_cobrar', 'fiscal'].map((group) => `grupo:${group}`) as DispatchPrincipal['scopes'][number][];
  const principal = (): DispatchPrincipal => ({ tokenId: 'token-SINTETICO', grantId: connection, clientId: 'https://x.exemplo/app', scopes: SCOPES, resource: API, expiresAt: new Date(Date.now() + 600_000), actor: { id: ana } as never, membershipContext: { ...scope } as never });
  const caller = () => ({ requestId: `envio-${randomUUID()}` });
  const prepare = (key: string, input: object) => operations.prepare(principal(), key, input, `chave-${randomUUID()}`, caller());
  const confirm = ({ pedido, resumo, valorCents, previewHash }: OperationView) => operations.confirm(principal(), { pedido, resumo, valorCents, previewHash }, caller());
  const status = ({ pedido }: OperationView) => operations.status(principal(), pedido);
  const notes = (saleId: string) => rows("SELECT id::text AS id, provider_status AS status FROM public.fiscal_documents WHERE company_id::text = $1 AND origin_id::text = $2", scope.companyId, saleId);
  const sale = async (): Promise<string> => {
    const answer = await context.app.inject({ method: 'POST', url: '/api/sales/documents', headers: { authorization: `Bearer ${await token()}` }, payload: { kind: 'venda', partyId, issueDate: '2026-12-10', fiscalOperationRuleId: NFE_RULE, items: [{ itemId, quantity: '1', unitPriceCents: 4_990 }], idempotencyKey: `k4-${randomUUID()}` } });
    expect(answer.statusCode, answer.body).toBe(201);
    return answer.json().data.id;
  };
  const token = async () => {
    return new SignJWT({ tenantId: scope.tenantId, role: 'tenant_owner', allowedRoles: ['tenant_owner'], allowedCompanyIds: [scope] }).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ana).setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  };
  const nfe = (saleId: string) => ({ params: { saleId }, body: { type: 'nfe' } });

  beforeAll(async () => {
    await admin.connect();
    const { scopes: [a, b] } = await createTenantWithCompanies(admin, 'f7-k4-nota', 2);
    [scope, second] = [a!, b!];
    ana = (await seedPeopleAndPlan(admin, a!, b!)).ana;
    fiscal = await salesFiscalHarness(scope);
    const config = ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL! }));
    trailDatabase = new DatabaseService(config);
    const trail = new SelectingAuditTrailRepository(config, trailDatabase);
    // `{}` e `undefined` = o padrão de produção (Postgres), não a memória do app de teste.
    context = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '30000', DATABASE_STATEMENT_TIMEOUT: '20000', RATE_LIMIT_MAX: '100000' }, {
      sales: {}, crm: {}, parties: {}, establishments: {}, fiscalProfile: {}, financeTitles: {}, financeSetup: {}, paymentsBatches: {}, bankingDda: {}, paymentsCharges: {}, oauthServer: {},
      // A trilha de verdade: a origem é gravada pela consulta no banco, não pela memória do app de teste.
      auditTrailRepository: trail,
      fiscalDocuments: { providers: fiscal.providers, quota: fiscal.quota, clock: { now: () => new Date(NOW) } }, fiscalPreview: { service: fiscal.preview },
      salesFiscal: { sources: undefined, links: undefined, drafts: fiscal.drafts, issuer: async () => null },
    } as unknown as Parameters<typeof buildTestApp>[1]);
    const { app, database } = context;
    const real = app.getFunctionCatalog.bind(app);
    Object.assign(app, { getFunctionCatalog: () => { const catalog = real(); return { ...catalog, get: (key: string) => FICHAS.get(key) ?? catalog.get(key) }; } });
    operations = app.connectionOperations;
    await app.ready();

    await companyRows(admin, scope, 'SELECT dz23_private.provision_company_access_presets($1, $2)', scope.tenantId, scope.companyId);
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    partyId = (await database.withTenantScope(scope, (tx) => new DrizzlePartiesRepository(database).create(tx, scope, {
      kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', document: { kind: 'cnpj', value: '11222333000181' }, stateRegistration: '110042490114', stateRegistrationUf: 'SP', taxpayerIndicator: 'contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua A', number: '10', district: 'Centro', city: 'São Paulo', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, 'teste'))).id;
    itemId = (await database.withTenantScope(scope, (tx) => new DrizzleCatalogRepository(database).create(tx, scope, { type: 'produto', format: 'simples', name: 'Caneca SINTETICA', sku: `CAN-${scope.companyId.slice(0, 8)}`, unit: 'UN', salePriceCents: 4990, fiscal: { ncm: '94036000', origin: 0 } }, 'teste'))).id;
    const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
    const place = await database.withTenantScope(scope, (tx) => stock.resolveDefaultSalesLocation(tx, scope, 'teste', null));
    await database.withTenantScope(scope, (tx) => stock.post(tx, scope, 'teste', [{ kind: 'entry', productId: itemId, locationId: place.id, lotId: null, qtyMilli: 100_000, valueCents: 100_000, origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura:${randomUUID()}`, reason: 'SINTETICO' }]));
    await rows(`INSERT INTO public.company_establishments (id, tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, $3, true, 'Matriz SINTETICA', '12345678000195', 'America/Sao_Paulo', 'teste:f7', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000')`, MATRIZ, scope.tenantId, scope.companyId);
    const client = randomUUID();
    const pairs = [...GRUPOS, 'consultar.vendas', 'consultar.fiscal'].filter((pair) => /^(vender_cobrar|fiscal|consultar)\./u.test(pair)).sort();
    await rows(`INSERT INTO public.oauth_clients (id, tenant_id, company_id, kind, client_id, name, redirect_uris, refresh_allowed, created_by) VALUES ($1::uuid, $2, $3, 'cimd', 'https://x.exemplo/' || $1::text, 'Assistente SINTETICO', '["https://x.exemplo/r"]', true, $4)`, client, scope.tenantId, scope.companyId, ana);
    await rows(`INSERT INTO public.oauth_grants (id, tenant_id, company_id, user_id, client_ref, client_id, scopes, resource, refresh_allowed, created_by) VALUES ($1, $2, $3, $4, $5::uuid, 'https://x.exemplo/' || $5::text, $7::jsonb, $6, true, $4)`, connection, scope.tenantId, scope.companyId, ana, client, API, JSON.stringify(SCOPES));
    await rows('INSERT INTO public.connection_permissions (id, tenant_id, company_id, grant_id, owner_id, allowed, catalog_version, created_by, updated_by) VALUES ($1, $2, $3, $1, $4, $5, 1, $4, $4)', connection, scope.tenantId, scope.companyId, ana, pairs);
  });
  beforeEach(() => { fiscal.provider.issueScript = (_reference, type) => authorizedOutcome(type); });
  // O estabelecimento tem número fixo no cálculo de teste: sem limpar, o próximo arquivo não consegue criar o dele.
  afterAll(async () => { await context?.close().catch(() => undefined); await trailDatabase?.shutdown().catch(() => undefined); const left = scope ? await wipeTenant(admin, [scope, second]) : []; await admin.end(); expect(left).toEqual([]); });

  it('NOTA: preparar só calcula; 10 confirmações juntas emitem uma nota, com a origem na trilha', async () => {
    const saleId = await sale();
    const sent = fiscal.provider.issued.length;
    const view = await prepare(EMITIR.key, nfe(saleId));
    expect(view).toMatchObject({ situacao: 'aguardando', valorCents: 4_990, desfaz: false });
    expect([fiscal.provider.issued.length - sent, await notes(saleId)]).toEqual([0, []]);

    const answers = await Promise.all(Array.from({ length: 10 }, () => confirm(view)));
    expect(answers[0], JSON.stringify(answers[0])).toMatchObject({ situacao: 'concluida', resultado: { status: 201 } });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(fiscal.provider.issued.length - sent).toBe(1);
    expect(await notes(saleId)).toMatchObject([{ status: 'autorizado' }]);
    const origins = await rows('SELECT via_connection_id::text AS conexao, via_function_key AS funcao FROM public.audit_trail WHERE via_operation_id::text = $1', view.pedido);
    expect(origins.length).toBeGreaterThan(0);
    expect(origins.every((row) => row.conexao === connection && row.funcao === EMITIR.key)).toBe(true);
  });

  it('a IA não escolhe o código da prévia da nota', async () => {
    const saleId = await sale();
    const forged = await prepare(EMITIR.key, { params: { saleId }, body: { type: 'nfe', previewHash: 'f'.repeat(64) } });
    expect(await confirm(forged)).toMatchObject({ situacao: 'concluida' });
  });

  it('a SEFAZ não respondeu: incerto, uma nota só, nenhum envio de novo; quando ela responde, a consulta conta o fim', async () => {
    const saleId = await sale();
    const sent = fiscal.provider.issued.length;
    fiscal.provider.issueScript = () => new ProviderError('FISCAL_PROVIDER_TIMEOUT');
    const view = await prepare(EMITIR.key, nfe(saleId));
    const first = await confirm(view);
    expect(first, JSON.stringify(first)).toMatchObject({ situacao: 'incerto' });
    for (let turn = 0; turn < 3; turn += 1) {
      expect(await confirm(view)).toMatchObject({ situacao: 'incerto' });
      expect(await status(view)).toMatchObject({ situacao: 'incerto' });
    }
    expect(fiscal.provider.issued.length - sent).toBe(1);
    const [note] = await notes(saleId);
    expect(await notes(saleId)).toHaveLength(1);

    fiscal.provider.consultScript = (_reference, type) => authorizedOutcome(type);
    const checked = await context.app.inject({ method: 'POST', url: `/api/fiscal/v2/documents/${note.id}/refresh`, headers: { authorization: `Bearer ${await token()}` }, payload: {} });
    expect(checked.statusCode, checked.body).toBeLessThan(300);
    expect(await status(view)).toMatchObject({ situacao: 'concluida' });
    expect(fiscal.provider.issued.length - sent).toBe(1);
  });

  it('F7-FIX-K4 (achado 8): o pedido ficou incerto e outra pessoa emitiu a nota da mesma venda: não é dado como feito pela IA', async () => {
    const saleId = await sale();
    const view = await prepare(EMITIR.key, nfe(saleId));
    const { dispatcher } = operations as unknown as { dispatcher: { dispatch: (...args: unknown[]) => Promise<unknown> } };
    const lost = vi.spyOn(dispatcher, 'dispatch').mockImplementationOnce(async () => { throw new DispatchError('FUNCTION_UNFINISHED', { outcome: 'incerto' }); });
    try {
      expect(await confirm(view)).toMatchObject({ situacao: 'incerto' });
    } finally {
      lost.mockRestore();
    }
    const headers = { authorization: `Bearer ${await token()}` };
    const { preview } = (await context.app.inject({ method: 'POST', url: `/api/sales/${saleId}/fiscal-documents/preview`, headers, payload: { type: 'nfe' } })).json().data;
    const other = await context.app.inject({ method: 'POST', url: `/api/sales/${saleId}/fiscal-documents`, headers, payload: { type: 'nfe', previewHash: preview.previewHash, idempotencyKey: `outra-${randomUUID()}` } });
    expect(other.statusCode, other.body).toBe(201);
    expect(await notes(saleId)).toMatchObject([{ status: 'autorizado' }]);
    expect(await status(view)).toMatchObject({ situacao: 'incerto' });
  });

  it('a SEFAZ recusou a nota: a rota responde bem, e o pedido diz que não foi feito', async () => {
    const saleId = await sale();
    fiscal.provider.issueScript = () => outcome('rejeitada');
    const view = await prepare(EMITIR.key, nfe(saleId));
    expect(await confirm(view)).toMatchObject({ situacao: 'falhou' });
    expect(await status(view)).toMatchObject({ situacao: 'falhou' });
    expect(await notes(saleId)).toMatchObject([{ status: 'rejeitada' }]);
  });

  it('a venda mudou de situação depois da prévia: a nota não sai', async () => {
    const saleId = await sale();
    const view = await prepare(EMITIR.key, nfe(saleId));
    const canceled = await context.app.inject({ method: 'POST', url: `/api/sales/documents/${saleId}/cancel`, headers: { authorization: `Bearer ${await token()}` }, payload: { reason: 'SINTETICO' } });
    expect(canceled.statusCode, canceled.body).toBe(200);
    const sent = fiscal.provider.issued.length;
    // Triagem 18: a recusa exata. A prévia é refeita antes de executar, e a venda cancelada já não a deixa sair.
    await expect(confirm(view)).rejects.toMatchObject({ code: 'OPERATION_PREVIEW_REFUSED', statusCode: 409 });
    expect(fiscal.provider.issued.length - sent).toBe(0);
    expect(await notes(saleId)).toEqual([]);
  });
});
