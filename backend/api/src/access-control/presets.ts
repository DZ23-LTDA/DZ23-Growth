import {
  ACCESS_ACTIONS,
  ACCESS_RESOURCES,
  type AccessAction,
  type AccessGrant,
  type AccessResource,
  type PresetProfileKey,
} from './access.types.js';

/**
 * Perfis prontos (F1-C1; F2-A2 acrescentou os recursos da F2; F3-A1, os da F3). Fonte única da
 * matriz: as migrações 20261201110000/20261201160000 gravaram a parte da F1, a 20261202000100 a da F2
 * (a 20261202003400 tirou credit_checks do vendedor) e a 20261203000100 grava a da F3 e recria a
 * função de provisionamento com a matriz inteira (f3-recursos-de-acesso-migration.test.ts confere).
 * Recurso novo entra sempre no FIM de ACCESS_RESOURCES e no fim da lista de cada perfil. A matriz
 * não vai para o navegador: o servidor decide e o /me devolve só o acesso efetivo.
 *
 * F3-A1 — significado das ações no financeiro (vale para todas as tarefas da F3):
 * - títulos (finance_receivables/finance_payables): create lança; edit edita, baixa e reprograma;
 *   delete cancela parcela; approve estorna baixa e renegocia;
 * - bank_accounts: create faz transferência; approve estorna transferência;
 * - reconciliation: create importa extrato e concilia; edit ignora linha e mantém regras; approve
 *   desfaz conciliação;
 * - charges: create gera; edit reemite; delete cancela;
 * - payment_batches: create monta lote e lança DDA; approve aprova; edit envia lote aprovado;
 * - finance_setup: edit muda configuração (categorias, centros de custo, régua, alçadas, juros e multa
 *   padrão, DRE gerencial).
 *
 * F4-A1 — significado das ações no fiscal (vale para todas as tarefas da F4); a 20261210000100 grava:
 * - fiscal: view lista e baixa XML/PDF; create emite (venda, contrato, PDV, manual, devolução,
 *   complementar); edit carta de correção, reconsultar, reenviar e-mail; delete cancela e inutiliza;
 *   approve reservado (sem uso na F4);
 * - fiscal_setup: view; edit muda configuração e regras; approve liga produção e emissão automática
 *   (com confirmação vinculada);
 * - fiscal_received: view; edit manifesta e dá ciência; create lança a conta a pagar sugerida.
 */
export type PresetProfile = {
  readonly name: string;
  readonly isOwner: boolean;
  readonly grants: readonly Readonly<AccessGrant>[];
};

const ALL: readonly AccessAction[] = ACCESS_ACTIONS;
const VIEW_CREATE_EDIT: readonly AccessAction[] = ['view', 'create', 'edit'];
const VIEW_CREATE: readonly AccessAction[] = ['view', 'create'];
const VIEW: readonly AccessAction[] = ['view'];
const VIEW_APPROVE: readonly AccessAction[] = ['view', 'approve'];
const VIEW_EDIT: readonly AccessAction[] = ['view', 'edit'];

type GrantSpec = readonly [AccessResource, readonly AccessAction[], ownOnly?: boolean];

function preset(name: string, isOwner: boolean, specs: readonly GrantSpec[]): PresetProfile {
  const grants = specs.map(([resource, actions, ownOnly = false]) => Object.freeze({
    resource,
    // Ordem canônica de ACCESS_ACTIONS, sem repetição.
    actions: Object.freeze(ACCESS_ACTIONS.filter((action) => actions.includes(action))) as AccessAction[],
    ownOnly,
  }));
  return Object.freeze({ name, isOwner, grants: Object.freeze(grants) });
}

const READ_ONLY_EXCLUDED: ReadonlySet<AccessResource> = new Set<AccessResource>([
  'settings', 'users', 'audit', 'credit_checks', 'privacy_requests',
  // F3-A1: somente leitura nunca vê pagamento em lote nem as configurações do financeiro.
  'payment_batches', 'finance_setup',
  // F4-A1: nem as configurações fiscais.
  'fiscal_setup',
]);

const everything: GrantSpec[] = ACCESS_RESOURCES.map((resource) => [resource, ALL]);

export const PRESET_PROFILES: Readonly<Record<PresetProfileKey, PresetProfile>> = Object.freeze({
  dono: preset('Dono', true, everything),
  administrador: preset('Administrador', false, everything),
  financeiro: preset('Financeiro', false, [
    ['finance_receivables', ALL],
    ['finance_payables', ALL],
    ['bank_accounts', ALL],
    ['customers', VIEW_CREATE_EDIT],
    ['purchases', VIEW],
    // F4-A1: emite, corrige e reconsulta; não cancela nem inutiliza.
    ['fiscal', VIEW_CREATE_EDIT],
    ['reports', VIEW],
    ['audit', VIEW],
    ['documents', VIEW_CREATE],
    // F2-A2
    ['suppliers', VIEW_CREATE_EDIT],
    ['commissions', VIEW_APPROVE],
    ['credit_checks', VIEW_CREATE],
    // F3-A1
    ['charges', ALL],
    ['reconciliation', ALL],
    ['payment_batches', ALL],
    ['finance_setup', ALL],
    // F4-A1: vê as configurações fiscais; manifesta e lança as notas recebidas.
    ['fiscal_setup', VIEW],
    ['fiscal_received', VIEW_CREATE_EDIT],
  ]),
  vendedor: preset('Vendedor', false, [
    ['customers', VIEW_CREATE_EDIT],
    ['products', VIEW],
    ['sales', VIEW_CREATE_EDIT, true],
    ['inbox', VIEW_CREATE],
    ['tasks', VIEW_CREATE_EDIT],
    ['calendar', VIEW_CREATE_EDIT],
    // F2-A2: comissões só as suas. F2-FIX18 (decisão do coordenador; plano J2): sem credit_checks — vê
    // só a situação de crédito da pessoa (creditStatus, com customers.view), sem pontuação nem histórico.
    ['commissions', VIEW, true],
    // F3-A1: vê os títulos e gera cobrança só das próprias vendas.
    ['finance_receivables', VIEW, true],
    ['charges', VIEW_CREATE, true],
    // F4-A1: vê as notas das próprias vendas, sem emitir.
    ['fiscal', VIEW, true],
  ]),
  comprador: preset('Comprador', false, [
    ['purchases', VIEW_CREATE_EDIT],
    ['products', VIEW_CREATE_EDIT],
    ['inventory', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['finance_payables', VIEW_CREATE],
    // F2-A2
    ['suppliers', VIEW_CREATE_EDIT],
    // F4-A1: notas recebidas (manifesta e lança a conta a pagar sugerida).
    ['fiscal_received', VIEW_CREATE_EDIT],
  ]),
  atendente: preset('Atendente', false, [
    ['inbox', VIEW_CREATE_EDIT],
    ['customers', VIEW_CREATE_EDIT],
    ['tasks', VIEW_CREATE_EDIT],
    ['calendar', VIEW_CREATE_EDIT],
    ['sales', VIEW],
    // F2-A2: recebe e registra pedidos do titular (LGPD).
    ['privacy_requests', VIEW_CREATE],
  ]),
  contador: preset('Contador', false, [
    ['finance_receivables', VIEW],
    ['finance_payables', VIEW],
    ['bank_accounts', VIEW],
    // F4-A1: carta de correção e reconsulta; não emite nem cancela.
    ['fiscal', VIEW_EDIT],
    ['reports', VIEW],
    ['audit', VIEW],
    ['customers', VIEW],
    ['purchases', VIEW],
    // F2-A2
    ['suppliers', VIEW],
    ['commissions', VIEW],
    // F3-A1
    ['charges', VIEW],
    ['reconciliation', VIEW],
    ['payment_batches', VIEW],
    ['finance_setup', VIEW],
    // F4-A1: edita as regras fiscais (sem approve: não liga produção nem emissão automática) e manifesta.
    ['fiscal_setup', VIEW_EDIT],
    ['fiscal_received', VIEW_EDIT],
  ]),
  // Ver tudo, menos configurações, usuários, auditoria e, da F2, consulta de crédito (dado sensível e
  // pago) e pedidos de privacidade (dados do titular); da F3, pagamentos em lote e configurações do
  // financeiro; da F4, configurações fiscais.
  somente_leitura: preset('Somente leitura', false, ACCESS_RESOURCES
    .filter((resource) => !READ_ONLY_EXCLUDED.has(resource))
    .map((resource): GrantSpec => [resource, VIEW])),
});

/**
 * Perfil inicial pelo papel atual. O papel ATIVO do inquilino (dono/administrador) vale em toda
 * empresa do inquilino, como em effectiveMembershipRole; senão vale o papel da empresa.
 * A migração usa o mesmo mapa (conferido no teste).
 */
export const TENANT_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  tenant_admin: 'administrador',
});

export const COMPANY_ROLE_PRESETS: Readonly<Record<string, PresetProfileKey>> = Object.freeze({
  tenant_owner: 'dono',
  company_owner: 'dono',
  tenant_admin: 'administrador',
  company_admin: 'administrador',
  manager: 'administrador',
  financial: 'financeiro',
  sales: 'vendedor',
  operator: 'atendente',
  accountant: 'contador',
  viewer: 'somente_leitura',
  lawyer: 'somente_leitura',
});

/** Papel desconhecido, de sistema ou de plataforma: menor acesso (falha fechada). */
export const FALLBACK_PRESET_KEY: PresetProfileKey = 'somente_leitura';

export function presetKeyForMembershipRole(
  activeTenantRole: string | null | undefined,
  companyRole: string | null | undefined,
): PresetProfileKey {
  if (activeTenantRole && Object.hasOwn(TENANT_ROLE_PRESETS, activeTenantRole)) {
    return TENANT_ROLE_PRESETS[activeTenantRole]!;
  }
  if (companyRole && Object.hasOwn(COMPANY_ROLE_PRESETS, companyRole)) {
    return COMPANY_ROLE_PRESETS[companyRole]!;
  }
  return FALLBACK_PRESET_KEY;
}
