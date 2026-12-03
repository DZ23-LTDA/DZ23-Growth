import { describe, expect, it } from 'vitest';

import { routePolicyCoverage } from '../api/src/plugins/route-policy.js';
import { buildTestApp } from './helpers/app.js';

describe('Route Policy migration inventory', () => {
  it('captures every route registered after the policy plugin without enforcing legacy gaps', async () => {
    const context = await buildTestApp();
    await context.app.ready();
    const coverage = routePolicyCoverage(context.app);

    expect(coverage.registered).toEqual(expect.arrayContaining([
      { method: 'GET', path: '/api/business-units' },
      { method: 'POST', path: '/api/business-units' },
      { method: 'GET', path: '/api/business-units/:unitId' },
      { method: 'GET', path: '/api/health' },
    ]));
      expect(coverage.registered).toEqual(expect.arrayContaining([
      { method: 'GET', path: '/api/tasks' },
      { method: 'POST', path: '/api/tasks' },
      { method: 'POST', path: '/api/tasks/bulk' },
      { method: 'DELETE', path: '/api/tasks/:id' },
      { method: 'GET', path: '/api/calendar' },
      { method: 'POST', path: '/api/calendar' },
      { method: 'DELETE', path: '/api/calendar/:id' },
      { method: 'GET', path: '/api/projects' },
      { method: 'POST', path: '/api/projects' },
      { method: 'DELETE', path: '/api/projects/:id' },
      { method: 'GET', path: '/api/purchases' },
      { method: 'POST', path: '/api/purchases' },
      { method: 'DELETE', path: '/api/purchases/:id' },
      { method: 'GET', path: '/api/inventory' },
      { method: 'POST', path: '/api/inventory/movements' },
      { method: 'GET', path: '/api/products' },
      { method: 'POST', path: '/api/fiscal/imports/received-nfe' },
      { method: 'POST', path: '/api/fiscal/documents/reconcile' },
      { method: 'POST', path: '/api/inbox/outbox/run' },
      { method: 'POST', path: '/api/inbox/conversations/:id/intelligence' },
      { method: 'GET', path: '/api/inbox/quality' },
      { method: 'POST', path: '/api/inbox/conversations/:id/surveys' },
    ]));
    const removedRoutes = context.app.routePolicyInventory.filter((route) => /^\/api\/(work|gym|restaurant|gas|employee|credit|device|lead|customer)-/u.test(route.path));
    expect(removedRoutes).toEqual([]);
    // F0-B6 (DEC-44): os webhooks de Instagram e Messenger saíram; a caixa de entrada é só WhatsApp e chat web.
    const removedMetaMessaging = new RegExp(`^/api/webhooks/meta/(${['insta', 'gram'].join('')}|${['messen', 'ger'].join('')})$`, 'u');
    expect(context.app.routePolicyInventory.filter((route) => removedMetaMessaging.test(route.path))).toEqual([]);
    // F0-B7: -1 rota (POST /api/sofia/app/message, canal mobile_app removido).
    // F0-B8 (DEC-54): -5 rotas (POST /api/mobile/auth/{login,google,apple,refresh,logout}).
    expect(context.app.routePolicyInventory).toHaveLength(790); // F3-E1: +10 (POST /api/finance/installments/:id/charges; GET e HEAD /api/finance/charges e /:id; POST /:id/cancel, /:id/reissue e /:id/refresh; GET e HEAD /api/public/charges/:token); F3-D3: +8 (GET e HEAD /api/finance/bank-connections; POST /api/finance/bank-connections, /callback, /:id/accounts e /:id/sync; DELETE /:id; POST /api/webhooks/open-finance/:token); F3-F1: +3 (GET e HEAD /api/integrations/providers; POST /api/integrations/providers/:id/check); F3-D1: +5 (GET e HEAD /api/finance/bank-accounts/:id/statements e /api/finance/bank-transactions; POST /api/finance/bank-accounts/:id/statements); F3-B4: +24 (GET e HEAD /api/finance/categories, /:id, /cost-centers, /:id, /bank-accounts, /:id e /settings; POST categories, cost-centers, bank-accounts e /:id/deactivate de cada; PATCH /:id de cada e /settings); F2-FIX16: +2 (GET e HEAD /api/legacy-migration-report); F2-I3: +21 (GET, HEAD, POST, PATCH e DELETE de /api/pos-quotes, /api/pos-commission-rules e /api/pos-commissions e /:id, todas 410 RESOURCE_MOVED); F2-FIX7: +2 (GET e HEAD /api/parties/:id/receivables); F2-C9: +6 (POST e DELETE /api/sales/documents/:id/share; POST :id/send-email; GET e HEAD /api/public/quotes/:token; POST /api/public/quotes/:token/decision); F2-H3: +8 (GET e HEAD /api/privacy/subject-requests e /api/parties/:id/personal-data; POST /api/privacy/subject-requests, /:id/complete, /:id/refuse e /api/parties/:id/anonymize); F2-D4: +4 (GET e HEAD /api/sales/contracts/:id/adjustments; POST :id/adjustments/:adjId/reject e :id/adjustments/:adjId/edit); F2-C7: +20 (GET e HEAD /api/crm/pipelines, /opportunities e /opportunities/:id; POST/PATCH/DELETE de pipelines, reorder-stages, stages, opportunities, move, quote, win, lose); F2-C8: +6 (GET e HEAD /api/sales/reports/summary, /api/sales/reports/summary.csv e /api/parties/:id/summary); F2-E1: +12 (POST /api/imports; GET e HEAD /:id, /:id/rows, /:id/errors.csv e /templates/:file; PATCH /:id/mapping; POST /:id/commit; DELETE /:id); F2-D3: +12 (GET e HEAD /api/sales/contracts, /:id e /:id/preview; POST contracts, :id/activate, :id/suspend, :id/resume e :id/end; PATCH :id); F2-C4: +11 (GET e HEAD /api/sales/documents e /:id; POST documents, :id/convert, :id/invoice, :id/status, :id/cancel, :id/duplicate; PATCH :id); F2-C6: +6 (GET e HEAD /api/commissions e /summary; POST /api/commissions/payouts e /payouts/:id/cancel); F2-C3: +27 (price-lists, salespeople, commission-rules, pricing/unit-price e sales/settings, com HEAD dos GET); F2-B5: +3 (POST, GET e HEAD /api/parties/:id/credit-checks); F2-B4: +15 (catálogo: GET e HEAD de items, items/:id e categories; POST items, duplicate, categories, preview e reajuste; PATCH e DELETE de items/:id e categories/:id); F2-B3: +10 (GET e HEAD /api/parties, /:id e /by-document/:document; POST /api/parties; PATCH e DELETE /:id; POST /:id/roles); F2-A5: +4 (GET e HEAD /api/lookups/fiscal-codes e /:type/:code); F2-H1: +POST /api/companies/additional; F1-FIX6: +4 (GET e HEAD /api/lookups/holidays/:year e /api/lookups/cep/:cep); F1-D3: +2 (GET e HEAD /api/audit/records/:resource/:recordId); F1-F3: +4 (GET e HEAD, POST e DELETE /api/demo-data); F1-F2: +4 (GET e HEAD /api/onboarding/missions; POST dismiss e restore); F1-G1: +2 (GET e HEAD /api/search); F1-C4: +6 (GET+HEAD, POST /api/access/profiles; PUT e DELETE /api/access/profiles/:id; PUT /api/access/members/:userId); F1-D2: +4 (GET+HEAD /api/audit e /api/audit/export.csv); F1-E3: +6 rotas de 2FA (status GET+HEAD, setup, confirm, disable, login/totp); F0-E1: saíram PUT/DELETE do token de push do app de celular; F1-A3: +GET e HEAD /api/lookups/cnpj/:cnpj; F1-E1: +POST /api/auth/session/company
    expect(context.app.routePolicyInventory.filter((route) => route.path.startsWith('/api/mobile/auth/'))).toEqual([]);
    expect(context.app.routePolicyInventory.filter((route) => route.path === '/api/sofia/app/message')).toEqual([]);
    expect(coverage.registered).toHaveLength(118);
    expect(coverage.uncovered).toHaveLength(672); // F3-E1: 10 rotas de cobrança sem política declarada (perfil charges no preValidation + escopo e dono da parcela no serviço; a pública com token e 30/min por IP); F3-D3: 8 rotas de conexões de Open Finance sem política declarada (perfil bank_accounts/reconciliation no preValidation + escopo de conta no serviço; o aviso público com token no caminho e assinatura); F3-F1: 3 rotas do cartão de saúde das integrações sem política declarada (perfil settings no preValidation); F3-D1: 5 rotas de extratos sem política declarada (perfil reconciliation no preParsing/preValidation + escopo de conta no handler); F3-B4: 24 rotas dos cadastros do financeiro sem política declarada (perfil finance_receivables/finance_payables/finance_setup/bank_accounts no preValidation); F2-FIX16: 2 rotas do relatório do legado sem política declarada (settings.edit no preValidation); F2-I3: 21 rotas 410 RESOURCE_MOVED sem política declarada; F2-FIX7: 2 rotas de títulos da pessoa sem política declarada (perfil customers/suppliers no preValidation + finance_receivables no handler); F2-C9: 6 rotas do orçamento por link sem política declarada (perfil sales no preValidation; as 3 públicas com token e limite por IP); F2-H3: 8 rotas da LGPD do titular sem política declarada (privacy_requests no preValidation); F2-D4: 4 rotas de reajuste de contrato sem política declarada (perfil contracts no preValidation); F2-C7: 20 rotas do funil sem política declarada (perfil sales/settings no preValidation); F2-C8: 6 rotas de relatório e resumo do cliente sem política declarada (perfil sales/customers no preValidation); F2-E1: 12 rotas de importação sem política declarada (data_imports no preValidation/preParsing); F2-D3: 12 rotas de contratos sem política declarada (perfil contracts no preValidation); F2-C4: 11 rotas de vendas sem política declarada (perfil sales no preValidation); F2-C6: 6 rotas de comissões sem política declarada (perfil commissions no preValidation); F2-C3: 27 rotas de preços sem política declarada (perfil no preValidation); F2-B5: 3 rotas de consulta de crédito sem política declarada (empresa da sessão + workspace:data + credit_checks no handler); F2-B4: 15 rotas do catálogo sem política declarada (perfil products no preValidation); F2-B3: 10 rotas de pessoas sem política declarada (empresa da sessão + workspace:data + perfil no handler); F2-A5: +4 lookups fiscais sem política declarada (só sessão, como CNPJ/CEP); F2-H1: POST /api/companies/additional sem política declarada (papel do inquilino no handler); F1-FIX6: GET+HEAD dos lookups de feriados e CEP sem política declarada (como o de CNPJ: só autenticação, sem dado da empresa); F1-D3: GET+HEAD do histórico do registro sem política declarada (empresa da sessão + workspace:data:read e view no registro, no handler); F1-F3: 4 rotas de demonstração sem política declarada; F1-F2: 4 rotas de missoes sem politica declarada (empresa da sessao + workspace:data no handler); F1-G1: GET+HEAD /api/search sem política declarada (empresa da sessão + workspace:data:read no handler); F1-C4: 6 rotas de perfis sem política declarada (a regra é users.edit no AccessService, como a auditoria); F1-D2: 4 rotas de auditoria sem política declarada; F1-E3: 6 rotas de 2FA sem política declarada; F1-E1: POST /api/auth/session/company sem política declarada como /api/auth/me; F1-A3: GET+HEAD do lookup de CNPJ sem política declarada (como /api/public-lookups/barcodes); F0-B7: a rota removida não tinha política declarada; F0-B8: nem as 5 de /api/mobile/auth (públicas); F0-E1: nem as 2 de push do app

    await context.close();
  });
});
