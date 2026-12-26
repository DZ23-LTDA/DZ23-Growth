/**
 * F7-FIX-K4E: a versão de cada ficha de ação, com o conteúdo que ela tinha. Ficha desligada por ter mentido volta quando a versão muda; então a versão só
 * pode mudar por decisão de alguém, e nunca o conteúdo sem ela.
 *
 * Como mudar uma ficha: corrija, some 1 em `version` e acrescente aqui a linha que o teste mostrar. Linha publicada não se troca nem se apaga.
 *
 * O texto das funções da ficha (`records`, `amountCents`, `outcome.judge`…) só é olhado pelo teste, que roda sempre do mesmo jeito. No servidor, a marca é
 * a chave, a rota e o número: escrever o mesmo código de outra forma, ou compilar de outro jeito, não pode religar nada. Função de fora que elas chamam, e
 * regra `refine` de um esquema, não aparecem: mudou, suba a versão à mão.
 */
import { z } from 'zod';

import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { isRead } from './registry.js';

import type { ActionField, FunctionCard } from './types.js';

export type CardVersions = Readonly<Record<string, Readonly<Record<number, string>>>>;

/** Chave da ficha → versão → `cardContent`. */
export const CARD_VERSIONS: CardVersions = {};

type Read = (card: FunctionCard) => unknown;
/** O texto da função, sem espaços: o teste roda sempre do mesmo jeito. */
const code = (value: unknown): unknown => (typeof value === 'function' ? value.toString().replace(/\s+/gu, '') : value ?? null);
/** Só se o motivo foi escrito: reescrever a frase não muda o que a ação faz. */
const said = (value: string | undefined): boolean => value !== undefined;
const shape = (schema: z.ZodType | undefined): unknown => (schema === undefined ? null : z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }));

/** De cada campo mostrado à pessoa: o nome dele fica de fora, porque trocar a palavra não muda a ação. */
export const FIELD_CONTENT = {
  label: false, as: true, outsideAmount: true, lowers: true, table: true,
} as const satisfies Record<keyof ActionField, boolean>;
const fieldContent = (field: ActionField | 'servidor'): unknown => (field === 'servidor' ? field
  : Object.fromEntries((Object.keys(FIELD_CONTENT) as (keyof ActionField)[]).filter((name) => FIELD_CONTENT[name]).map((name) => [name, name === 'outsideAmount' ? said(field[name]) : field[name] ?? null])));

/** Da consulta do resultado, tudo: a rota, quem julga, e a frase que diz qual resposta prova que quem está de fora não fez. */
export const OUTCOME_CONTENT = {
  route: ({ route }) => route, outsideProof: ({ outsideProof }) => outsideProof ?? null, answered: ({ answered }) => code(answered), judge: ({ judge }) => code(judge),
} as const satisfies Record<keyof NonNullable<FunctionCard['outcome']>, (outcome: NonNullable<FunctionCard['outcome']>) => unknown>;

/**
 * F7-FIX-K4F: todo campo da ficha está aqui. Função = entra no conteúdo, e mudá-lo pede versão nova: muda o efeito, o valor, a prova, o que a pessoa confere ou
 * quem pode. Texto = fica de fora, e por quê. Campo novo na ficha não compila enquanto não estiver nesta lista, e um teste também o cobra.
 */
export const CARD_CONTENT = {
  key: 'É o nome da linha em CARD_VERSIONS.',
  version: 'É o número que se confere.',
  title: 'Nome na lista: a pessoa confirma o resumo, que é de `describe`.',
  description: 'Texto da busca.',
  keywords: 'Texto da busca.',
  directory: 'Só diz se aparece na vitrine.',
  gaps: 'Pendência do contrato; quem recusa a ficha é o catálogo.',
  legacy: 'Só a ordem na busca.',
  route: ({ route }) => route,
  groups: ({ groups }) => [...groups].sort(),
  area: ({ area }) => area,
  since: ({ since }) => since,
  risk: ({ risk }) => risk,
  exception: ({ exception }) => exception ?? null,
  input: ({ input: { params, query, body } }) => [params, query, body].map(shape),
  noBody: ({ noBody }) => noBody === true,
  foreignText: ({ foreignText }) => foreignText,
  preview: ({ preview }) => (preview === undefined || preview.kind === 'entrada' ? preview ?? null : { kind: preview.kind, route: preview.route, query: shape(preview.query), body: shape(preview.body), input: code(preview.input) }),
  describe: ({ describe }) => code(describe),
  fields: ({ fields }) => Object.fromEntries(Object.entries(fields ?? {}).map(([path, field]) => [path, fieldContent(field)])),
  records: ({ records }) => code(records),
  createsOnly: ({ createsOnly }) => said(createsOnly),
  alsoUpdates: ({ alsoUpdates }) => (alsoUpdates ?? []).map(({ why: _why, ...link }) => link),
  sendsOut: ({ sendsOut }) => said(sendsOut),
  writesOnce: ({ writesOnce }) => writesOnce === true,
  releaseAfterWrite: ({ releaseAfterWrite }) => said(releaseAfterWrite),
  amountCents: ({ amountCents }) => code(amountCents),
  countItems: ({ countItems }) => code(countItems),
  recipients: ({ recipients }) => code(recipients),
  resultItems: ({ resultItems }) => code(resultItems),
  maxItems: ({ maxItems }) => maxItems ?? null,
  retry: ({ retry }) => retry,
  fromBefore: ({ fromBefore }) => code(fromBefore),
  outcome: ({ outcome }) => (outcome === undefined ? null : Object.fromEntries(Object.entries(OUTCOME_CONTENT).map(([name, read]) => [name, read(outcome)]))),
  undo: ({ undo }) => undo ?? null,
  deletes: ({ deletes }) => deletes === true,
} as const satisfies Record<keyof FunctionCard, string | Read>;

/** O que a ficha diz da ação, em código. */
export function cardContent(card: FunctionCard): string {
  const read = Object.entries(CARD_CONTENT as Record<string, string | Read>).flatMap(([name, content]) => (typeof content === 'string' ? [] : [[name, content(card)] as const]));
  return sha256(canonicalJson(Object.fromEntries(read)));
}

/** Uma frase por ficha cujo conteúdo e versão não combinam com o que está registrado. */
export function cardVersionProblems(cards: readonly FunctionCard[], versions: CardVersions = CARD_VERSIONS): string[] {
  return cards.filter((card) => !isRead(card)).flatMap((card) => {
    const { key, version = 0 } = card;
    const known = versions[key] ?? {};
    const content = cardContent(card);
    const last = Math.max(0, ...Object.keys(known).map(Number));
    if (version < last) return [`${key}: a versão ${version} já ficou para trás; a última é a ${last}.`];
    if (known[version] === undefined) return [`${key}: registre a versão ${version} em card-versions.ts: '${content}'.`];
    return known[version] === content ? [] : [`${key}: o que a ficha diz da rota mudou, e a versão continua ${version}. Suba a versão e registre a nova.`];
  });
}
