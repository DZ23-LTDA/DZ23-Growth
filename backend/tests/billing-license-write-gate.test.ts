import { afterEach, describe, expect, it, vi } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { LICENSE_GATE_CONDITIONS, LICENSE_GATE_EXEMPTIONS, isLicenseGateExempt } from '../api/src/billing/licenses/license-gate.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { workspaceModuleFeatureKeys } from '../api/src/workspace-records/workspace-module-catalog.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { DIA, HORA, segBilling } from './helpers/billing-stripe-events.js';

import type { FeatureFlag } from '../api/src/billing/index.js';
import type { HttpMethod } from './helpers/access-members.js';

/*
 * A assinatura é conferida no servidor, num ponto só, para TODA rota que grava. O teste varre as rotas registradas no app de
 * verdade: rota nova que grava já nasce conferida; quem quiser ficar de fora tem de entrar na lista curta, com motivo.
 */
type Context = Awaited<ReturnType<typeof buildTestApp>>;
let context: Context | undefined;
afterEach(async () => { await context?.close(); context = undefined; });

let pessoas = inMemoryPartiesStore();
/** O cadastro já existia antes de a assinatura acabar. */
const pessoa = async (name: string) => (await pessoas.repository.create(undefined, { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY },
  { kind: 'pf', roles: ['customer'], name }, 'dono-1')).id;

const uuid = '44444444-4444-4444-8444-444444444444';
const PARAM_VALUES: Record<string, string> = { toolName: 'tasks.create', templateKey: 'cobranca', channel: 'web_chat', kind: 'pdf', resource: 'contacts' };
const concreteUrl = (path: string) => path.replace(/:([A-Za-z]+)/gu, (_match, name: string) => PARAM_VALUES[name] ?? uuid);
const LEITURA = new Set(['GET', 'HEAD', 'OPTIONS']);
/** Sem sessão de empresa: decidem por outro meio (público com token, interno, plataforma, chave de API). */
const SEM_SESSAO_DE_EMPRESA = new Set(['public', 'internal', 'platform', 'self', 'api-key']);

async function abrir(options: Parameters<typeof segBilling>[0]) {
  const seg = segBilling(options);
  pessoas = inMemoryPartiesStore();
  context = await buildTestApp({ RATE_LIMIT_MAX: '5000' }, { billing: seg.billing, licenseGate: 'real', moduleAccess: 'real', parties: { store: pessoas }, ...accessTestMemberData() });
  await context.app.ready();
  semRegistros(context.app);
  return context.app;
}

/** Sem banco no teste: empresa sem estado de módulo salvo. Assim a conferência real chega até a licença, em vez de parar no erro de conexão. */
function semRegistros(app: Awaited<ReturnType<typeof buildTestApp>>['app']) {
  vi.spyOn(app.workspaceRecords, 'listAll').mockResolvedValue([]);
}

/** Recusa por falta de assinatura, venha do portão ou de uma conferência dentro da rota. */
const recusaPorLicenca = (body: string) => /^BILLING_(?:LICENSE|FEATURE)/u.test(errorCode(body) ?? '');

/** Conta da própria pessoa: login, perfil, aparelho e preferências de tela; não é dado da empresa. */
const CONTA_PROPRIA = /^\/api\/(?:auth|profile|push|privacy\/erasure-requests|workspace\/(?:favorites|recents|preferences))(?:\/|$)/u;
const ROTAS_CONFERIDAS = 417;

function rotasQueGravam(app: Context['app']): Array<[HttpMethod, string]> {
  return [...new Set(app.routePolicyInventory.filter((route) => !LEITURA.has(route.method)).map((route) => `${route.method} ${route.path}`))]
    .sort().map((route) => route.split(' ') as [HttpMethod, string]);
}

/**
 * Lista exata do que grava e fica aberto sem assinatura, fixa e repetida aqui de propósito: abrir uma rota em license-gate.ts sem
 * decidir aqui reprova. O critério está em license-gate.ts.
 */
const ABERTAS = [
  'DELETE /api/agents/:id',
  'DELETE /api/assets/:id',
  'DELETE /api/automation/rules/:id',
  'DELETE /api/automations/:id',
  'DELETE /api/contacts/:id',
  'DELETE /api/contracts/:id',
  'DELETE /api/demo-data',
  'DELETE /api/developer/api-keys/:id',
  'DELETE /api/developer/webhooks/:id',
  'DELETE /api/documents/:documentId/file',
  'DELETE /api/documents/:id',
  'DELETE /api/documents/shares/:shareId',
  'DELETE /api/finance/bank-connections/:id',
  'DELETE /api/finance/documents/:id/attachments/:attachmentId',
  'DELETE /api/fiscal/v2/certificates/:establishmentId',
  'DELETE /api/imports/:id',
  'DELETE /api/inbox/members/:id',
  'DELETE /api/integration-connections/:providerId',
  'DELETE /api/integration-oauth/:providerId',
  'DELETE /api/knowledge/:id',
  'DELETE /api/observability/integrations/:id',
  'DELETE /api/parties/:id',
  'DELETE /api/pos/advanced/operators/:id',
  'DELETE /api/pos/advanced/quotes/:id',
  'DELETE /api/pos/advanced/suspended/:id',
  'DELETE /api/reports/schedules/:id',
  'DELETE /api/sales/documents/:id/share',
  'DELETE /api/service-orders/:id/photos/:attachmentId',
  'DELETE /api/users/:id',
  'DELETE /api/whatsapp/:id',
  'DELETE /api/whatsapp/evolution/instance',
  'DELETE /api/whatsapp/meta/connection',
  'PATCH /api/users/:id/membership',
  'POST /api/agent-tool-operations/:operationId/cancel',
  'POST /api/billing/checkout/session',
  'POST /api/billing/portal/session',
  'POST /api/billing/reconcile',
  'POST /api/billing/subscriptions/cancel',
  'POST /api/billing/subscriptions/change-plan',
  'POST /api/billing/subscriptions/plan-change/preview',
  'POST /api/billing/subscriptions/plan-change/undo',
  'POST /api/billing/subscriptions/reactivate',
  'POST /api/commissions/payouts/:id/cancel',
  'POST /api/documents/:documentId/download-url',
  'POST /api/finance/cancelled-returns/fix',
  'POST /api/finance/charges/:id/cancel',
  'POST /api/finance/charges/:id/refresh',
  'POST /api/finance/installments/:id/dunning/pause',
  'POST /api/finance/installments/:id/settle',
  'POST /api/finance/installments/cancel',
  'POST /api/finance/late-facts/:id/resolve',
  'POST /api/finance/payment-batches/:id/cancel',
  'POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled',
  'POST /api/finance/payment-batches/:id/items/:line/resolve',
  'POST /api/finance/payment-batches/:id/reject',
  'POST /api/finance/payment-notices/:chargeId/retry',
  'POST /api/finance/pix-mandates/:id/cancel',
  'POST /api/finance/recurrences/:id/end',
  'POST /api/finance/recurrences/:id/pause',
  'POST /api/finance/settlements/:id/reverse',
  'POST /api/finance/transfers/:id/reverse',
  'POST /api/finance/refund-notices/:noticeId/retry',
  'POST /api/finance/unapplied-payments/:id/resolve',
  'POST /api/fiscal/documents/:id/cancel',
  'POST /api/fiscal/documents/:id/refresh',
  'POST /api/fiscal/documents/reconcile',
  'POST /api/fiscal/v2/auto-issue/:establishmentId/disable',
  'POST /api/fiscal/v2/auto-issue/pendings/:id/resolve',
  'POST /api/fiscal/v2/documents/:id/authority-divergences/review',
  'POST /api/fiscal/v2/documents/:id/cancel',
  'POST /api/fiscal/v2/documents/:id/correction-letters',
  'POST /api/fiscal/v2/documents/:id/correction-letters/preview',
  'POST /api/fiscal/v2/documents/:id/deliveries',
  'POST /api/fiscal/v2/documents/:id/delivery-proof/cancel',
  'POST /api/fiscal/v2/documents/:id/mdfe/close',
  'POST /api/fiscal/v2/documents/:id/mdfe/close/preview',
  'POST /api/fiscal/v2/documents/:id/mdfe/drivers',
  'POST /api/fiscal/v2/documents/:id/mdfe/drivers/preview',
  'POST /api/fiscal/v2/documents/:id/refresh',
  'POST /api/fiscal/v2/documents/:id/retry',
  'POST /api/fiscal/v2/documents/:id/returns',
  'POST /api/fiscal/v2/documents/:id/returns/preview',
  'POST /api/fiscal/v2/documents/download-selection',
  'POST /api/fiscal/v2/exports',
  'POST /api/fiscal/v2/number-voids',
  'POST /api/fiscal/v2/number-voids/preview',
  'POST /api/fiscal/v2/received/:id/manifestation',
  'POST /api/fiscal/v2/received/:id/returns',
  'POST /api/fiscal/v2/received/:id/returns/preview',
  'POST /api/fiscal/v2/received/capture',
  'POST /api/fiscal/v2/sale-note-marks',
  'POST /api/inventory/v2/blocks/:id/release',
  'POST /api/inventory/v2/counts/:id/approve',
  'POST /api/inventory/v2/counts/:id/cancel',
  'POST /api/inventory/v2/counts/:id/close',
  'POST /api/inventory/v2/movements/:id/reverse',
  'POST /api/inventory/v2/production-orders/:id/cancel',
  'POST /api/inventory/v2/production-orders/:id/complete',
  'POST /api/inventory/v2/production-orders/:id/reverse',
  'POST /api/inventory/v2/reservations/:id/release',
  'POST /api/inventory/v2/transfers/:id/cancel',
  'POST /api/inventory/v2/transfers/:id/complete',
  'POST /api/license/check-feature',
  'POST /api/onboarding/operational/complete',
  'POST /api/onboarding/operational/plan',
  'POST /api/onboarding/operational/plan/review',
  'POST /api/onboarding/profile/complete',
  'POST /api/parties/:id/anonymize',
  'POST /api/pos/advanced/returns',
  'POST /api/pos/registers/:id/close',
  'POST /api/pos/registers/:id/reopen',
  'POST /api/pos/sales/:id/cancel',
  'POST /api/pos/v2/devices/:id/deactivate',
  'POST /api/pos/v2/devices/:id/heartbeat',
  'POST /api/pos/v2/offline-sales/:id/approve',
  'POST /api/pos/v2/offline-sales/:id/contest',
  'POST /api/pos/v2/offline-sales/:id/reverse',
  'POST /api/pos/v2/offline-sales/:id/stock-now',
  'POST /api/pos/v2/sales/:id/cancel',
  'POST /api/pos/v2/sales/:id/receipt/prints',
  'POST /api/pos/v2/shifts/:id/accept-divergence',
  'POST /api/pos/v2/shifts/:id/cancel-closing',
  'POST /api/pos/v2/shifts/:id/close',
  'POST /api/pos/v2/shifts/:id/force-close',
  'POST /api/pos/v2/shifts/:id/reopen',
  'POST /api/pos/v2/shifts/:id/start-closing',
  'POST /api/pos/v2/tef/transactions/:id/cancel',
  'POST /api/pos/v2/tef/transactions/:id/check',
  'POST /api/privacy/subject-requests',
  'POST /api/privacy/subject-requests/:id/complete',
  'POST /api/privacy/subject-requests/:id/refuse',
  'POST /api/privacy/subject-requests/:id/legal-decision',
  'POST /api/privacy/legal-holds/:id/release',
  'POST /api/parties/:id/legal-holds',
  'POST /api/purchases/orders/:id/cancel',
  'POST /api/purchases/orders/:id/reject',
  'POST /api/purchases/quotations/:id/cancel',
  'POST /api/purchases/receipts/:id/cancel',
  'POST /api/purchases/receipts/:id/confirm',
  'POST /api/purchases/returns',
  'POST /api/purchases/returns/preview',
  'POST /api/reports/definitions/preview',
  'POST /api/reports/exports',
  'POST /api/reports/schedules/:id/pause',
  'POST /api/sales/contracts/:id/adjustments/:adjId/reject',
  'POST /api/sales/contracts/:id/end',
  'POST /api/sales/contracts/:id/suspend',
  'POST /api/sales/documents/:id/cancel',
  'POST /api/sales/pending-stock-outputs/:saleId/complete',
  'POST /api/sales/pending-stock-returns/:returnId/sales/:saleId/complete',
  'POST /api/service-orders/:id/acceptance',
  'POST /api/service-orders/:id/cancel',
  'POST /api/service-orders/:id/labor/:entryId/cancel',
  'POST /api/service-orders/:id/labor/:entryId/stop',
  'POST /api/service-orders/:id/parts/returns',
  'POST /api/whatsapp/evolution/disconnect',
  'PUT /api/access/members/:userId',
  'PUT /api/access/profiles/:id',
];
/** Abertas só para o pedido que conclui, desliga ou interrompe (decidido pelo corpo). */
const CONDICIONAIS = [
  'PATCH /api/agents/:id',
  'PATCH /api/automation/rules/:id',
  'PATCH /api/automations/:id',
  'PATCH /api/developer/webhooks/:id',
  'PATCH /api/modules/:id',
  'PATCH /api/observability/integrations/:id',
  'PATCH /api/parties/:id',
  'POST /api/appointments/:id/status',
  'POST /api/developer/api-keys/:id/toggle',
  'POST /api/developer/webhooks/:id/toggle',
  'POST /api/modules',
  'POST /api/pos/v2/devices/:id/sales',
  'POST /api/pos/v2/shifts/:id/cash-movements',
  'POST /api/service-orders/:id/transition',
  'PUT /api/agent-tool-kill-switch',
  'PUT /api/agents/:agentId/tools/:toolName',
  'PUT /api/finance/dunning-policy',
  'PUT /api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge',
  'PUT /api/parties/:id/dunning-prefs',
];
/** Excluem, desfazem ou desligam cadastro, mas não param nada que age ou cobra nem atendem o titular: continuam recusadas. */
const SO_ARRUMACAO = [
  'DELETE /api/access/profiles/:id', 'DELETE /api/appointments/time-off/:id', 'DELETE /api/catalog/categories/:id', 'DELETE /api/catalog/items/:id',
  'DELETE /api/commission-rules/:id', 'DELETE /api/companies/:id', 'DELETE /api/crm/opportunities/:id', 'DELETE /api/crm/pipelines/:id', 'DELETE /api/crm/stages/:id',
  'DELETE /api/developer/logs', 'DELETE /api/finance/dre-layouts/:id', 'DELETE /api/financial-documents/:id', 'DELETE /api/health-score-settings/:id',
  'DELETE /api/inbox/holidays/:id', 'DELETE /api/inbox/labels/:id', 'DELETE /api/inbox/macros/:id', 'DELETE /api/inbox/queues/:id', 'DELETE /api/inbox/teams/:id',
  'DELETE /api/inventory/:id', 'DELETE /api/modules/:id', 'DELETE /api/price-lists/:id', 'DELETE /api/projects/:id', 'DELETE /api/reports/:id',
  'DELETE /api/reports/definitions/:id', 'DELETE /api/reports/views/:id', 'DELETE /api/salespeople/:id', 'DELETE /api/tasks/:id',
  'POST /api/card-reconciliation/matches/:id/undo', 'POST /api/crm/opportunities/:id/lose',
  'POST /api/finance/bank-accounts/:id/deactivate', 'POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/discard', 'POST /api/finance/categories/:id/deactivate',
  'POST /api/finance/cost-centers/:id/deactivate', 'POST /api/finance/dda/:id/ignore', 'POST /api/finance/reconciliation-rules/:id/deactivate',
  'POST /api/finance/reconciliations/:id/undo', 'POST /api/purchases/receipt-note-dismissals', 'POST /api/fiscal/v2/sale-note-marks/:id/undo',
];

const VENCIDAS = {
  'sem assinatura': { semAssinatura: true },
  'cancelada': { status: 'canceled' as const },
  'período vencido': { extra: { currentPeriodEnd: new Date(Date.now() - DIA).toISOString() } },
  'teste grátis vencido': { status: 'trialing' as const, extra: { trialEndsAt: new Date(Date.now() - 1_000).toISOString() } },
};

describe('a assinatura é conferida no servidor em toda rota que grava', () => {
  it('varredura: com a assinatura cancelada, NENHUMA rota que grava passa', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    const passaram: string[] = [];
    const abertas: string[] = [];
    let conferidas = 0;
    for (const [method, path] of rotasQueGravam(app)) {
      const route = `${method} ${path}`;
      const decision = ROUTE_ACCESS_INVENTORY[route];
      if (decision && SEM_SESSAO_DE_EMPRESA.has(decision.kind)) continue;
      const response = await sendAs(app, 'dono-1', { method, url: concreteUrl(path), ...(method === 'DELETE' ? {} : { payload: {} }) });
      const barrada = response.statusCode === 402 && errorCode(response.body) === 'BILLING_LICENSE_REQUIRED';
      if (isLicenseGateExempt(method, path)) {
        if (!CONTA_PROPRIA.test(path)) abertas.push(route);
        if (recusaPorLicenca(response.body)) passaram.push(`${route}: está na lista de exceções, mas foi barrada`);
        continue;
      }
      conferidas += 1;
      if (!barrada) passaram.push(`${route} → ${response.statusCode} ${errorCode(response.body) ?? ''}`);
    }
    expect(passaram).toEqual([]);
    // Nem uma a mais, nem uma a menos: rota nova que fique aberta sem estar na lista deste teste reprova.
    expect(abertas).toEqual([...ABERTAS].sort());
    // Contra varredura vazia; o número muda quando nasce ou morre rota que grava.
    expect(conferidas).toBeGreaterThanOrEqual(ROTAS_CONFERIDAS);
  }, 240_000);

  it('varredura: com a assinatura cancelada, nenhuma leitura é recusada por falta de assinatura', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    const leituras = [...new Set(app.routePolicyInventory.filter((route) => route.method === 'GET').map((route) => route.path))]
      .filter((path) => !SEM_SESSAO_DE_EMPRESA.has(ROUTE_ACCESS_INVENTORY[`GET ${path}`]?.kind ?? ''));
    const recusadas: string[] = [];
    for (const path of leituras) {
      const response = await sendAs(app, 'dono-1', { method: 'GET', url: concreteUrl(path) });
      if (response.statusCode === 402 || recusaPorLicenca(response.body)) recusadas.push(`GET ${path} → ${response.statusCode} ${errorCode(response.body) ?? ''}`);
    }
    expect(recusadas).toEqual([]);
    expect(leituras.length).toBeGreaterThan(200);
  }, 240_000);

  it('o que cria operação nova não entra na lista de obrigação já assumida', () => {
    for (const route of [
      'POST /api/pos/v2/sales', 'POST /api/pos/v2/devices', 'POST /api/pos/v2/devices/:id/sales', 'POST /api/pos/v2/shifts', 'POST /api/pos/v2/shifts/:id/cash-movements', 'POST /api/pos/v2/tef/transactions', 'POST /api/sales/documents',
      'POST /api/finance/documents', 'POST /api/finance/installments/:id/charges', 'POST /api/sales/contracts/:id/hand-charge', 'POST /api/finance/charges/:id/reissue', 'POST /api/finance/payment-batches/:id/send',
      'POST /api/fiscal/documents', 'POST /api/fiscal/v2/documents', 'POST /api/fiscal/v2/documents/:id/complementary', 'POST /api/fiscal/v2/received/:id/payable',
      'POST /api/fiscal/v2/manifests', 'POST /api/developer/api-keys', 'POST /api/finance/reconciliation/batch', 'POST /api/finance/reconciliations/:id/undo', 'POST /api/card-reconciliation/confirm',
    ]) {
      const [method, path] = route.split(' ') as [string, string];
      expect(ROUTE_ACCESS_INVENTORY[route], route).toBeDefined();
      expect(isLicenseGateExempt(method, path), route).toBe(false);
    }
  });

  it('recurso desligado para a empresa continua recusado na leitura, com ou sem assinatura', async () => {
    for (const options of [{}, VENCIDAS.cancelada]) {
      const seg = segBilling(options);
      const agora = new Date().toISOString();
      vi.spyOn(seg.repository, 'listFeatures').mockImplementation(async (tenantId, companyId) => ['pos.basic', ...Object.values(workspaceModuleFeatureKeys)]
        .map((featureKey) => ({ id: featureKey, tenantId, companyId, featureKey, enabled: false, createdAt: agora, updatedAt: agora }) as FeatureFlag));
      context = await buildTestApp({}, { billing: seg.billing, licenseGate: 'real', moduleAccess: 'real', ...accessTestMemberData() });
      await context.app.ready();
      semRegistros(context.app);
      const response = await sendAs(context.app, 'dono-1', { method: 'GET', url: '/api/pos/v2/shifts/current' });
      expect([response.statusCode, errorCode(response.body)]).toEqual([403, 'BILLING_FEATURE_OVERRIDE_DISABLED']);
      await context.close(); context = undefined;
    }
  });

  it('a lista de exceções é curta, tem motivo e não tem rota que não existe', async () => {
    const app = await abrir({});
    const registradas = new Set(rotasQueGravam(app).map((route) => route.join(' ')));
    const entradas = Object.entries(LICENSE_GATE_EXEMPTIONS);
    expect(entradas.filter(([route]) => !registradas.has(route)).map(([route]) => route)).toEqual([]);
    expect(entradas.filter(([, reason]) => reason.length < 20)).toEqual([]);
    expect(entradas.map(([route]) => route).sort()).toEqual([...ABERTAS].sort());
    const condicionais = Object.entries(LICENSE_GATE_CONDITIONS);
    expect(condicionais.filter(([route, item]) => !registradas.has(route) || Object.hasOwn(LICENSE_GATE_EXEMPTIONS, route) || item.reason.length < 20)).toEqual([]);
    expect(condicionais.map(([route]) => route).sort()).toEqual([...CONDICIONAIS].sort());
    const abertas = new Set([...ABERTAS, ...CONDICIONAIS]);
    expect(SO_ARRUMACAO.filter((route) => !registradas.has(route) || abertas.has(route))).toEqual([]);
  });

  it('a rota que conclui ou cria conforme o corpo: sem assinatura, só passa o pedido que conclui ou desliga', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    const pedidos: Array<[HttpMethod, string, Record<string, unknown>, Array<Record<string, unknown>>]> = [
      ['POST', '/api/pos/v2/shifts/:id/cash-movements', { type: 'sangria' }, [{ type: 'suprimento' }, { type: ['sangria'] }, {}]],
      ['POST', '/api/service-orders/:id/transition', { to: 'concluida' }, [{ to: 'em_execucao' }, { to: 'agendada' }]],
      ['POST', '/api/appointments/:id/status', { status: 'cancelado' }, [{ status: 'confirmado' }]],
      ['PATCH', '/api/automation/rules/:id', { status: 'paused' }, [{ status: 'active' }, { status: 'paused', name: 'Outra' }]],
      ['PATCH', '/api/automations/:id', { status: 'paused' }, [{ status: 'active' }, { status: 'paused', name: 'Outra' }]],
      ['PATCH', '/api/agents/:id', { active: false }, [{ active: true }, { name: 'Outro' }]],
      ['PUT', '/api/agents/:agentId/tools/:toolName', { enabled: false }, [{ enabled: true }, {}]],
      ['PATCH', '/api/developer/webhooks/:id', { active: false }, [{ active: true }, { url: 'https://exemplo.test/aviso' }]],
      ['POST', '/api/developer/api-keys/:id/toggle', { active: false }, [{ active: true }, {}, { active: 'false' }]],
      ['POST', '/api/developer/webhooks/:id/toggle', { active: false }, [{ active: true }, {}, { active: 'false' }]],
      ['PATCH', '/api/observability/integrations/:id', { enabled: false }, [{ enabled: true }]],
      ['PATCH', '/api/modules/:id', { enabled: false }, [{ enabled: true }, { settings: {} }]],
      ['POST', '/api/modules', { recordType: 'module_state', moduleId: 'crm', enabled: false }, [{ recordType: 'module_state', moduleId: 'crm', enabled: true }, { enabled: false }]],
      ['PUT', '/api/finance/dunning-policy', { active: false }, [{ active: true }, { name: 'Régua' }]],
      ['PUT', '/api/parties/:id/dunning-prefs', { optedOut: true }, [{ optedOut: false }]],
      ['PUT', '/api/agent-tool-kill-switch', { disabled: true }, [{ disabled: false }, { disabled: 'true' }]],
      ['PUT', '/api/fiscal/v2/received/settings/:establishmentId/auto-acknowledge', { enabled: false }, [{ enabled: true }]],
    ];
    expect(pedidos.map(([method, path]) => `${method} ${path}`).concat('POST /api/pos/v2/devices/:id/sales', 'PATCH /api/parties/:id').sort()).toEqual(Object.keys(LICENSE_GATE_CONDITIONS).sort());
    for (const [method, path, aceito, recusados] of pedidos) {
      const passa = await sendAs(app, 'dono-1', { method, url: concreteUrl(path), payload: aceito });
      expect(recusaPorLicenca(passa.body), `${method} ${path} ${passa.body}`).toBe(false);
      for (const payload of recusados) {
        const barra = await sendAs(app, 'dono-1', { method, url: concreteUrl(path), payload });
        expect([barra.statusCode, errorCode(barra.body)], `${path} ${JSON.stringify(payload)}`).toEqual([402, 'BILLING_LICENSE_REQUIRED']);
      }
    }
  });

  it('sem assinatura, o cadastro só é corrigido com pedido de correção do titular em aberto, e só o dado cadastral', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    const criar = async (type: string, partyId?: string) => sendAs(app, 'dono-1', { method: 'POST', url: '/api/privacy/subject-requests',
      payload: { requesterName: 'Titular de Teste', channel: 'email', type, ...(partyId ? { partyId } : {}) } });
    const partyId = await pessoa('Titular de Teste');
    const outra = await pessoa('Outra Pessoa');
    const corrigir = async (payload: Record<string, unknown>, id = partyId) => {
      const response = await sendAs(app, 'dono-1', { method: 'PATCH', url: `/api/parties/${id}`, payload });
      return response.statusCode;
    };
    // Sem pedido, e com pedido de outro tipo: recusado.
    expect(await corrigir({ name: 'Nome Certo' })).toBe(402);
    expect((await criar('acesso', partyId)).statusCode).toBe(201);
    expect(await corrigir({ name: 'Nome Certo' })).toBe(402);
    const pedido = await criar('correcao', partyId);
    expect(pedido.statusCode).toBe(201);
    expect(await corrigir({ name: 'Nome Certo', email: 'certo@example.com', addresses: [] })).toBe(200);
    // Outra pessoa, dado comercial, dado misturado e corpo vazio: recusados mesmo com o pedido aberto.
    expect(await corrigir({ name: 'Nome Certo' }, outra)).toBe(402);
    for (const payload of [{ roles: ['customer', 'supplier'] }, { creditLimitCents: 1_000 }, { name: 'Nome', tags: ['vip'] }, { active: true }, { notes: 'x' }, {}]) {
      expect(await corrigir(payload), JSON.stringify(payload)).toBe(402);
    }
    // Pedido respondido: a porta fecha.
    const { id } = (pedido.json() as { data: { id: string } }).data;
    const fim = await sendAs(app, 'dono-1', { method: 'POST', url: `/api/privacy/subject-requests/${id}/complete`, payload: { response: 'Cadastro corrigido a pedido.' } });
    expect(fim.statusCode, fim.body).toBeLessThan(300);
    expect(await corrigir({ name: 'Outro Nome' })).toBe(402);
  });

  it('o botão da chave e do webhook desliga e liga pelo estado pedido, sem inverter às cegas', async () => {
    const app = await abrir({});
    const novo = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/developer/api-keys', payload: { name: 'Integração', environment: 'sandbox', permissions: ['contacts:read'] } });
    expect(novo.statusCode, novo.body).toBeLessThan(300);
    const { id } = (novo.json() as { data: { apiKey: { id: string } } }).data.apiKey;
    const pedir = async (payload?: Record<string, unknown>) => ((await sendAs(app, 'dono-1', { method: 'POST', url: `/api/developer/api-keys/${id}/toggle`, ...(payload ? { payload } : {}) })).json() as { data: { active: boolean } }).data.active;
    expect([await pedir({ active: false }), await pedir({ active: false }), await pedir({ active: true }), await pedir()]).toEqual([false, false, true, false]);
  });

  it('venda feita sem internet entra até 24 h depois do fim da assinatura; venda nova disfarçada é recusada', async () => {
    const fim = Date.now() - 30 * HORA;
    const enviar = async (app: Context['app'], soldAt: unknown) => sendAs(app, 'dono-1', {
      method: 'POST', url: `/api/pos/v2/devices/${uuid}/sales`, payload: { offline: { soldAt } },
    });
    const app = await abrir({ status: 'canceled', extra: { canceledAt: new Date(fim).toISOString() } });
    for (const at of [fim - DIA, fim, fim + 23 * HORA]) expect(recusaPorLicenca((await enviar(app, new Date(at).toISOString())).body)).toBe(false);
    for (const soldAt of [new Date(fim + 25 * HORA).toISOString(), new Date().toISOString(), 'ontem', null, 0, undefined]) {
      expect((await enviar(app, soldAt)).statusCode, String(soldAt)).toBe(402);
    }
    await context?.close(); context = undefined;
    // Sem data conhecida do fim da assinatura não há como conferir: recusa.
    const nunca = await abrir(VENCIDAS['sem assinatura']);
    expect((await enviar(nunca, '2020-01-01T00:00:00.000Z')).statusCode).toBe(402);
  });

  it.each(Object.entries(VENCIDAS))('%s → a gravação dá 402 e a leitura e a exportação continuam', async (_nome, options) => {
    const app = await abrir(options);
    const gravar = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } });
    expect(gravar.statusCode).toBe(402);
    expect(errorCode(gravar.body)).toBe('BILLING_LICENSE_REQUIRED');
    expect((await sendAs(app, 'dono-1', { method: 'GET', url: '/api/parties?role=customer' })).statusCode).toBe(200);
    expect((await sendAs(app, 'dono-1', { method: 'POST', url: '/api/reports/exports', payload: {} })).statusCode).not.toBe(402);
  });

  it('marca local, cabeçalho, cookie e corpo dizendo "tenho licença" não valem nada', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    const { accessTestToken } = await import('./helpers/access-members.js');
    const response = await app.inject({
      method: 'POST', url: '/api/parties?license=active&plan=enterprise',
      headers: {
        authorization: `Bearer ${await accessTestToken('dono-1')}`, 'x-license-status': 'active', 'x-dz23-plan': 'enterprise',
        cookie: 'dz23_license=active; plan=enterprise', 'x-company-id': 'outra-empresa',
      },
      payload: { kind: 'person', name: 'Teste', license: { allowed: true, status: 'active' }, tenantId: 'outro' },
    });
    expect(response.statusCode).toBe(402);
  });

  it('grafia codificada do endereço e barra dupla não escapam da conferência', async () => {
    const app = await abrir(VENCIDAS.cancelada);
    for (const url of ['/api/%70arties', '/api/parties?x=/api/billing/portal/session', '/api/part%69es']) {
      const response = await sendAs(app, 'dono-1', { method: 'POST', url, payload: { kind: 'person', name: 'Teste' } });
      expect(response.statusCode, url).toBe(402);
    }
  });

  it('módulo desligado chamado direto na API é recusado mesmo com a assinatura em dia', async () => {
    const app = await abrir({});
    const { EMPTY_ACCESS } = await import('./helpers/access-members.js');
    vi.spyOn(app.access, 'forRequest').mockResolvedValue(EMPTY_ACCESS);
    const response = await sendAs(app, 'admin-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } });
    expect(response.statusCode).toBe(403);
  });

  it('assinatura em dia, em teste ou na carência continua gravando; quem está vencido consegue contratar de novo', async () => {
    for (const options of [{}, { status: 'trialing' as const, extra: { trialEndsAt: new Date(Date.now() + DIA).toISOString() } }, { status: 'past_due' as const, extra: { gracePeriodEndsAt: new Date(Date.now() + DIA).toISOString() } }]) {
      const app = await abrir(options);
      const response = await sendAs(app, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } });
      expect(response.statusCode).not.toBe(402);
      await context?.close(); context = undefined;
    }
    const app = await abrir(VENCIDAS.cancelada);
    for (const url of ['/api/billing/checkout/session', '/api/billing/portal/session', '/api/license/check-feature']) {
      expect((await sendAs(app, 'dono-1', { method: 'POST', url, payload: {} })).statusCode, url).not.toBe(402);
    }
  });

  it('empresa adicional sem assinatura própria usa a do mesmo grupo; a do grupo vencida barra as duas', async () => {
    expect([ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY]).toEqual(['tenant_1', 'company-1']);
    const coberta = await abrir({ scope: { tenantId: ACCESS_TEST_TENANT, companyId: 'matriz' } });
    expect((await sendAs(coberta, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } })).statusCode).not.toBe(402);
    await context?.close(); context = undefined;
    const vencida = await abrir({ scope: { tenantId: ACCESS_TEST_TENANT, companyId: 'matriz' }, status: 'canceled' });
    expect((await sendAs(vencida, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } })).statusCode).toBe(402);
    await context?.close(); context = undefined;
    const alheia = await abrir({ scope: { tenantId: 'outro_grupo', companyId: 'matriz' } });
    expect((await sendAs(alheia, 'dono-1', { method: 'POST', url: '/api/parties', payload: { kind: 'person', name: 'Teste' } })).statusCode).toBe(402);
  });
});
