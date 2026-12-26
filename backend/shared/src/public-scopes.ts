/**
 * F7-A5 (REQ-F7-032; plano da F7, decisões 9 e 11): escopos públicos — a lista FECHADA do que um aplicativo de fora (OAuth)
 * ou uma chave de API pode pedir.
 *
 * Um escopo é só um TETO: ele aponta para recursos e ações do perfil (`access-control.ts`) e nunca dá acesso sozinho. O
 * acesso de cada chamada é perfil ∩ escopo, com o perfil lido na hora (F7-B3).
 *
 * Regras que o teste `public-scopes.test.ts` prende:
 * - não existe escopo de aprovar nem de excluir: nenhum aponta para `approve` ou `delete`;
 * - as 13 permissões que as chaves de API já usavam continuam aqui, com o mesmo nome;
 * - `oauth: false` = o nome existe para a chave de API, mas nenhum aplicativo de fora pode recebê-lo por OAuth.
 */
import type { AccessAction, AccessResource } from './access-control.js';

/** F7-K2: os grupos do catálogo de funções (os mesmos de `function-catalog/types.ts`; o teste compara). */
export const SCOPE_GROUPS = ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'financeiro', 'mensagens', 'configuracoes'] as const;
export type ScopeGroup = (typeof SCOPE_GROUPS)[number];

export interface PublicScopeAccess {
  readonly resource: AccessResource;
  readonly actions: readonly AccessAction[];
}

export interface PublicScopeDefinition {
  /** O que a pessoa lê na tela de autorização. */
  readonly label: string;
  /** Teto do escopo no perfil. Vazio = não alcança recurso nenhum. */
  readonly access: readonly PublicScopeAccess[];
  /** Pode ser concedido a um aplicativo de fora pelo servidor OAuth. */
  readonly oauth: boolean;
  /**
   * F7-K2: escopo de grupo do catálogo. Não alcança recurso nenhum por rota direta (`access` vazio): quem decide é a permissão da
   * conexão (grupo e área, limites e pausa), conferida a cada função.
   */
  readonly group?: ScopeGroup;
}

const VIEW = ['view'] as const;
const CREATE_EDIT = ['create', 'edit'] as const;

const define = <K extends string>(scopes: Record<K, PublicScopeDefinition>): Readonly<Record<K, PublicScopeDefinition>> => Object.freeze(scopes);

export const PUBLIC_SCOPES = define({
  // Nomes que as chaves de API já usam (`DeveloperApiKeyPermission`).
  'contacts:read': { label: 'Ver clientes e contatos', access: [{ resource: 'customers', actions: VIEW }], oauth: true },
  'contacts:write': { label: 'Cadastrar e editar clientes e contatos', access: [{ resource: 'customers', actions: CREATE_EDIT }], oauth: true },
  'products:read': { label: 'Ver produtos e serviços', access: [{ resource: 'products', actions: VIEW }], oauth: true },
  'products:write': { label: 'Cadastrar e editar produtos e serviços', access: [{ resource: 'products', actions: CREATE_EDIT }], oauth: true },
  'deals:read': { label: 'Ver negociações', access: [{ resource: 'sales', actions: VIEW }], oauth: true },
  'deals:write': { label: 'Criar e editar negociações', access: [{ resource: 'sales', actions: CREATE_EDIT }], oauth: true },
  'invoices:read': { label: 'Ver cobranças emitidas aos clientes', access: [{ resource: 'finance_receivables', actions: VIEW }], oauth: true },
  // Por rota direta, ninguém lança cobrança nem envia mensagem com OAuth. Pelo catálogo (escopos `grupo:*`), sim: com prévia e limites.
  'invoices:write': { label: 'Lançar contas a receber', access: [{ resource: 'finance_receivables', actions: ['create'] }], oauth: false },
  'whatsapp:send': { label: 'Enviar mensagens pelo WhatsApp', access: [{ resource: 'inbox', actions: ['create'] }], oauth: false },
  'webhooks:manage': { label: 'Gerenciar avisos automáticos (webhooks)', access: [{ resource: 'settings', actions: ['view', 'edit'] }], oauth: true },
  'modules:read': { label: 'Ver os módulos da empresa', access: [{ resource: 'settings', actions: VIEW }], oauth: false },
  'reports:read': { label: 'Ver relatórios', access: [{ resource: 'reports', actions: VIEW }], oauth: true },
  // Nome antigo sem recurso no DZ23: não alcança nada e ninguém o recebe por OAuth.
  'gym:checkin': { label: 'Registrar entrada na academia', access: [], oauth: false },
  // F7-LOTE-IA: antes vinha junto com modules:read. Só para chave de API, e a tela não a marca sozinha.
  'sofia:message': { label: 'Conversar com a Sofia', access: [{ resource: 'sofia', actions: ['create'] }], oauth: false },
  // Novos na F7.
  'balances:read': { label: 'Ver saldos das contas', access: [{ resource: 'bank_accounts', actions: VIEW }], oauth: true },
  'receivables:read': { label: 'Ver contas a receber', access: [{ resource: 'finance_receivables', actions: VIEW }], oauth: true },
  'payables:read': { label: 'Ver contas a pagar', access: [{ resource: 'finance_payables', actions: VIEW }], oauth: true },
  'sales:read': { label: 'Ver vendas e orçamentos', access: [{ resource: 'sales', actions: VIEW }], oauth: true },
  'sales:write': { label: 'Criar e editar orçamentos e pedidos de venda', access: [{ resource: 'sales', actions: CREATE_EDIT }], oauth: true },
  'fiscal:read': { label: 'Ver notas fiscais', access: [{ resource: 'fiscal', actions: VIEW }], oauth: true },
  'inventory:read': { label: 'Ver estoque', access: [{ resource: 'inventory', actions: VIEW }], oauth: true },
  // Aceito de aplicativo que já o pede: vale como preparar, e nunca executa sozinho. O que a conexão pode vem dos grupos.
  'actions:propose': { label: 'Propor ações para você aprovar no DZ23', access: [{ resource: 'sofia', actions: ['create'] }], oauth: true },
  // F7-K2: um por grupo do catálogo. Os outros nomes continuam valendo como estão.
  'grupo:consultar': { label: 'Consultar', access: [], oauth: true, group: 'consultar' },
  'grupo:cadastrar': { label: 'Cadastrar e editar', access: [], oauth: true, group: 'cadastrar' },
  'grupo:vender_cobrar': { label: 'Vender e cobrar', access: [], oauth: true, group: 'vender_cobrar' },
  'grupo:fiscal': { label: 'Notas fiscais', access: [], oauth: true, group: 'fiscal' },
  'grupo:financeiro': { label: 'Financeiro', access: [], oauth: true, group: 'financeiro' },
  'grupo:mensagens': { label: 'Mensagens', access: [], oauth: true, group: 'mensagens' },
  'grupo:configuracoes': { label: 'Configurações', access: [], oauth: true, group: 'configuracoes' },
});

export type PublicScope = keyof typeof PUBLIC_SCOPES;

export const PUBLIC_SCOPE_KEYS = Object.freeze(Object.keys(PUBLIC_SCOPES) as PublicScope[]);

export const OAUTH_SCOPE_KEYS = Object.freeze(PUBLIC_SCOPE_KEYS.filter((scope) => PUBLIC_SCOPES[scope].oauth));

export function isPublicScope(value: string): value is PublicScope {
  return Object.hasOwn(PUBLIC_SCOPES, value);
}

/** O grupo do escopo; `undefined` = escopo de recurso. */
export function groupOfScope(scope: PublicScope): ScopeGroup | undefined {
  return PUBLIC_SCOPES[scope].group;
}

/** O teto dos escopos deixa fazer esta ação neste recurso? (O perfil da pessoa ainda precisa deixar também.) */
export function scopesAllow(scopes: readonly PublicScope[], resource: AccessResource, action: AccessAction): boolean {
  return scopes.some((scope) => PUBLIC_SCOPES[scope].access.some((entry) => entry.resource === resource && entry.actions.includes(action)));
}
