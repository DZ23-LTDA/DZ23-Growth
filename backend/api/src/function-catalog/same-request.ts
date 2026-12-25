/**
 * F7-FIX-K4B (N3) e F7-FIX-K4C (A5): quando dois pedidos são o mesmo pedido.
 *
 * Uma IA que repete costuma reescrever: põe um campo que já é o padrão, a máscara do telefone, `1.0` no lugar de `1`. O conteúdo é comparado depois de
 * passar pelo esquema da própria rota. `igual`: a rota receberia a mesma coisa. `parecido`: escrito de outro jeito, ou um deles diz algo a mais, e
 * nada do que os dois dizem é diferente. Homônimo com outro CPF diz algo diferente: não é o mesmo pedido.
 *
 * Enquanto não se sabe se o primeiro aconteceu, outra ação igual no mesmo REGISTRO também é parecida, venha ele no endereço ou no corpo (`records`).
 */
import { isRecord } from './json-schema.js';
import { wordsOf } from './preview-text.js';

import type { FunctionCard } from './types.js';

type SameCard = Pick<FunctionCard, 'input' | 'retry' | 'fields'> & Partial<Pick<FunctionCard, 'records'>>;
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

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
const isPlain = (value: unknown): boolean => typeof value !== 'object' || value === null;
const letters = (value: unknown): string => String(value).normalize('NFKD').replace(/\p{M}/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();

/** O mesmo conteúdo, sem diferença de maiúscula, acento, espaço nem ordem de lista simples. */
function exact(value: unknown): string {
  if (Array.isArray(value)) { const items = value.map(exact); return `[${(value.every(isPlain) ? items.sort() : items).join(',')}]`; }
  if (isRecord(value)) return `{${Object.entries(value).filter(([, item]) => !isEmpty(item)).map(([name, item]) => `${JSON.stringify(name)}:${exact(item)}`).sort().join(',')}}`;
  return JSON.stringify([typeof value, letters(value)]);
}

const PHONE: ReadonlySet<string> = new Set(['phone', 'mobile', 'cell', 'cellphone', 'whatsapp', 'whats', 'telefone', 'celular', 'fone']);
const NUMBERS: ReadonlySet<string> = new Set(['centavos', 'percentual', 'quantidade']);

/** `1`, `1.0`, `1,00` e `01` são o mesmo número. */
function numberOf(value: unknown): string | undefined {
  const found = /^([+-]?)0*(\d+)(?:[.,](\d+))?$/u.exec(String(value).trim());
  if (!found) return undefined;
  const [, sign, whole, fraction = ''] = found;
  const rest = fraction.replace(/0+$/u, '');
  const number = `${whole!.replace(/^0+(?=\d)/u, '')}${rest === '' ? '' : `.${rest}`}`;
  return `${sign === '-' && number !== '0' ? '-' : ''}${number}`;
}

/** O valor sem o jeito de escrever: número é número, e telefone, documento e CEP são só os dígitos. */
function loose(card: SameCard, path: string, value: unknown): string {
  const field = card.fields?.[path];
  const as = field === undefined || field === 'servidor' ? undefined : field.as;
  if (typeof value === 'number' || (as !== undefined && NUMBERS.has(as))) { const number = numberOf(value); if (number !== undefined) return number; }
  const text = letters(value);
  if (as === 'data' || typeof value !== 'string') return text;
  const digits = /\d/u.test(text) && !/\p{L}/u.test(text) ? text.replace(/\D/gu, '') : undefined;
  if (digits === undefined) return text.replace(/[.'’´`"]/gu, '').replace(/[^\p{L}\p{N}@]+/gu, ' ').trim() || text;
  if (!wordsOf(path.split('.').pop()!).some((word) => PHONE.has(word))) return digits;
  const national = digits.replace(/^0+/u, '');
  return national.length > 11 && national.startsWith('55') ? national.slice(2) : national;
}

/** Quantas coisas os dois dizem iguais. `null` = dizem algo diferente. O que só um diz não conta contra. */
function agreement(card: SameCard, path: string, a: unknown, b: unknown): number | null {
  if (isEmpty(a) || isEmpty(b)) return 0;
  if (Array.isArray(a) && Array.isArray(b)) {
    const [fewer, more] = a.length <= b.length ? [a, [...b]] : [b, [...a]];
    let sum = 0;
    // A ordem não importa. Cada item da lista menor precisa de um par só dele na maior.
    for (const item of fewer) {
      let best: { at: number; count: number } | undefined;
      for (const [at, other] of more.entries()) { const count = agreement(card, `${path}[]`, item, other); if (count !== null && count > (best?.count ?? 0)) best = { at, count }; }
      if (!best) return null;
      more.splice(best.at, 1);
      sum += best.count;
    }
    return sum;
  }
  if (isRecord(a) && isRecord(b)) {
    let sum = 0;
    for (const name of Object.keys(a)) {
      const count = agreement(card, path === '' ? name : `${path}.${name}`, a[name], b[name]);
      if (count === null) return null;
      sum += count;
    }
    return sum;
  }
  if (!isPlain(a) || !isPlain(b)) return null;
  return loose(card, path, a) === loose(card, path, b) ? 1 : null;
}

/** Os registros de que o pedido fala. Com código no endereço, é ele: os outros (a conta do banco) são de muitos pedidos. */
function recordsOf(card: SameCard, payload: Record<string, unknown>): Set<string> {
  let refs: { table: string; id: string }[] = [];
  try { refs = card.records?.(payload) ?? []; } catch { /* pedido antigo, de antes de a ficha mudar */ }
  const address = isRecord(payload.params) ? Object.values(payload.params).map((value) => letters(value)) : [];
  const named = refs.filter(({ id }) => address.includes(letters(id)));
  const own = (named.length > 0 ? named : refs).map(({ table, id }) => `${table}:${letters(id)}`);
  return new Set(own.length > 0 ? own : address.length > 0 ? [`endereco:${address.join(':')}`] : []);
}

/** Compara um pedido novo com os guardados da mesma função. `open`: o guardado ainda não tem resultado certo. */
export function likenessTo(card: SameCard, payload: Record<string, unknown>): (stored: unknown, open: boolean) => Likeness | undefined {
  const mine = normalizedInput(card, payload);
  const [asked, records] = [exact(mine), recordsOf(card, mine)];
  return (stored, open) => {
    if (!isRecord(stored)) return undefined;
    const other = normalizedInput(card, stored);
    if (asked === exact(other)) return 'igual';
    const parts = (['params', 'query', 'body'] as const).map((part) => agreement(card, part === 'body' ? '' : part, mine[part], other[part]));
    if (parts.every((count) => count !== null) && parts.some((count) => count > 0)) return 'parecido';
    if (!open) return undefined;
    // Sem saber se a primeira aconteceu, outra ação igual no MESMO registro também precisa da pessoa, mesmo com outros dados.
    const theirs = recordsOf(card, other);
    return [...records].some((record) => theirs.has(record)) ? 'parecido' : undefined;
  };
}
