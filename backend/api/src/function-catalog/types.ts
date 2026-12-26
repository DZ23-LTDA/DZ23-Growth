/**
 * F7-K1: o contrato do catálogo de funções (adendo da DEC-70, §4.1; ADR-0012).
 *
 * A ficha não tem regra de negócio: diz qual rota da tela atende, o grupo, a área e o risco, e como mostrar a prévia.
 * A permissão da conexão guarda grupo E área (R-F7-76): função que chega depois, em área nova, não liga sozinha.
 */
import type { ZodType } from 'zod';
import type { RecordLink, RecordRef } from '../database/record-guard.js';

export const FUNCTION_GROUPS = ['consultar', 'cadastrar', 'vender_cobrar', 'fiscal', 'financeiro', 'mensagens', 'configuracoes'] as const;
export type FunctionGroup = typeof FUNCTION_GROUPS[number];

export const FUNCTION_AREAS = [
  'agenda', 'atendimento', 'cadastros', 'caixa', 'compras', 'crm', 'documentos', 'empresa', 'estoque', 'financeiro', 'fiscal', 'geral',
  'importacao', 'integracoes', 'lojas', 'ordens_servico', 'relatorios', 'sofia', 'tarefas', 'vendas',
] as const;
export type FunctionArea = typeof FUNCTION_AREAS[number];

export type FunctionRisk = 'leitura' | 'leitura_sensivel' | 'medio' | 'alto' | 'tela';
export type FunctionException = 'dinheiro' | 'acesso' | 'aprovacao';
export type RouteKey = `${'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'} /api/${string}`;

export interface FunctionInput { params?: ZodType; query?: ZodType; body?: ZodType }

export interface ActionPreview {
  /** A linha que a pessoa lê e que volta igual na confirmação. */
  summary: string;
  amountCents?: number;
  effects: string[];
  reversible: boolean;
  /** Como desfazer, ou por que não dá. */
  undoNote?: string;
}

/** Destinatário sempre lido do cadastro, nunca do que a IA mandou. */
export interface Recipient { recordId: string; name: string; channel: 'email' | 'whatsapp' | 'link' }

/**
 * De onde sai o "antes": `registro` lê o registro pela rota de ver; `rota` pede a prévia à rota da tela; `entrada` não lê nada. Sem `input`, a
 * leitura leva só os `params` da ação. `query` e `body` são os esquemas do que `input` devolve (F7-K4).
 */
export type FunctionPreview = { kind: 'rota' | 'registro'; route: string; query?: ZodType; body?: ZodType; input?(input: unknown): unknown } | { kind: 'entrada' };

/** Como um campo enviado aparece para a pessoa (F7-FIX-K4). `percentual` e `quantidade` podem vir em número ou em texto. */
export interface ActionField {
  /** Como o dono chama o campo: 'Juros', 'Passar do limite de crédito'. */
  label: string;
  as: 'centavos' | 'data' | 'texto' | 'sim_nao' | 'registro' | 'quantidade' | 'percentual' | 'estrutura';
  /** Número que não entra no valor da ação: escreva por quê. Sem isto, o servidor confere que ele muda o valor. */
  outsideAmount?: string;
  /** Desconto, abatimento ou retenção: quanto maior, menor o valor da ação. Sem isto, aumentar o campo tem de aumentar o valor. */
  lowers?: true;
  /** Só em `registro`: de onde sai o nome mostrado no lugar do código. */
  table?: 'parties' | 'fin_bank_accounts' | 'fin_categories' | 'catalog_items' | 'price_lists' | 'salespeople';
}
/** Pelo caminho: `interestCents`, `installments[].amountCents`, `query.x`, `params.x`. `servidor` = a IA não manda; o servidor preenche. */
export type ActionFields = Readonly<Record<string, ActionField | 'servidor'>>;

/** O que a consulta do resultado disse (F7-K4). Só diga `aconteceu` ou `nao_aconteceu` com a prova da rota; na dúvida, `incerto`. */
export type OutcomeVerdict = 'aconteceu' | 'nao_aconteceu' | 'incerto';

export interface TouchedRecord { resource: string; recordId: string }

/** O que o contrato da rota ainda não descreve. Fica na lista de pendências, para a ficha não nascer muda. */
export type FieldGapKind = 'fora_do_contrato' | 'filtros_so_em_texto' | 'filtros_nao_declarados' | 'corpo' | 'resposta';
export interface FieldGap { kind: FieldGapKind; detail?: string }

export type AlsoUpdates = RecordLink & { why: string };

export interface FunctionCard {
  /** 'notas.emitir_da_venda'. Nunca muda depois de publicada. */
  key: string;
  /**
   * Toda ação diz: 1 quando nasce, e mais 1 quando muda o efeito, o valor, a prova ou o que a pessoa confere. A lista dos campos que contam está em
   * `CARD_CONTENT` (`card-versions.ts`), e campo novo tem de entrar nela. Reescrever um motivo não conta. Versão nova religa a ficha desligada: só suba depois de corrigir (F7-FIX-K4E).
   */
  version?: number;
  title: string;
  /** Até 300 caracteres. Diz o que a função faz, não como a IA deve se portar. */
  description: string;
  /** Como o dono fala: 'nota', 'danfe', 'faturar'. */
  keywords: string[];
  route: RouteKey;
  /** Todos precisam estar ligados na conexão. */
  groups: FunctionGroup[];
  area: FunctionArea;
  risk: FunctionRisk;
  /** Só com risco 'tela'. */
  exception?: FunctionException;
  /** O MESMO objeto que a rota da tela confere. */
  input: FunctionInput;
  /** Conferido no código da rota: ela não recebe corpo. Sem isso, ação sem corpo no contrato não sobe. */
  noBody?: true;
  /** A resposta pode trazer texto escrito por gente de fora. */
  foreignText: boolean;
  preview?: FunctionPreview;
  /** `before`: o `data` da resposta da rota da prévia; `null` quando a prévia é a própria entrada. Nome vindo do cadastro vai com `quoted` (T8). */
  describe?(input: unknown, before: unknown): ActionPreview;
  /**
   * Toda ação diz: cada campo que a rota aceita, com o nome que a pessoa lê. O servidor escreve no resumo tudo o que veio (F7-FIX-K4). Com prévia
   * lida do registro, o código do endereço fica de fora: é o próprio registro. Com dois códigos no endereço, os dois entram (`params.x`).
   */
  fields?: ActionFields;
  /**
   * Os registros que a ação muda, tirados SÓ da entrada: se mudarem antes de a rota gravar, nada é feito. Toda ação diz `records` ou `createsOnly`,
   * nunca os dois. O serviço recusa lista vazia, código inválido e registro que não existe, e confere no banco que a rota não mudou outro (F7-FIX-K4B).
   */
  records?(input: unknown): RecordRef[];
  /** A ação só cria registro novo. Escreva por quê. Não vale em rota com código no endereço nem com prévia que lê um registro. */
  createsOnly?: string;
  /**
   * A rota também muda registros LIGADOS aos de `records`, na ordem em que se chega a eles: por quê (a pessoa lê isto na prévia) e por qual coluna. São
   * lidos e guardados com a versão, como os de `records`. Mudar qualquer outro registro, de qualquer tabela, desfaz a gravação (F7-FIX-K4C). O dono entra
   * aqui também: cancelar a última parcela cancela o título, e o título precisa ser dito.
   */
  alsoUpdates?: readonly AlsoUpdates[];
  /**
   * A rota fala com alguém fora do DZ23 (e-mail, cobrança, banco, SEFAZ, loja), ou deixa na fila o que vai sair depois (a mensagem do atendimento): com
   * quem e o quê, na frase que a pessoa lê na prévia. Sem isto, nada sai nem entra na fila. A rota também precisa estar em `external-effects.ts` com a
   * garantia de não fazer duas vezes; sem garantia, a ficha não sobe (F7-FIX-K4G).
   */
  sendsOut?: string;
  /** Toda ação diz UM dos dois. `writesOnce`: a rota grava tudo numa transação só (há prova em teste). O servidor conta, e ficha que mentiu para de valer. */
  writesOnce?: true;
  /** A rota grava mais de uma vez, ou grava e depois fala com terceiro (a SEFAZ, e aí diz também `sendsOut`): depois da primeira gravação ela não para mais no meio. Escreva por quê. */
  releaseAfterWrite?: string;
  /** Toda ação diz: a conta em centavos inteiros, ou 'sem_valor' escrito. `input` é a entrada inteira: `{ params, query, body }`. */
  amountCents?: ((input: unknown, before: unknown) => number) | 'sem_valor';
  /** Toda ação diz quantos registros, notas ou destinatários mexe: a conta, ou 'um' quando a entrada não aceita lista. */
  countItems?: ((input: unknown, before: unknown) => number) | 'um';
  recipients?(input: unknown, before: unknown): Recipient[];
  /**
   * Quantos itens a ação mexeu de verdade, pela resposta da rota (SEG2-5). Obrigatório quando `countItems` é uma conta. Sem ele, vale o tamanho
   * da lista de `data`, ou 1. Mais do que o previsto conta no limite; menos não devolve nada.
   */
  resultItems?(answer: unknown): number;
  /** Obrigatório quando `countItems` é uma conta. */
  maxItems?: number;
  retry: { kind: 'chave'; field: string } | { kind: 'unica' };
  /** F7-K4: campos do corpo que o servidor preenche com o registro lido agora (o `previewHash` da nota). A IA não os manda. */
  fromBefore?(input: unknown, before: unknown): Record<string, unknown>;
  /** Onde consultar quando o resultado é incerto. Recebe os `params` da ação. Sem `judge`, continua incerto até uma pessoa conferir. */
  /** `answered`: a rota respondeu bem, mas o fim depende de fora (a nota que a SEFAZ ainda não respondeu). Sem ele, 2xx é o fim. */
  /**
   * `outsideProof`: só com `sendsOut`. O que, na resposta da consulta, veio de quem está de fora e prova que ele NÃO fez ("a nota só fica rejeitada com a
   * resposta da SEFAZ"). Sem isto, `nao_aconteceu` continua incerto: o nosso registro não sabe o que o outro recebeu (F7-FIX-K4E).
   */
  outcome?: { route: string; outsideProof?: string; answered?(answer: unknown): OutcomeVerdict; judge?(answer: unknown, context: { input: unknown; operationId: string; /** O que ESTA operação gravou, pela trilha. */ touched: readonly TouchedRecord[] }): OutcomeVerdict };
  /** Chave da ficha que desfaz. */
  undo?: string;
  /** Pode aparecer na vitrine publicada (B). */
  directory: boolean;
  /** Versão do catálogo em que a função nasceu (R-F7-79). Ação mais nova que a autorização da conexão não liga sozinha. Nunca muda. */
  since: number;
  /** Exclui registro por uma rota que não é DELETE: conta no limite de exclusões. */
  deletes?: true;
  gaps?: FieldGap[];
  /** Dado do sistema anterior: fica depois do atual na busca. */
  legacy?: boolean;
}

/** Função que existe na tela e ainda não tem ficha: a busca a encontra e diz a verdade. */
export interface WaitingFunction {
  route: string;
  phase: 'F7' | 'F8' | 'F9';
  title: string;
  keywords: string[];
  group: FunctionGroup;
  area: FunctionArea;
  risk: 'medio' | 'alto' | 'tela';
  exception?: FunctionException;
}

export interface FunctionExclusion { route: string; reason: string; replacedBy?: string }

export interface CatalogLists {
  exclusions: readonly FunctionExclusion[];
  waiting: readonly WaitingFunction[];
}

export interface OpenApiSource { paths?: Record<string, unknown> }

/** O que a conexão pode usar. Quem responde é a permissão da conexão (K2), com grupo e área. */
export type FunctionVisibility = (card: Pick<FunctionCard, 'key' | 'groups' | 'area' | 'risk' | 'since'>) => boolean;

export type SearchResult =
  | {
    status: 'disponivel'; key: string; title: string; description: string; groups: FunctionGroup[]; area: FunctionArea;
    risk: FunctionRisk; sensitive: boolean; foreignText: boolean; note?: string;
  }
  | { status: 'ainda_nao'; title: string; area: FunctionArea; note: string; screen: string | null };

export interface FunctionCatalog {
  readonly cards: readonly FunctionCard[];
  readonly exclusions: readonly FunctionExclusion[];
  readonly pendingCards: readonly string[];
  readonly deferredCards: readonly { route: string; phase: 'F8' | 'F9' }[];
  readonly fieldGaps: readonly { route: string; key: string; gaps: readonly FieldGap[] }[];
  get(key: string): FunctionCard | undefined;
  search(query: string, visible: FunctionVisibility, limit?: number): SearchResult[];
}
