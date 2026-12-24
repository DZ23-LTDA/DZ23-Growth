/**
 * F7-K2 (R-F7-79): a versão do catálogo. A conexão guarda a versão que a pessoa autorizou, e cada ficha diz desde qual existe.
 *
 * Como publicar funções novas depois que o DZ23 estiver em uso:
 *   1. some 1 em `CATALOG_VERSION`;
 *   2. feche a versão anterior em `ACTIONS_BY_CLOSED_VERSION`, com as chaves de ação que ela tinha;
 *   3. dê a versão nova às fichas novas.
 * Quem esquecer o passo 3 não sobe o catálogo: a chave não está na lista fechada. Sem isso, uma ação nova marcada como antiga ligaria
 * sozinha em toda conexão. Consulta não entra na lista: ela só lê, no grupo e na área que a pessoa já ligou.
 */
import type { FunctionCard } from './types.js';

export const CATALOG_VERSION = 1;

export const ACTIONS_BY_CLOSED_VERSION: Readonly<Record<number, readonly string[]>> = {};

export function versionProblem(
  card: Pick<FunctionCard, 'key' | 'risk' | 'since'>, current: number = CATALOG_VERSION, closed: Readonly<Record<number, readonly string[]>> = ACTIONS_BY_CLOSED_VERSION,
): string | undefined {
  if (!Number.isInteger(card.since) || card.since < 1 || card.since > current) return `a versão (since) precisa ser um número inteiro de 1 a ${current}.`;
  if (card.risk === 'leitura' || card.risk === 'leitura_sensivel') return undefined;
  const published = closed[card.since];
  return published && !published.includes(card.key) ? `a versão ${card.since} já está fechada: função nova entra na versão ${current}.` : undefined;
}
