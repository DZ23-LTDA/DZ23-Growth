/**
 * F7-FIX-K4B (N3): quando dois pedidos são o mesmo pedido.
 *
 * Uma IA que repete costuma reescrever: põe um campo que já é o padrão, um espaço, uma maiúscula. O conteúdo é comparado depois de passar pelo
 * esquema da própria rota. `igual`: a rota receberia a mesma coisa. `parecido`: nada do que os dois dizem é diferente, só um deles diz algo a mais.
 */
import { isRecord } from './json-schema.js';

import type { FunctionCard } from './types.js';

type SameCard = Pick<FunctionCard, 'input' | 'retry' | 'fields'>;
export type Likeness = 'igual' | 'parecido';

/** Ocupa, só durante a conferência, o lugar dos campos que o servidor preenche. */
const FILLER = '00000000-0000-4000-8000-000000000000';
const serverFields = (card: SameCard): string[] => [...(card.retry.kind === 'chave' ? [card.retry.field] : []), ...Object.entries(card.fields ?? {}).flatMap(([name, field]) => (field === 'servidor' ? [name] : []))];

/** A entrada como a rota a leria: com os padrões e os ajustes do esquema, sem o que é do servidor. Parte que o esquema não aceita fica como veio. */
export function normalizedInput(card: SameCard, payload: Record<string, unknown>): Record<string, unknown> {
  const server = serverFields(card);
  const parts = (['params', 'query', 'body'] as const).map((part) => {
    const value = payload[part];
    const schema = card.input[part];
    if (!schema || (value !== undefined && !isRecord(value))) return [part, value];
    const filled = part === 'body' ? { ...Object.fromEntries(server.map((name) => [name, FILLER])), ...value } : value ?? {};
    const read = [filled, value ?? {}].map((candidate) => schema.safeParse(candidate)).find((parsed) => parsed.success)?.data ?? value;
    return [part, isRecord(read) ? Object.fromEntries(Object.entries(read).filter(([name]) => part !== 'body' || !server.includes(name))) : read];
  });
  // Ida e volta pelo JSON: é assim que a rota recebe, e `undefined` não conta como diferença.
  return JSON.parse(JSON.stringify(Object.fromEntries(parts))) as Record<string, unknown>;
}

/** Cada valor pelo caminho, sem diferença de maiúscula, acento, espaço nem ordem de lista simples. */
function leavesOf(value: unknown, path = '', found = new Map<string, string>()): Map<string, string> {
  if (Array.isArray(value) && value.every((item) => typeof item !== 'object' || item === null)) found.set(path, value.map(plain).sort().join('\n'));
  else if (Array.isArray(value)) for (const [index, item] of value.entries()) leavesOf(item, `${path}[${index}]`, found);
  else if (isRecord(value)) for (const [name, item] of Object.entries(value)) leavesOf(item, `${path}.${name}`, found);
  else if (value !== undefined && value !== null && value !== '') found.set(path, plain(value));
  return found;
}
const plain = (value: unknown): string => `${typeof value}:${String(value).normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase()}`;

/** Compara um pedido novo com os guardados da mesma função. `open`: o guardado ainda não tem resultado certo. */
export function likenessTo(card: SameCard, payload: Record<string, unknown>): (stored: unknown, open: boolean) => Likeness | undefined {
  const mine = normalizedInput(card, payload);
  const [asked, record] = [leavesOf(mine), leavesOf(mine.params)];
  const same = (a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean => a.size === b.size && [...a].every(([path, value]) => b.get(path) === value);
  return (stored, open) => {
    if (!isRecord(stored)) return undefined;
    const other = normalizedInput(card, stored);
    const known = leavesOf(other);
    if (same(asked, known)) return 'igual';
    const common = [...asked.keys()].filter((path) => known.has(path));
    if (common.length > 0 && common.every((path) => asked.get(path) === known.get(path))) return 'parecido';
    // Sem saber se a primeira aconteceu, outra ação igual no MESMO registro também precisa da pessoa, mesmo com outros dados.
    return open && record.size > 0 && same(record, leavesOf(other.params)) ? 'parecido' : undefined;
  };
}
