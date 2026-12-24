/**
 * F7-K2: as regras puras do que a conexão pode. Quem lê e trava o banco é o repositório.
 */
import { PUBLIC_SCOPES, type PublicScope, type ScopeGroup } from '../../../shared/src/public-scopes.js';
import { decideAccess } from '../access-control/access-policy.js';
import { AREA_NAMES, FUNCTION_AREAS, FUNCTION_GROUPS, isRead } from '../function-catalog/index.js';
import { CONNECTION_CHOICES, ConnectionUsageError, needsTouch, refused } from './types.js';

import type { AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { FunctionArea, FunctionGroup } from '../function-catalog/index.js';
import type { ActionUsage, ConnectionCard, ConnectionChoice, ConnectionLimits, ConnectionPair, ConnectionState, DayUsage, TouchReason, UseCheck } from './types.js';

const DAILY_GROUPS: readonly FunctionGroup[] = ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'mensagens'];

/**
 * Os recursos do perfil que cada área usa. Só decide o que a tela oferece: basta alcançar um deles. A conferência de verdade é a da
 * rota, com o perfil da pessoa lido na hora. Vazio = aberto a todo mundo da empresa.
 */
const AREA_RESOURCES: Readonly<Record<FunctionArea, readonly AccessResource[]>> = {
  agenda: ['calendar'], atendimento: ['inbox'], cadastros: ['customers', 'products', 'suppliers'], caixa: ['pos'], compras: ['purchases', 'suppliers'], crm: ['sales', 'customers'],
  documentos: ['documents', 'contracts'], empresa: ['settings', 'users', 'audit', 'privacy_requests'], estoque: ['inventory', 'products'],
  financeiro: ['finance_receivables', 'finance_payables', 'bank_accounts', 'charges', 'reconciliation', 'payment_batches', 'finance_setup', 'credit_checks', 'commissions'],
  fiscal: ['fiscal', 'fiscal_setup', 'fiscal_received'], geral: [], importacao: ['data_imports'], integracoes: ['settings'], lojas: ['sales', 'products', 'inventory'],
  ordens_servico: ['service_orders'], relatorios: ['reports'], sofia: ['sofia'], tarefas: ['tasks'], vendas: ['sales', 'commissions'],
};

const ABOVE_PROFILE = 'O seu perfil não alcança isto nesta empresa.';

export const pairOf = (group: FunctionGroup, area: FunctionArea): ConnectionPair => `${group}.${area}`;

export function isConnectionPair(value: string): value is ConnectionPair {
  const [group, area, rest] = value.split('.');
  return rest === undefined && FUNCTION_GROUPS.some((item) => item === group) && FUNCTION_AREAS.some((item) => item === area);
}

export const groupOfPair = (pair: ConnectionPair): FunctionGroup => pair.slice(0, pair.indexOf('.')) as FunctionGroup;

/** Todo par que tem ao menos uma função no catálogo, em ordem. */
export function knownPairs(cards: readonly ConnectionCard[]): ConnectionPair[] {
  return [...new Set(cards.flatMap((card) => card.groups.map((group) => pairOf(group, card.area))))].sort();
}

function reaches(userId: string, access: EffectiveAccess, group: FunctionGroup, area: FunctionArea): boolean {
  const resources = AREA_RESOURCES[area];
  const actions = group === 'consultar' ? ['view'] as const : ['create', 'edit', 'delete', 'approve'] as const;
  return resources.length === 0 || resources.some((resource) => actions.some((action) => decideAccess(userId, access, { resource, action }).allowed));
}

/** O que esta pessoa pode ligar: o que existe no catálogo e o perfil dela alcança agora. */
export function offeredPairs(cards: readonly ConnectionCard[], userId: string, access: EffectiveAccess): ConnectionPair[] {
  return knownPairs(cards).filter((pair) => {
    const [group, area] = pair.split('.') as [FunctionGroup, FunctionArea];
    return reaches(userId, access, group, area);
  });
}

export function pairsForChoice(choice: ConnectionChoice, offered: readonly ConnectionPair[]): ConnectionPair[] {
  if (choice === 'tudo') return [...offered];
  return offered.filter((pair) => (choice === 'consultar' ? groupOfPair(pair) === 'consultar' : DAILY_GROUPS.includes(groupOfPair(pair))));
}

/** Qual das três escolhas a tela marca. */
export function choiceOf(allowed: readonly ConnectionPair[], offered: readonly ConnectionPair[]): ConnectionChoice | 'personalizado' {
  const current = [...allowed].sort().join();
  return CONNECTION_CHOICES.find((choice) => pairsForChoice(choice, offered).join() === current) ?? 'personalizado';
}

export interface GroupOption {
  group: FunctionGroup;
  label: string;
  available: boolean;
  /** Por que está apagado. */
  reason?: string;
  areas: { area: FunctionArea; pair: ConnectionPair; label: string; available: boolean; reason?: string }[];
}

/** Grupo sem nenhuma função no catálogo não aparece; o que o perfil não alcança aparece apagado, com o motivo. */
export function groupOptions(cards: readonly ConnectionCard[], userId: string, access: EffectiveAccess): GroupOption[] {
  const known = knownPairs(cards);
  const offered = new Set(offeredPairs(cards, userId, access));
  return FUNCTION_GROUPS.flatMap((group) => {
    const areas = known.filter((pair) => groupOfPair(pair) === group).map((pair) => {
      const area = pair.slice(group.length + 1) as FunctionArea;
      return { area, pair, label: AREA_NAMES[area], available: offered.has(pair), ...(offered.has(pair) ? {} : { reason: ABOVE_PROFILE }) };
    });
    if (areas.length === 0) return [];
    const available = areas.some((area) => area.available);
    return [{ group, label: PUBLIC_SCOPES[`grupo:${group}`].label, available, ...(available ? {} : { reason: ABOVE_PROFILE }), areas }];
  });
}

/** Grupos que a autorização tem e este token não: o aplicativo os devolveu na renovação. */
export function withdrawnGroups(grantGroups: readonly ScopeGroup[], tokenScopes: readonly PublicScope[]): ScopeGroup[] {
  return grantGroups.filter((group) => !tokenScopes.includes(`grupo:${group}`));
}

type Granted = Pick<ConnectionState, 'allowed' | 'catalogVersion'>;

const pairsOn = (permission: Granted, card: Pick<ConnectionCard, 'groups' | 'area'>, withdrawn: readonly ScopeGroup[]): boolean =>
  card.groups.length > 0 && card.groups.every((group) => permission.allowed.includes(pairOf(group, card.area)) && !withdrawn.includes(group));

/** Ação que chegou depois da autorização. Consulta não: ela só lê, no grupo e na área já ligados. */
const isNewer = (permission: Granted, card: Pick<ConnectionCard, 'risk' | 'since'>): boolean => !isRead(card) && card.since > permission.catalogVersion;

/** A conexão tem esta função ligada? É a visibilidade da busca (`catalog.search(texto, (card) => connectionAllows(estado, card, devolvidos))`). */
export function connectionAllows(permission: Granted, card: Pick<ConnectionCard, 'groups' | 'area' | 'risk' | 'since'>, withdrawn: readonly ScopeGroup[] = []): boolean {
  return pairsOn(permission, card, withdrawn) && !isNewer(permission, card);
}

/** O que chegou depois da autorização, em grupo e área já ligados: a tela mostra e pede um clique. */
export function newsFor<C extends ConnectionCard>(permission: Granted, cards: readonly C[]): C[] {
  return cards.filter((card) => pairsOn(permission, card, []) && isNewer(permission, card));
}

/** Pode usar esta função agora? Não olha valor nem quantidade: isso é a reserva. */
export function checkUse(state: ConnectionState, card: ConnectionCard, company: { mcpEnabled: boolean; stopped: boolean }, withdrawn: readonly ScopeGroup[] = []): UseCheck {
  if (state.closed) return refused('conexao_encerrada');
  if (state.pausedAt) return refused('conexao_pausada');
  if (state.resource === 'mcp' && !company.mcpEnabled) return refused('assistentes_desligados');
  // O desligamento geral (F7-C5) é de ações: consultar continua.
  if (company.stopped && !isRead(card)) return refused('desligamento_geral');
  if (!pairsOn(state, card, withdrawn)) return refused('funcao_nao_ligada');
  if (isNewer(state, card)) return refused('funcao_nova');
  return card.risk === 'tela' || card.exception !== undefined ? needsTouch('sempre_na_tela') : { status: 'ok' };
}

/** O que a ação gasta. Valor quebrado ou negativo é erro, nunca arredondado. */
export function usageOf(card: Pick<ConnectionCard, 'groups' | 'route' | 'deletes' | 'maxItems'>, amountCents: number | 'sem_valor' | null, items = 1): ActionUsage {
  if (typeof amountCents === 'number' && !(Number.isSafeInteger(amountCents) && amountCents >= 0)) throw new ConnectionUsageError('CONNECTION_USAGE_INVALID', 'o valor precisa ser em centavos inteiros, zero ou mais.');
  if (!Number.isSafeInteger(items) || items < 1) throw new ConnectionUsageError('CONNECTION_USAGE_INVALID', 'a quantidade de itens precisa ser um inteiro, 1 ou mais.');
  return {
    cents: amountCents === 'sem_valor' ? 0 : amountCents,
    invoices: card.groups.includes('fiscal') ? items : 0, messages: card.groups.includes('mensagens') ? items : 0,
    deletions: card.deletes || card.route.startsWith('DELETE ') ? items : 0, items, maxItems: card.maxItems,
  };
}

/** O primeiro limite que a ação passa; `null` = cabe. Igual ao limite ainda cabe. */
export function limitReason(usage: ActionUsage, day: DayUsage, limits: ConnectionLimits, companyDayCents: number): TouchReason | null {
  if (usage.cents === null) return 'valor_desconhecido';
  if (usage.items > Math.min(limits.bulkItems, usage.maxItems ?? limits.bulkItems)) return 'itens_demais';
  if (usage.cents > limits.perActionCents) return 'limite_por_acao';
  if (day.connectionCents + usage.cents > limits.perDayCents) return 'limite_do_dia';
  if (day.companyCents + usage.cents > companyDayCents) return 'limite_da_empresa';
  if (usage.invoices > 0 && day.invoices + usage.invoices > limits.invoicesPerDay) return 'limite_de_notas';
  if (usage.messages > 0 && day.messages + usage.messages > limits.messagesPerDay) return 'limite_de_mensagens';
  if (usage.deletions > 0 && day.deletions + usage.deletions > limits.deletionsPerDay) return 'limite_de_exclusoes';
  return null;
}
