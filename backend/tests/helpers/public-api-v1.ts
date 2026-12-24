import { PRESET_PROFILES } from '../../api/src/access-control/presets.js';
import { CatalogService, InMemoryCatalogRepository, inMemoryCatalogBackend } from '../../api/src/catalog/index.js';
import { InMemoryFinancePartyReader } from '../../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../../api/src/finance/setup/default-chart.js';
import { inMemoryFinanceSetupBackend } from '../../api/src/finance/setup/setup.service.js';
import { inMemoryFiscalIssuanceBackend } from '../../api/src/fiscal/issuance/index.js';
import { InMemoryStockLedgerRepository } from '../../api/src/inventory/ledger/index.js';
import { InMemoryOAuthRepository } from '../../api/src/oauth-server/in-memory-oauth.repository.js';
import { s256Challenge } from '../../api/src/oauth-server/pkce.js';
import { InMemoryPartiesRepository, inMemoryPartiesStore } from '../../api/src/parties/index.js';
import { inMemoryFinanceTitlesBackend } from '../../api/src/plugins/finance-titles.js';
import { inMemoryInventoryV2Backend } from '../../api/src/plugins/inventory-v2.js';
import { registerPublicApiV1 } from '../../api/src/plugins/public-api-v1.js';
import { InMemoryPricingRepository } from '../../api/src/pricing/index.js';
import { PUBLIC_API_V1_DELEGATED_ROUTES } from '../../api/src/public-api/v1/catalog.js';
import { InMemoryIdempotencyStore } from '../../api/src/public-api/v1/idempotency.js';
import { MemoryRateWindowStore, SharedRateLimiter } from '../../api/src/public-api/v1/rate-limit.js';
import { screenHandlersOf } from '../../api/src/public-api/v1/screen-handlers.js';
import { decideAccess } from '../../api/src/access-control/access-policy.js';
import { buildReportResult, metricLookupOf, reportFiltersSchema } from '../../api/src/reports/engine/index.js';
import { inMemorySalesStore } from '../../api/src/sales/sales.service.js';
import { InMemoryWorkspaceModuleAccessService } from '../../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_MEMBER_IDS, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './access-members.js';
import { buildTestApp } from './app.js';
import { cobrancaComPlano } from './entitlements.js';
import { FakeFiscalProvider, SINTETICO_EST, calculations, fakeComposer, fakeQuota, fakeResolver } from './fiscal-issuance-fakes.js';
import { RecordingCommissionsPort, RecordingReceivablesPort } from './sales-test-ports.js';

import type { EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { AuditSink } from '../../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../../api/src/database/connection/client.js';
import type { DeveloperApiKeyPermission } from '../../api/src/developer/index.js';
import type { FiscalDocumentRow } from '../../api/src/fiscal/issuance/index.js';
import type { PublicApiV1Dependencies } from '../../api/src/plugins/public-api-v1.js';
import type { AnyLibraryReport } from '../../api/src/reports/engine/index.js';
import type { AccessTestMember } from './access-members.js';

/*
 * F7-C2: a API v1 sobre o app de teste inteiro (buildApp), sem banco: telas, servidor OAuth e chaves são os de verdade, com armazenamento em
 * memória. Pessoas = os 7 perfis prontos; o teste troca o perfil de alguém em `people` e a chamada seguinte já sente. Dados SINTETICOS.
 */
export const COMPANY_A = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
/** Empresa B: existe só nos dados gravados direto nas lojas. */
export const COMPANY_B = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
export const ALL_PERMISSIONS: DeveloperApiKeyPermission[] = [
  'contacts:read', 'contacts:write', 'products:read', 'products:write', 'sales:read', 'sales:write', 'receivables:read', 'inventory:read', 'fiscal:read', 'reports:read', 'webhooks:manage',
];
export const LOCATION = '22222222-2222-4222-8222-222222222222';
export const STOCK_PRODUCT = '33333333-3333-4333-8333-333333333333';
export const API = 'http://localhost:3333/api/v1';
const CIMD = 'https://app.sintetico.exemplo/oauth/cliente.json';
const REDIRECT = 'https://app.sintetico.exemplo/retorno';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';

export function presetAccess(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  };
}

const metric = (key: string) => ({
  key, label: `${key} SINTETICO`, unit: 'centavos' as const, basis: 'emissao' as const, origin: { tables: ['tabela_sintetica'], columns: ['valor_cents'] }, formula: 'soma', refresh: 'tempo_real_na_consulta' as const,
  limitations: [], revealedBy: [{ resource: 'reports' as const, action: 'view' as const }], estimate: false, domain: 'teste',
});
const METRICS = [metric('sintetico_valor')];
/** Relatório que mostra de quem é o recorte que a biblioteca recebeu. */
const REPORT: AnyLibraryReport = {
  key: 'sintetico_vendas', title: 'Vendas SINTETICO', module: 'crm', access: (actorId, access) => decideAccess(actorId, access, { resource: 'sales', action: 'view' }), filters: reportFiltersSchema({}),
  run: async (context, filters) => buildReportResult(context, {
    reportKey: 'sintetico_vendas', title: 'Vendas SINTETICO', period: filters.period, columns: [{ key: 'pessoa', label: 'Pessoa', kind: 'texto' }, { key: 'valor', label: 'Valor', kind: 'centavos', metricKey: 'sintetico_valor' }],
    rows: [{ pessoa: context.actorId, valor: 12_345, campoInterno: 'nunca sai' }], page: { page: filters.page, pageSize: filters.pageSize, total: 3 }, totals: { sintetico_valor: 12_345 }, reconciliation: [], metrics: ['sintetico_valor'], limitations: [],
  }, metricLookupOf(METRICS)),
};

let documents = 0;
export function fiscalRow(overrides: Partial<FiscalDocumentRow> = {}): FiscalDocumentRow {
  documents += 1;
  const n = String(documents).padStart(12, '0');
  return {
    id: `dddddddd-0000-4000-8000-${n}`, ...COMPANY_A, establishmentId: SINTETICO_EST, providerId: 'open_notas_br', environment: 'simulacao', authority: 'simulador', type: 'nfe', purpose: 'normal',
    origin: { kind: 'manual', id: `origem-sintetico-${documents}` }, originOwnerId: 'admin-1', attempt: 1, reference: `REFSINTETICO${n}`, replacesReference: null, replacesDocumentId: null, status: 'autorizada',
    providerStatus: 'autorizado', providerHttpStatus: 200, providerResponse: { segredo: 'resposta-crua-do-provedor' }, accessKey: null, number: String(documents), series: '1', verificationCode: null, protocol: null, authorizedAt: null,
    processedAt: null, authorityStatusCode: null, authorityEnvironment: null, factDate: '2026-12-05', calculationId: `cccccccc-0000-4000-8000-${n}`, previewHash: 'a'.repeat(64),
    totals: { documentCents: 1_000, withheldCents: 0, expectedNetCents: 1_000 }, recipientPartyId: null, referencedDocumentId: null, standingApprovalId: null, rejection: null,
    recheck: { pendingSince: null, nextCheckAt: null, checkCount: 0, alertAt: null, lastCheckedAt: null }, issueIdempotencyKeyHash: `k${n}`, issueRequestHash: `r${n}`, rowVersion: 0, createdBy: 'admin-1',
    createdAt: '2026-12-05T12:00:00.000Z', updatedAt: '2026-12-05T12:00:00.000Z', ...overrides,
  } as FiscalDocumentRow;
}

export interface V1TestOptions extends PublicApiV1Dependencies {
  env?: NodeJS.ProcessEnv;
}

export async function buildPublicApiTest(options: V1TestOptions = {}) {
  const setup = inMemoryFinanceSetupBackend();
  await setup.memory.repository.provisionDefaults(COMPANY_A);
  const financeParties = new InMemoryFinancePartyReader();
  const finance = inMemoryFinanceTitlesBackend({ setup: setup.memory.repository, parties: financeParties });
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const sales = inMemorySalesStore();
  const stock = new InMemoryStockLedgerRepository();
  stock.seedProduct(COMPANY_A, { productId: STOCK_PRODUCT, name: 'Caneta SINTETICA' });
  stock.seedLocation(COMPANY_A, { id: LOCATION, code: 'PRINCIPAL', isDefaultForSales: true });
  const fiscal = inMemoryFiscalIssuanceBackend();
  const audit: AuditSink = { record: async () => undefined };
  const modules = new InMemoryWorkspaceModuleAccessService(new Set(['trace']));
  const oauth = new InMemoryOAuthRepository();
  const people = Object.fromEntries(ACCESS_TEST_MEMBER_IDS.map((id) => [id, presetAccess(id)])) as Record<AccessTestMember, EffectiveAccess>;
  const { env: _env, ...rest } = options;
  const publicApiV1: PublicApiV1Dependencies = { limiter: new SharedRateLimiter(new MemoryRateWindowStore()), idempotency: new InMemoryIdempotencyStore(), ...rest };
  const context = await buildTestApp({ RATE_LIMIT_MAX: '100000', ...options.env }, {
    ...accessTestMemberData(), billing: cobrancaComPlano('business'), moduleAccess: modules,
    parties: { store: inMemoryPartiesStore(parties) },
    sales: { receivables: new RecordingReceivablesPort(COMPANY_A), commissions: new RecordingCommissionsPort(), store: sales, lookups: { parties, catalog, pricing: new InMemoryPricingRepository() } },
    financeSetup: { backend: setup, audit }, financeTitles: { backend: finance, audit }, inventoryV2: { backend: inMemoryInventoryV2Backend(stock), audit },
    fiscalDocuments: { backend: fiscal, composer: fakeComposer(), calculations: calculations(), providers: fakeResolver(new FakeFiscalProvider()), quota: fakeQuota(), clock: { now: () => new Date() }, audit },
    reportsLibrary: { reports: [REPORT], metricCatalog: METRICS, timeZoneOf: async () => 'America/Sao_Paulo', executor: { run: async (_input, work) => work({ tx: {} as DatabaseTransaction, dataAsOf: new Date() }) } },
    // Depois da junção, buildTestApp já registra a API v1 com estas dependências.
    publicApiV1,
    oauthServer: {
      repository: oauth, delegatedRoutes: PUBLIC_API_V1_DELEGATED_ROUTES,
      clientMetadata: { resolve: async (clientId) => ({ clientId, name: 'Aplicativo SINTETICO', redirectUris: [REDIRECT], refreshAllowed: true }) },
    },
  } as Parameters<typeof buildTestApp>[1]);
  const { app } = context;
  app.access.effectiveFor = async (_tenant, _company, userId) => people[userId as AccessTestMember];
  // O catálogo e os webhooks do app de teste iriam ao Postgres.
  const catalogBackend = inMemoryCatalogBackend(catalog);
  const fiscalReference = { hasTable: async () => false, lookup: async () => { throw new Error('sem tabela fiscal no teste'); } };
  Object.assign(screenHandlersOf(app).products, { backend: catalogBackend, audit, service: new CatalogService({ backend: catalogBackend, fiscal: fiscalReference, tokenSecret: 'segredo-SINTETICO' }) });
  const webhook = {
    id: '44444444-4444-4444-8444-444444444444', resource: 'modules', recordType: 'developer_webhook', name: 'ERP SINTETICO', url: 'https://usuario:senha-placeholder@erp.sintetico.exemplo/aviso?token=segredo-SINTETICO', events: ['contact.created'],
    active: true, environment: 'production', retryPolicy: 'none', timeoutMs: 2000, headers: { authorization: 'segredo-SINTETICO' }, secret: 'segredo-SINTETICO', createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };
  app.workspaceRecords.list = async ({ resource, page, pageSize }) => ({ items: resource === 'modules' ? [webhook] : [], total: resource === 'modules' ? 1 : 0, page, pageSize });
  if (!app.hasRoute({ method: 'GET', url: '/api/v1/contacts' })) await registerPublicApiV1(app, context.config, publicApiV1);
  await app.ready();

  const key = async (createdBy: string | null = 'dono-1', over: { permissions?: DeveloperApiKeyPermission[]; environment?: 'production' | 'sandbox'; expiresAt?: Date; ipAllowlist?: string[]; scope?: typeof COMPANY_A } = {}) => {
    const { record, oneTimeToken } = await app.developerApiKeys.create({
      ...(over.scope ?? COMPANY_A), actorId: createdBy ?? 'dono-1', requestId: 'semente', name: 'Chave SINTETICA', environment: over.environment ?? 'production', permissions: over.permissions ?? ALL_PERMISSIONS,
      ipAllowlist: over.ipAllowlist ?? [], ...(over.expiresAt ? { expiresAt: over.expiresAt } : {}),
    });
    return { id: record.id, token: oneTimeToken };
  };
  let sequence = 0;
  const call = async (token: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method, url, ...(payload ? { payload } : {}),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === 'POST' || method === 'PATCH' ? { 'idempotency-key': `chave-teste-${String(sequence += 1).padStart(6, '0')}` } : {}), ...headers },
    });
    return { status: response.statusCode, headers: response.headers, text: response.body, body: response.json() as { data?: any; next_cursor?: string | null; code?: string; message?: string; request_id?: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
  };
  const session = async (actor: AccessTestMember, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => {
    const response = await sendAs(app, actor, { method, url, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, body: response.json() as { data: any; error?: { code: string } } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
  };
  /** Token de aplicativo pelo caminho de verdade: autorização, código e troca. */
  const appToken = async (userId: AccessTestMember, scopes: string[]) => {
    const params = {
      response_type: 'code', client_id: CIMD, redirect_uri: REDIRECT, scope: scopes.join(' '), state: `estado-SINTETICO-${sequence += 1}-0123456789`, resource: API, code_challenge: s256Challenge(VERIFIER), code_challenge_method: 'S256',
    };
    const { service } = app.oauthServer;
    const request = await service.startAuthorization(params, COMPANY_A);
    const { redirectTo } = await service.approve({ ...COMPANY_A, params: { ...params }, userId, requestHash: request.requestHash, requestId: 'semente' });
    const answer = await app.inject({
      method: 'POST', url: '/oauth/token', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'authorization_code', client_id: CIMD, code: new URL(redirectTo).searchParams.get('code')!, code_verifier: VERIFIER, redirect_uri: REDIRECT, resource: API }).toString(),
    });
    return (answer.json() as { access_token: string }).access_token;
  };
  const titleBody = (description: string, over: Record<string, unknown> = {}) => ({
    idempotencyKey: `titulo-sintetico-${sequence += 1}-012345`, direction: 'receber', description, competenceDate: '2026-12-10',
    allocations: [{ categoryId: defaultCategoryId(COMPANY_A, 'vendas_produtos'), amountCents: 30_000 }], installments: { count: 2, firstDueDate: '2026-12-15', every: 'mes' }, ...over,
  });
  return { ...context, app, people, modules, oauth, parties, catalog, sales, fiscal, stock, key, call, session, appToken, titleBody, expenseCategory: defaultCategoryId(COMPANY_A, 'aluguel') };
}

export type PublicApiTest = Awaited<ReturnType<typeof buildPublicApiTest>>;
