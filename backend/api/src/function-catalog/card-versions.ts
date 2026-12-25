/**
 * F7-FIX-K4E: a versão de cada ficha de ação, com o conteúdo que ela tinha. Ficha desligada por ter mentido volta quando a versão muda; então a versão só
 * pode mudar por decisão de alguém, e nunca o conteúdo sem ela.
 *
 * Como mudar uma ficha: corrija, some 1 em `version` e acrescente aqui a linha que o teste mostrar. Linha publicada não se troca nem se apaga.
 *
 * O texto de `records` só é olhado pelo teste, que roda sempre do mesmo jeito. No servidor, a marca é a chave, a rota e o número: escrever o mesmo código de
 * outra forma, ou compilar de outro jeito, não pode religar nada. Função de fora que `records` chama não aparece no texto: mudou, suba a versão à mão.
 */
import { canonicalJson, sha256 } from '../agent-executions/action-preview.js';
import { isRead } from './registry.js';

import type { FunctionCard } from './types.js';

export type CardVersions = Readonly<Record<string, Readonly<Record<number, string>>>>;

/** Chave da ficha → versão → `cardContent`. */
export const CARD_VERSIONS: CardVersions = {};

/** O que a ficha diz da rota. Os motivos ficam de fora: reescrever uma frase não muda o que a ação faz. */
export function cardContent(card: FunctionCard): string {
  const { route, records, createsOnly, alsoUpdates, sendsOut, writesOnce, releaseAfterWrite } = card;
  const links = (alsoUpdates ?? []).map(({ why: _why, ...link }) => link);
  return sha256(canonicalJson({
    route, records: records?.toString().replace(/\s+/gu, '') ?? null, links, writesOnce: writesOnce === true,
    createsOnly: createsOnly !== undefined, sendsOut: sendsOut !== undefined, releaseAfterWrite: releaseAfterWrite !== undefined,
  }));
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
