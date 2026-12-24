/**
 * F7-K1: a busca de funções. Procura nas palavras do dono ("tirar nota", "fiado"), sem ligar para acento, maiúscula ou plural.
 *
 * Função com ficha só aparece se a conexão pode usar. Função que ainda não tem ficha aparece sempre, com a verdade: não está
 * disponível pela IA, e o link da tela. Ela não roda, então mostrar não dá poder nenhum.
 */
import type { FunctionArea, FunctionCard, FunctionVisibility, SearchResult, WaitingFunction } from './types.js';

export const MAX_RESULTS = 8;

const NOT_YET = 'Ainda não disponível pela IA; faça no DZ23.';
const NOT_YET_NO_SCREEN = 'Ainda não disponível pela IA nem por tela no DZ23.';
const ONE_TOUCH = 'Termina com um toque no DZ23.';

/** Palavras que não ajudam a achar função. "Quanto" e "tenho" ficam de fora e só contam na frase inteira. */
const STOP = new Set((
  'a o as os um uma uns umas de do da dos das e ou em no na nos nas para pra pro por pelo pela com sem que se meu minha meus minhas seu sua '
  + 'eu ele ela me te lhe isso este esta esse essa ao aos quero queria preciso posso como quanto quantos quanta tenho tem ter foi ser ver'
).split(' '));

/** Tela de cada área; a rota mais específica vem antes. `null`: o DZ23 ainda não tem tela para isso. */
const AREA_SCREENS: Readonly<Record<FunctionArea, string | null>> = {
  agenda: '/dashboard/agenda', atendimento: '/dashboard/mensagens', cadastros: '/dashboard/contatos', caixa: '/dashboard/caixa',
  compras: '/dashboard/compras', crm: '/dashboard/funil', documentos: '/dashboard/documentos', empresa: '/dashboard/configuracoes',
  estoque: '/dashboard/estoque', financeiro: '/dashboard/financeiro', fiscal: '/dashboard/fiscal', geral: '/dashboard',
  importacao: '/dashboard/configuracoes/importar-dados', integracoes: '/dashboard/configuracoes/integracoes', lojas: null,
  ordens_servico: '/dashboard/ordens-de-servico', relatorios: '/dashboard/relatorios', sofia: '/dashboard/sofia', tarefas: '/dashboard/tarefas',
  vendas: '/dashboard/vendas',
};
const ROUTE_SCREENS: readonly (readonly [prefix: string, screen: string])[] = [
  ['/api/catalog/', '/dashboard/produtos'],
  ['/api/financial-documents', '/dashboard/documentos-financeiros'],
  ['/api/finance/bank-accounts/:id/statements', '/dashboard/conciliacao'],
  ['/api/finance/bank-', '/dashboard/bancos'], ['/api/finance/transfers', '/dashboard/bancos'],
  ['/api/finance/reconciliation', '/dashboard/conciliacao'], ['/api/card-reconciliation', '/dashboard/conciliacao'],
  ['/api/finance/charges', '/dashboard/cobrancas'], ['/api/finance/unapplied-payments', '/dashboard/cobrancas'],
  ['/api/finance/payment-batches', '/dashboard/pagamentos'], ['/api/finance/dda', '/dashboard/pagamentos'],
  ['/api/commissions', '/dashboard/comissoes'],
  ['/api/purchases/', '/dashboard/compras'],
  ['/api/service-orders/checklist-templates', '/dashboard/ordens-de-servico/modelos-de-checklist'],
  ['/api/users', '/dashboard/configuracoes/usuarios-e-perfis'], ['/api/access/', '/dashboard/configuracoes/usuarios-e-perfis'],
  ['/api/billing/', '/dashboard/planos'], ['/api/privacy/', '/dashboard/configuracoes/privacidade-titulares'],
  ['/api/parties/:id/anonymize', '/dashboard/configuracoes/privacidade-titulares'],
  ['/api/whatsapp', '/dashboard/whatsapp'], ['/api/integration-connections/meta_whatsapp', '/dashboard/whatsapp'],
  ['/api/developer/', '/dashboard/desenvolvedores'],
  ['/api/knowledge', '/dashboard/base-conhecimento'], ['/api/agents', '/dashboard/agentes'],
  ['/api/agent-tool-operations', '/dashboard/aprovacoes'], ['/api/health-score-settings', '/dashboard/saude-negocio'],
];
/** Configuração sem endereço próprio na lista de cima abre a tela de configurações da área. */
const SETTINGS_SCREENS: Readonly<Partial<Record<FunctionArea, string>>> = {
  agenda: '/dashboard/configuracoes/agenda', caixa: '/dashboard/configuracoes/caixa', estoque: '/dashboard/configuracoes/estoque',
  financeiro: '/dashboard/configuracoes/financeiro', fiscal: '/dashboard/configuracoes/fiscal', vendas: '/dashboard/configuracoes/vendas',
};

export const SCREENS: readonly string[] = [...new Set([
  ...Object.values(AREA_SCREENS).filter((screen) => screen !== null), ...ROUTE_SCREENS.map(([, screen]) => screen), ...Object.values(SETTINGS_SCREENS),
])];

export function screenOf(item: Pick<WaitingFunction, 'route' | 'area' | 'group'>): string | null {
  const path = item.route.slice(item.route.indexOf(' ') + 1);
  const exact = ROUTE_SCREENS.find(([prefix]) => path.startsWith(prefix));
  if (exact) return exact[1];
  return (item.group === 'configuracoes' ? SETTINGS_SCREENS[item.area] : undefined) ?? AREA_SCREENS[item.area];
}

function plain(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
}

/** Plural simples do português: notas → nota, comissoes → comissao, fiscais → fiscal. */
function singular(word: string): string {
  if (word.length < 4) return word;
  if (/(?:oes|aes)$/u.test(word)) return `${word.slice(0, -3)}ao`;
  if (/[aeou]is$/u.test(word)) return `${word.slice(0, -2)}l`;
  if (/(?:r|z)es$/u.test(word)) return word.slice(0, -2);
  if (/ns$/u.test(word)) return `${word.slice(0, -2)}m`;
  return /[aeiou]s$/u.test(word) ? word.slice(0, -1) : word;
}

const wordsOf = (text: string): string[] => plain(text).split(' ').filter(Boolean).map(singular);
/** "pra" e "para" são a mesma palavra na frase. */
const phraseOf = (text: string): string => wordsOf(text).map((word) => (word === 'pra' ? 'para' : word)).join(' ');
const usefulOf = (text: string): string[] => [...new Set(wordsOf(text).filter((word) => !STOP.has(word)))];

interface Entry {
  title: string;
  phrases: ReadonlySet<string>;
  titlePhrase: string;
  titleWords: ReadonlySet<string>;
  words: ReadonlySet<string>;
  legacy: boolean;
  card?: FunctionCard;
  waiting?: WaitingFunction;
}

function entryOf(title: string, keywords: readonly string[], source: Pick<Entry, 'card' | 'waiting'>): Entry {
  const titleWords = new Set(usefulOf(title));
  return {
    title, titleWords, titlePhrase: phraseOf(title), phrases: new Set(keywords.map(phraseOf)),
    words: new Set([...titleWords, ...keywords.flatMap(usefulOf)]), legacy: source.card?.legacy === true, ...source,
  };
}

export function createSearch(cards: readonly FunctionCard[], waiting: readonly WaitingFunction[]) {
  const entries = [
    ...cards.map((card) => entryOf(card.title, card.keywords, { card })),
    ...waiting.map((item) => entryOf(item.title, item.keywords, { waiting: item })),
  ];
  const frequency = new Map<string, number>();
  for (const entry of entries) for (const word of entry.words) frequency.set(word, (frequency.get(word) ?? 0) + 1);
  /** Palavra rara vale mais: "danfe" pesa mais que "nota". */
  const weight = (word: string) => Math.log(1 + entries.length / (frequency.get(word) ?? entries.length));

  return (query: string, visible: FunctionVisibility, limit: number = MAX_RESULTS): SearchResult[] => {
    const phrase = phraseOf(query);
    const words = usefulOf(query);
    if (words.length === 0) return [];
    const total = words.reduce((sum, word) => sum + weight(word), 0);
    const score = (entry: Entry): number => {
      let points = 0;
      let matched = 0;
      for (const word of words) {
        if (!entry.words.has(word)) continue;
        matched += weight(word);
        points += (entry.titleWords.has(word) ? 1 : 0.8) * weight(word);
      }
      const exact = entry.titlePhrase === phrase ? 3 : entry.phrases.has(phrase) ? 2 : 0;
      // Metade do peso da pergunta tem de bater; senão uma palavra solta traria qualquer coisa.
      if (exact === 0 && matched < total / 2) return 0;
      const focus = words.filter((word) => entry.titleWords.has(word)).length / Math.max(entry.titleWords.size, 1);
      return exact + points / total + 0.3 * focus - (entry.legacy ? 0.6 : 0);
    };
    return entries
      .filter((entry) => !entry.card || visible(entry.card))
      .map((entry) => ({ entry, points: score(entry) }))
      .filter(({ points }) => points > 0)
      .sort((left, right) => right.points - left.points || Number(!left.entry.card) - Number(!right.entry.card) || (left.entry.title < right.entry.title ? -1 : 1))
      .slice(0, Math.max(1, Math.min(Math.trunc(limit) || MAX_RESULTS, MAX_RESULTS)))
      .map(({ entry }) => resultOf(entry));
  };
}

function resultOf({ title, card, waiting }: Entry): SearchResult {
  if (card) {
    return {
      status: 'disponivel', key: card.key, title, description: card.description, groups: card.groups, area: card.area, risk: card.risk,
      sensitive: card.risk === 'leitura_sensivel', foreignText: card.foreignText, ...(card.risk === 'tela' ? { note: ONE_TOUCH } : {}),
    };
  }
  if (!waiting) throw new Error('FUNCTION_CATALOG_ENTRY_EMPTY');
  const screen = screenOf(waiting);
  return { status: 'ainda_nao', title, area: waiting.area, note: screen === null ? NOT_YET_NO_SCREEN : NOT_YET, screen };
}
