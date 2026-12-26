/**
 * F7-K1: monta o catálogo e confere a cobertura. Catálogo com qualquer problema não sobe (falha fechada).
 */
import { fieldProblems } from './action-fields.js';
import { CATALOG_LISTS, deferredCardsOf, pendingCardsOf } from './exclusions.js';
import { outsideProblem } from './external-effects.js';
import { acceptsList, canonicalJson, fieldNamesOf, operationOf, requestBodySchema, toContractSchema } from './json-schema.js';
import { createSearch } from './search.js';
import { versionProblem } from './versions.js';

import type { CatalogLists, FunctionCard, FunctionCatalog, OpenApiSource } from './types.js';

const MAX_DESCRIPTION = 300;
const KEY = /^[a-z][a-z_]*\.[a-z][a-z0-9_]*$/u;

/** Dinheiro para fora, acesso e pedido de outra pessoa só terminam com a pessoa na tela. */
export function canConfirmOutsideSession(card: Pick<FunctionCard, 'risk'>): boolean {
  return card.risk !== 'tela';
}

export function isRead(card: Pick<FunctionCard, 'risk'>): boolean {
  return card.risk === 'leitura' || card.risk === 'leitura_sensivel';
}

/** Tudo o que está errado, uma frase por problema, com a rota ou a chave. Lista vazia = catálogo certo. */
export function coverageProblems(
  inventory: Readonly<Record<string, unknown>>, openapi: OpenApiSource, cards: readonly FunctionCard[], lists: CatalogLists = CATALOG_LISTS,
): string[] {
  const problems: string[] = [];
  const known = new Set(Object.keys(inventory));
  const places = new Map<string, number>();
  const place = (route: string, where: string) => {
    if (!known.has(route)) problems.push(`${route}: ${where} aponta uma rota que não existe no inventário.`);
    places.set(route, (places.get(route) ?? 0) + 1);
  };

  const keys = new Set<string>();
  for (const card of cards) {
    if (keys.has(card.key)) problems.push(`${card.key}: chave repetida.`);
    keys.add(card.key);
    place(card.route, `a ficha ${card.key}`);
  }
  for (const item of lists.exclusions) {
    place(item.route, 'a lista de motivos');
    if (item.reason.trim() === '') problems.push(`${item.route}: está fora do catálogo sem motivo escrito.`);
    if (item.replacedBy !== undefined && !known.has(item.replacedBy)) problems.push(`${item.route}: substituída por ${item.replacedBy}, que não existe.`);
  }
  for (const item of lists.waiting) place(item.route, 'a lista de espera');

  for (const [route, count] of places) {
    if (count > 1) problems.push(`${route}: está em mais de um lugar (ficha, motivo ou espera). Fique com um só.`);
  }
  for (const route of known) {
    if (!places.has(route)) problems.push(`${route}: rota sem ficha, sem motivo e sem fase. Decida antes de entregar.`);
  }
  for (const card of cards) problems.push(...cardProblems(card, known, keys, openapi).map((problem) => `${card.key}: ${problem}`));
  return problems;
}

function cardProblems(card: FunctionCard, known: ReadonlySet<string>, keys: ReadonlySet<string>, openapi: OpenApiSource): string[] {
  const problems: string[] = [];
  if (!KEY.test(card.key)) problems.push('chave fora do padrão area.nome.');
  if (card.title.trim() === '') problems.push('sem título.');
  if (card.description.trim() === '' || card.description.length > MAX_DESCRIPTION) problems.push(`a descrição precisa ter de 1 a ${MAX_DESCRIPTION} caracteres.`);

  if (isRead(card)) {
    if (card.groups.length !== 1 || card.groups[0] !== 'consultar') problems.push('consulta fica só no grupo consultar.');
    if (!/^(?:GET|POST) /u.test(card.route)) problems.push('consulta não usa rota que altera ou exclui.');
  } else {
    if (card.groups.length === 0 || card.groups.includes('consultar')) problems.push('ação precisa de um grupo próprio, que não seja consultar.');
    if (!card.preview) problems.push('ação sem prévia.');
    if (!card.describe) problems.push('ação sem o resumo que a pessoa confirma.');
    problems.push(...measureProblems(card), ...fieldProblems(card));
    const outside = outsideProblem(card);
    if (outside) problems.push(outside);
  }
  if ((card.risk === 'tela') !== (card.exception !== undefined)) problems.push('risco tela e exceção andam juntos: ou os dois, ou nenhum.');
  if (card.exception !== undefined && card.directory) problems.push('exceção não pode aparecer na vitrine publicada.');

  if (card.preview && card.preview.kind !== 'entrada' && !known.has(card.preview.route)) problems.push(`a prévia usa ${card.preview.route}, que não existe.`);
  if (card.outcome && !known.has(card.outcome.route)) problems.push(`o resultado usa ${card.outcome.route}, que não existe.`);
  if (card.undo !== undefined && !keys.has(card.undo)) problems.push(`desfaz por ${card.undo}, que não tem ficha.`);
  const version = versionProblem(card);
  if (version) problems.push(version);
  const body = bodyProblem(card, openapi);
  if (body) problems.push(body);
  return problems;
}

/** SEG-K3-2, 3 e 10: o limite do dia só vale se a ficha disser como se mede, e a repetição só é segura se a chave tiver lugar no pedido. */
function measureProblems({ amountCents, countItems, resultItems, maxItems, input, retry }: FunctionCard): string[] {
  const problems: string[] = [];
  if (amountCents === undefined) problems.push("ação não diz o valor em centavos (ou 'sem_valor').");
  if (countItems === undefined) problems.push("ação não diz como se contam os itens (a conta, ou 'um').");
  else if (countItems === 'um') {
    if (Object.values(input).some((schema) => schema !== undefined && acceptsList(toContractSchema(schema)))) problems.push("diz 'um' item, mas a entrada aceita lista ou campo aberto: declare a conta e maxItems.");
  } else {
    if (!Number.isSafeInteger(maxItems) || maxItems! < 1) problems.push('conta os itens, mas não diz o máximo (maxItems).');
    if (resultItems === undefined) problems.push('conta os itens, mas não diz como conferir a conta na resposta (resultItems).');
  }
  const names = input.body ? fieldNamesOf(toContractSchema(input.body)) : [];
  if (input.body && names.length === 0) problems.push('o corpo não descreve os campos pelo nome.');
  if (retry.kind === 'chave' && !/^idempotency-key$/iu.test(retry.field) && !names.includes(retry.field)) problems.push(`a chave de repetição ${retry.field} não é campo do corpo.`);
  return problems;
}

/**
 * O corpo da ficha é o que a rota confere? A prova é o contrato: a rota publica o próprio schema (`documentBody`), e a ficha
 * convertida do mesmo jeito tem de dar o mesmo texto. Corpo escrito à mão no contrato não serve de prova.
 */
function bodyProblem(card: FunctionCard, openapi: OpenApiSource): string | undefined {
  // A consulta nasce do próprio contrato; o que falta nele já está em `gaps`.
  if (isRead(card)) return undefined;
  const contract = requestBodySchema(operationOf(openapi, card.route));
  const { body } = card.input;
  if (card.noBody && (contract ?? body)) return 'noBody diz que a rota não recebe corpo, mas há um corpo descrito.';
  if (!contract && !body) {
    return card.noBody || /^(?:GET|DELETE) /u.test(card.route) ? undefined : 'nem a ficha nem o contrato dizem o corpo: publique o schema da rota com documentBody, ou confira a rota e marque noBody.';
  }
  if (!contract) return 'o corpo não está no contrato da rota: publique o schema dela com documentBody.';
  if (!body) return 'a rota recebe um corpo que a ficha não declara.';
  return canonicalJson(toContractSchema(body)) === canonicalJson(contract) ? undefined : 'o corpo não é o mesmo que a rota da tela confere.';
}

export class FunctionCatalogError extends Error {
  readonly code = 'FUNCTION_CATALOG_INVALID';

  constructor(readonly problems: readonly string[]) {
    super(`Catálogo de funções com ${problems.length} problema(s):\n${problems.join('\n')}`);
    this.name = 'FunctionCatalogError';
  }
}

/** `cards`: as consultas (`buildReadCards(openapi)`) e as ações (`ACTION_CARDS`). */
export function buildCatalog(
  inventory: Readonly<Record<string, unknown>>, openapi: OpenApiSource, cards: readonly FunctionCard[], lists: CatalogLists = CATALOG_LISTS,
): FunctionCatalog {
  const problems = coverageProblems(inventory, openapi, cards, lists);
  if (problems.length > 0) throw new FunctionCatalogError(problems);

  const byKey = new Map(cards.map((card) => [card.key, card]));
  return {
    cards: [...cards],
    exclusions: lists.exclusions,
    pendingCards: pendingCardsOf(lists),
    deferredCards: deferredCardsOf(lists),
    fieldGaps: cards.flatMap(({ route, key, gaps }) => (gaps && gaps.length > 0 ? [{ route, key, gaps }] : [])),
    get: (key) => byKey.get(key),
    search: createSearch(cards, lists.waiting),
  };
}
