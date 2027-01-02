import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ROUTE_ACCESS_FRAGMENTS } from '../api/src/access-control/route-inventory/index.js';
import { PRE_F5_PRESET_PROFILE_KEYS } from './helpers/access-matrix-history.js';

import type { AccessAction, AccessGrant, AccessResource, AccessScopes, EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';

/*
 * F3-H2: matriz de acesso do financeiro (REQ-F3-047). Uma linha por rota F3 do inventário (fragmentos `f3-*`) e
 * pelas rotas F3 que entraram em rota antiga (menu fixado nas configurações da empresa). Cada linha diz:
 *   - `rule`: o que o perfil precisa ANTES do corpo (tabela da A1): E de grupos "uma basta" (OU). `notOwnOnly`
 *     marca o recurso que não aceita "só os seus" (o DRE soma a empresa inteira);
 *   - `scope`: o que filtra/nega DEPOIS, com o registro (B5 e cada tarefa): "só os seus" (own), escopo de conta
 *     (conta) e de centro de custo (centro). Fora do escopo → 404 (como inexistente) ou lista filtrada/partial.
 * O teste de unidade confere a regra contra o portão real (403 ACCESS_* ou não) para os 8 perfis prontos e os 3
 * personalizados; o de integração prova no Postgres os casos obrigatórios do plano (escopo e "só os seus").
 */
export type Cond = { readonly resource: AccessResource; readonly action: AccessAction; readonly notOwnOnly?: true };
/** E de grupos; cada grupo é "uma basta". */
export type Rule = readonly (readonly Cond[])[];
export type ScopeTag = 'own' | 'conta' | 'centro';
export type MatrixRow = { readonly rule: Rule | 'public'; readonly scope: readonly ScopeTag[] };

const c = (resource: AccessResource, action: AccessAction, notOwnOnly = false): Cond => (notOwnOnly ? { resource, action, notOwnOnly: true } : { resource, action });
/** Um recurso/ação obrigatório. */
const one = (resource: AccessResource, action: AccessAction): Rule => [[c(resource, action)]];
/** Uma das ações basta. */
const anyOf = (...conds: Cond[]): Rule => [conds];
const both = (...groups: Rule[]): Rule => groups.flat();

const RECV_PAY = (action: AccessAction): Rule => anyOf(c('finance_receivables', action), c('finance_payables', action));
const SETUP_READERS = anyOf(c('finance_receivables', 'view'), c('finance_payables', 'view'), c('finance_setup', 'view'));
const ALL_SCOPES: readonly ScopeTag[] = ['own', 'conta', 'centro'];
const NONE: readonly ScopeTag[] = [];
const PUBLIC: MatrixRow = { rule: 'public', scope: NONE };
const row = (rule: Rule, scope: readonly ScopeTag[] = NONE): MatrixRow => ({ rule, scope });

export const FINANCE_ACCESS_MATRIX: Readonly<Record<string, MatrixRow>> = Object.freeze({
  // f3-cadastros-financeiros (B4)
  'GET /api/finance/categories': row(SETUP_READERS),
  'GET /api/finance/categories/:id': row(SETUP_READERS),
  'POST /api/finance/categories': row(one('finance_setup', 'edit')),
  'PATCH /api/finance/categories/:id': row(one('finance_setup', 'edit')),
  'POST /api/finance/categories/:id/deactivate': row(one('finance_setup', 'edit')),
  'GET /api/finance/cost-centers': row(SETUP_READERS, ['centro']),
  'GET /api/finance/cost-centers/:id': row(SETUP_READERS, ['centro']),
  'POST /api/finance/cost-centers': row(one('finance_setup', 'edit')),
  'PATCH /api/finance/cost-centers/:id': row(one('finance_setup', 'edit'), ['centro']),
  'POST /api/finance/cost-centers/:id/deactivate': row(one('finance_setup', 'edit'), ['centro']),
  'GET /api/finance/bank-accounts': row(one('bank_accounts', 'view'), ['conta']),
  'GET /api/finance/bank-accounts/:id': row(one('bank_accounts', 'view'), ['conta']),
  'POST /api/finance/bank-accounts': row(one('bank_accounts', 'create')),
  'PATCH /api/finance/bank-accounts/:id': row(one('bank_accounts', 'edit'), ['conta']),
  'POST /api/finance/bank-accounts/:id/deactivate': row(one('bank_accounts', 'delete'), ['conta']),
  'GET /api/finance/settings': row(SETUP_READERS),
  'PATCH /api/finance/settings': row(one('finance_setup', 'edit')),
  // r27-trava-do-mes (DIN-1)
  'GET /api/finance/period-lock': row(one('finance_setup', 'view')),
  'POST /api/finance/period-lock/preview': row(anyOf(c('finance_setup', 'edit'), c('finance_setup', 'approve'))),
  'POST /api/finance/period-lock/close': row(one('finance_setup', 'edit')),
  'POST /api/finance/period-lock/reopen': row(one('finance_setup', 'approve')),
  'GET /api/finance/late-facts': row(one('finance_setup', 'view')),
  'POST /api/finance/late-facts/:id/resolve': row(one('finance_setup', 'edit')),
  'GET /api/finance/cancelled-returns': row(one('finance_setup', 'approve')),
  'POST /api/finance/cancelled-returns/fix': row(one('finance_setup', 'approve')),
  // f3-cobrancas (E1)
  'POST /api/finance/installments/:id/charges': row(one('charges', 'create'), ALL_SCOPES),
  'GET /api/finance/charges': row(one('charges', 'view'), ALL_SCOPES),
  'GET /api/finance/charges/:id': row(one('charges', 'view'), ALL_SCOPES),
  'GET /api/finance/charges/availability': row(one('charges', 'view')),
  'POST /api/finance/charges/:id/cancel': row(one('charges', 'delete'), ALL_SCOPES),
  'POST /api/finance/charges/:id/reissue': row(one('charges', 'edit'), ALL_SCOPES),
  'POST /api/finance/charges/:id/refresh': row(one('charges', 'view'), ALL_SCOPES),
  'GET /api/public/charges/:token': PUBLIC,
  // f3-conciliacao (D5)
  'GET /api/finance/reconciliation': row(one('reconciliation', 'view'), ['conta']),
  'GET /api/finance/reconciliation/summary': row(one('reconciliation', 'view'), ['conta']),
  'POST /api/finance/reconciliation/confirm': row(one('reconciliation', 'create'), ['conta']),
  'POST /api/finance/reconciliation/create-title': row(one('reconciliation', 'create'), ['conta', 'centro']),
  'POST /api/finance/reconciliation/transfer': row(one('reconciliation', 'create'), ['conta']),
  'POST /api/finance/reconciliation/ignore': row(one('reconciliation', 'edit'), ['conta']),
  'POST /api/finance/reconciliation/batch': row(one('reconciliation', 'create'), ['conta']),
  'POST /api/finance/reconciliations/:id/undo': row(one('reconciliation', 'approve'), ['conta']),
  'GET /api/finance/reconciliation-rules': row(one('reconciliation', 'view'), ['conta']),
  'POST /api/finance/reconciliation-rules': row(one('reconciliation', 'edit'), ['conta', 'centro']),
  'PATCH /api/finance/reconciliation-rules/:id': row(one('reconciliation', 'edit'), ['conta']),
  'POST /api/finance/reconciliation-rules/:id/deactivate': row(one('reconciliation', 'edit'), ['conta']),
  // f3-conexoes (D3)
  'GET /api/finance/bank-connections': row(one('bank_accounts', 'view'), ['conta']),
  'POST /api/finance/bank-connections': row(one('bank_accounts', 'create')),
  'POST /api/finance/bank-connections/callback': row(one('bank_accounts', 'create')),
  'POST /api/finance/bank-connections/:id/accounts': row(one('bank_accounts', 'edit'), ['conta']),
  'POST /api/finance/bank-connections/:id/sync': row(one('reconciliation', 'create'), ['conta']),
  'DELETE /api/finance/bank-connections/:id': row(one('bank_accounts', 'delete'), ['conta']),
  'POST /api/webhooks/open-finance/:token': PUBLIC,
  // f3-dda (D6)
  'GET /api/finance/dda': row(one('payment_batches', 'view'), ['conta', 'centro']),
  'POST /api/finance/dda/sync': row(one('payment_batches', 'create')),
  'POST /api/finance/dda/:id/launch': row(one('payment_batches', 'create'), ['conta', 'centro']),
  'POST /api/finance/dda/:id/link': row(one('payment_batches', 'create'), ['conta', 'centro']),
  'POST /api/finance/dda/:id/ignore': row(one('payment_batches', 'create'), ['conta', 'centro']),
  // f3-dre (B7): soma a empresa inteira → recusa "só os seus"; escopo de centro/conta → partial: true
  'GET /api/finance/dre': row(both(one('reports', 'view'), [[c('finance_receivables', 'view', true)]], [[c('finance_payables', 'view', true)]]), ['conta', 'centro']),
  'GET /api/finance/dre-layouts': row(anyOf(c('reports', 'view'), c('finance_setup', 'view'))),
  'GET /api/finance/dre-layouts/:id': row(anyOf(c('reports', 'view'), c('finance_setup', 'view'))),
  'POST /api/finance/dre-layouts': row(one('finance_setup', 'edit')),
  'PATCH /api/finance/dre-layouts/:id': row(one('finance_setup', 'edit')),
  'DELETE /api/finance/dre-layouts/:id': row(one('finance_setup', 'edit')),
  'POST /api/finance/dre-layouts/:id/duplicate': row(one('finance_setup', 'edit')),
  // f3-extratos (D1 e F3-PDF)
  'POST /api/finance/bank-accounts/:id/statements': row(one('reconciliation', 'create'), ['conta']),
  'GET /api/finance/bank-accounts/:id/statements': row(one('reconciliation', 'view'), ['conta']),
  'GET /api/finance/bank-transactions': row(one('reconciliation', 'view'), ['conta']),
  'POST /api/finance/bank-accounts/:id/statements/pdf': row(one('reconciliation', 'create'), ['conta']),
  'GET /api/finance/bank-accounts/:id/statements/pdf': row(one('reconciliation', 'view'), ['conta']),
  'GET /api/finance/bank-accounts/:id/statements/pdf/:batchId': row(one('reconciliation', 'view'), ['conta']),
  'POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/review': row(one('reconciliation', 'create'), ['conta']),
  'POST /api/finance/bank-accounts/:id/statements/pdf/:batchId/discard': row(one('reconciliation', 'create'), ['conta']),
  // f3-fluxo (B6)
  'GET /api/finance/balances': row(both(one('bank_accounts', 'view'), RECV_PAY('view')), ALL_SCOPES),
  'GET /api/finance/cash-flow': row(both(one('bank_accounts', 'view'), RECV_PAY('view')), ALL_SCOPES),
  'GET /api/finance/bank-accounts/:id/ledger': row(both(one('bank_accounts', 'view'), RECV_PAY('view')), ALL_SCOPES),
  // f3-lotes (E8)
  'GET /api/finance/payment-batches': row(one('payment_batches', 'view'), ['conta', 'centro']),
  'POST /api/finance/payment-batches': row(one('payment_batches', 'create'), ['conta', 'centro']),
  'GET /api/finance/payment-batches/:id': row(one('payment_batches', 'view'), ['conta', 'centro']),
  'PATCH /api/finance/payment-batches/:id/items': row(one('payment_batches', 'create'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/submit': row(one('payment_batches', 'create'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/approve': row(one('payment_batches', 'approve'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/reject': row(one('payment_batches', 'approve'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/send': row(one('payment_batches', 'edit'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/cancel': row(one('payment_batches', 'delete'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/items/:line/resolve': row(one('payment_batches', 'approve'), ['conta', 'centro']),
  'POST /api/finance/payment-batches/:id/items/:line/cancel-scheduled': row(one('payment_batches', 'approve'), ['conta', 'centro']),
  'GET /api/finance/payment-batches/approval-policies': row(one('payment_batches', 'create')),
  'GET /api/finance/approval-policies': row(one('finance_setup', 'view')),
  'PUT /api/finance/approval-policies': row(one('finance_setup', 'edit')),
  // f3-pix-automatico (E6)
  'POST /api/sales/contracts/:id/pix-mandate': row(both(one('contracts', 'edit'), one('charges', 'create')), ALL_SCOPES),
  'GET /api/sales/contracts/:id/pix-mandate': row(both(one('contracts', 'view'), one('charges', 'view')), ALL_SCOPES),
  'POST /api/finance/pix-mandates/:id/cancel': row(both(one('contracts', 'edit'), one('charges', 'delete')), ALL_SCOPES),
  // f3-recorrencias (B8)
  'GET /api/finance/recurrences': row(RECV_PAY('view'), ALL_SCOPES),
  'POST /api/finance/recurrences': row(RECV_PAY('create'), ['conta', 'centro']),
  'GET /api/finance/recurrences/:id': row(RECV_PAY('view'), ALL_SCOPES),
  'PATCH /api/finance/recurrences/:id': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/recurrences/:id/pause': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/recurrences/:id/resume': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/recurrences/:id/end': row(RECV_PAY('edit'), ALL_SCOPES),
  // f3-regua-entrega e f3-regua (E7)
  'POST /api/webhooks/dunning/:provider': PUBLIC,
  'GET /api/finance/dunning-policy': row(one('finance_setup', 'view')),
  'PUT /api/finance/dunning-policy': row(one('finance_setup', 'edit')),
  'GET /api/finance/installments/:id/dunning': row(one('charges', 'view'), ALL_SCOPES),
  'POST /api/finance/installments/:id/dunning/pause': row(one('charges', 'edit'), ALL_SCOPES),
  'POST /api/finance/installments/:id/dunning/resume': row(one('charges', 'edit'), ALL_SCOPES),
  'PUT /api/parties/:id/dunning-prefs': row(one('customers', 'edit'), ['own']),
  'GET /api/finance/dunning/messages': row(one('charges', 'view'), ALL_SCOPES),
  'POST /api/public/dunning/opt-out/:token': PUBLIC,
  // f3-saude-integracoes (F1)
  'GET /api/integrations/providers': row(one('settings', 'view')),
  'POST /api/integrations/providers/:id/check': row(one('settings', 'edit')),
  // f3-titulos (B5)
  'GET /api/finance/titles': row(RECV_PAY('view'), ALL_SCOPES),
  'POST /api/finance/documents': row(RECV_PAY('create'), ['conta', 'centro']),
  'GET /api/finance/documents/:id': row(RECV_PAY('view'), ALL_SCOPES),
  'PATCH /api/finance/documents/:id': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/documents/:id/clone': row(RECV_PAY('create'), ALL_SCOPES),
  'GET /api/finance/installments/:id/amount-due': row(RECV_PAY('view'), ALL_SCOPES),
  'POST /api/finance/installments/:id/settle': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/installments/:id/reschedule': row(RECV_PAY('edit'), ALL_SCOPES),
  'POST /api/finance/installments/cancel': row(RECV_PAY('delete'), ALL_SCOPES),
  'POST /api/finance/settlements/:id/reverse': row(RECV_PAY('approve'), ALL_SCOPES),
  'POST /api/finance/renegotiations': row(RECV_PAY('approve'), ALL_SCOPES),
  'POST /api/finance/transfers': row(one('bank_accounts', 'create'), ['conta']),
  'POST /api/finance/transfers/:id/reverse': row(one('bank_accounts', 'approve'), ['conta']),
  'GET /api/finance/transfers': row(one('bank_accounts', 'view'), ['conta']),
  'POST /api/finance/documents/:id/attachments': row(RECV_PAY('edit'), ALL_SCOPES),
  'GET /api/finance/documents/:id/attachments/:attachmentId': row(RECV_PAY('view'), ALL_SCOPES),
  'DELETE /api/finance/documents/:id/attachments/:attachmentId': row(RECV_PAY('edit'), ALL_SCOPES),
  'GET /api/finance/suggestions/category': row(RECV_PAY('view')),
  'GET /api/finance/parties/:id/titles': row(RECV_PAY('view'), ALL_SCOPES),
  // f3-webhooks-pagamento (E5)
  'POST /api/webhooks/payments/:provider': PUBLIC,
  'POST /api/webhooks/pix/:hookToken': PUBLIC,
  'POST /api/webhooks/pix/:hookToken/:kind': PUBLIC,
  'GET /api/finance/unapplied-payments': row(one('finance_receivables', 'approve')),
  'POST /api/finance/unapplied-payments/:id/resolve': row(one('finance_receivables', 'approve'), ['conta', 'centro']),
  'GET /api/finance/payment-notices/stopped': row(one('finance_receivables', 'approve')),
  'POST /api/finance/payment-notices/:chargeId/retry': row(one('finance_receivables', 'approve')),
  'POST /api/finance/refund-notices/:noticeId/retry': row(one('finance_receivables', 'approve')),
  'POST /api/finance/pix/webhook': row(one('finance_setup', 'edit')),
  // F3-FIX10: menu fixado (company_settings.menu_pinned) entrou na rota antiga das configurações da empresa.
  'PATCH /api/companies/:id/settings': row(one('settings', 'edit')),
});

/** Rotas F3 fora dos fragmentos `f3-*` (entraram em rota já inventariada). */
export const F3_ROUTES_OUTSIDE_FRAGMENTS: readonly string[] = ['PATCH /api/companies/:id/settings'];

/** POST que só LÊ (reconsulta a situação no provedor): leitura na A1 (charges.view). */
export const READ_LIKE_WRITES: readonly string[] = ['POST /api/finance/charges/:id/refresh'];

/** Rotas F3 do inventário: as dos fragmentos `f3-*` mais as que entraram em rota antiga. */
export function inventoryF3Routes(): Map<string, { fragment: string; decision: (typeof ROUTE_ACCESS_FRAGMENTS)[number]['routes'][string] }> {
  const routes = new Map<string, { fragment: string; decision: (typeof ROUTE_ACCESS_FRAGMENTS)[number]['routes'][string] }>();
  for (const fragment of ROUTE_ACCESS_FRAGMENTS) {
    if (!fragment.name.startsWith('f3-') && fragment.name !== 'r27-trava-do-mes') continue;
    for (const [route, decision] of Object.entries(fragment.routes)) routes.set(route, { fragment: fragment.name, decision });
  }
  return routes;
}

// ------------------------------------------------------------------ perfis
export const SCOPE_IDS = {
  /** Conta X do perfil "restrito à conta X" (o teste de integração troca pelo id real). */
  contaX: '0a0a0a0a-0000-4000-8000-00000000000a',
  /** Centro "Comercial" do perfil "restrito ao centro Comercial". */
  comercial: '0c0c0c0c-0000-4000-8000-00000000000c',
} as const;

export const CUSTOM_PROFILE_KEYS = ['restrito_conta_x', 'restrito_centro_comercial', 'financeiro_sem_approve'] as const;
export type CustomProfileKey = (typeof CUSTOM_PROFILE_KEYS)[number];
export type MatrixProfileKey = PresetProfileKey | CustomProfileKey;
// F5-A1: a matriz do financeiro (F3) segue com os 8 perfis prontos da F3. Os 3 presets da F5 não têm nada do financeiro
// (access-presets-f5.test.ts confere o quadro inteiro deles) e, somados aqui, as rotas de escrita estouram o limite de
// requisições do portão (429) antes de o teste terminar.
export const MATRIX_PROFILE_KEYS: readonly MatrixProfileKey[] = [...PRE_F5_PRESET_PROFILE_KEYS, ...CUSTOM_PROFILE_KEYS];

export const PROFILE_LABELS: Readonly<Record<MatrixProfileKey, string>> = {
  dono: 'Dono', administrador: 'Administrador', financeiro: 'Financeiro', vendedor: 'Vendedor', comprador: 'Comprador',
  atendente: 'Atendente', contador: 'Contador', somente_leitura: 'Somente leitura',
  // F5-A1: presets novos (fora da matriz da F3; rótulo só para o tipo completo).
  operador_caixa: 'Operador de caixa', tecnico: 'Técnico', estoquista: 'Estoquista',
  restrito_conta_x: 'Financeiro só conta X', restrito_centro_comercial: 'Financeiro só centro Comercial', financeiro_sem_approve: 'Financeiro sem aprovar',
};

const financeiroGrants = (): AccessGrant[] => PRESET_PROFILES.financeiro.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly }));

/** Concessões e escopos de cada perfil da matriz (os personalizados partem do Financeiro pronto). */
export function profileDefinition(key: MatrixProfileKey, ids: { contaX: string; comercial: string } = SCOPE_IDS): { isOwner: boolean; grants: AccessGrant[]; scopes: AccessScopes } {
  const all: AccessScopes = { bankAccountIds: 'all', costCenterIds: 'all' };
  switch (key) {
    case 'restrito_conta_x': return { isOwner: false, grants: financeiroGrants(), scopes: { bankAccountIds: [ids.contaX], costCenterIds: 'all' } };
    case 'restrito_centro_comercial': return { isOwner: false, grants: financeiroGrants(), scopes: { bankAccountIds: 'all', costCenterIds: [ids.comercial] } };
    case 'financeiro_sem_approve': return {
      isOwner: false,
      grants: financeiroGrants().map((grant) => ({ ...grant, actions: grant.actions.filter((action) => action !== 'approve') })).filter((grant) => grant.actions.length > 0),
      scopes: all,
    };
    default: {
      const preset = PRESET_PROFILES[key];
      return { isOwner: preset.isOwner, grants: preset.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: all };
    }
  }
}

export function effectiveAccessFor(key: MatrixProfileKey, ids?: { contaX: string; comercial: string }): EffectiveAccess {
  const definition = profileDefinition(key, ids);
  return { profileId: `h2:${key}`, profileName: PROFILE_LABELS[key], ...definition } as EffectiveAccess;
}

// ------------------------------------------------------------------ resultado esperado
export type Expected = { readonly allowed: boolean; readonly label: string };

function condHolds(definition: { isOwner: boolean; grants: AccessGrant[] }, cond: Cond): boolean {
  if (definition.isOwner) return true;
  const grant = definition.grants.find((item) => item.resource === cond.resource);
  if (!grant || !grant.actions.includes(cond.action)) return false;
  return !(cond.notOwnOnly && grant.ownOnly);
}

/** Resultado esperado de um perfil numa rota: "403", "200", "200 só os seus", "200 só conta X", "200 só Comercial"… */
export function expectedFor(key: MatrixProfileKey, route: string): Expected {
  const matrixRow = FINANCE_ACCESS_MATRIX[route];
  if (!matrixRow) throw new Error(`rota sem linha na matriz: ${route}`);
  if (matrixRow.rule === 'public') return { allowed: true, label: 'público (sem sessão)' };
  const definition = profileDefinition(key);
  const allowed = matrixRow.rule.every((group) => group.some((cond) => condHolds(definition, cond)));
  if (!allowed) return { allowed: false, label: '403' };
  const qualifiers: string[] = [];
  const resources = new Set(matrixRow.rule.flat().map((cond) => cond.resource));
  if (matrixRow.scope.includes('own') && !definition.isOwner && definition.grants.some((grant) => resources.has(grant.resource) && grant.ownOnly)) qualifiers.push('só os seus');
  if (matrixRow.scope.includes('conta') && definition.scopes.bankAccountIds !== 'all') qualifiers.push('só conta X');
  if (matrixRow.scope.includes('centro') && definition.scopes.costCenterIds !== 'all') qualifiers.push('só centro Comercial');
  return { allowed: true, label: qualifiers.length ? `200 ${qualifiers.join(', ')}` : '200' };
}

/** Recursos e ações que a linha da matriz cita (para conferir com os `checks` do inventário). */
export function ruleChecks(rule: Rule): string[] {
  return [...new Set(rule.flat().map((cond) => `${cond.resource}.${cond.action}`))].sort();
}
