/*
 * Telefone escrito por gente (cadastro, contato, processo, chat) e endereço que vem do canal, numa leitura só. É a mesma regra do banco
 * (dz23_private.phone_keys, migração 20261229000250) e as duas passam pela mesma tabela de casos (backend/tests/helpers/casos-de-telefone.ts).
 *
 * Cada número vira uma chave:
 *  - completa: 55 + DDD + número, sempre com o nono dígito do celular; de outro país, os dígitos com o código dele;
 *  - sem DDD: só o número (8 ou 9 dígitos);
 *  - ilegível: "?" e os dígitos como estão. Quem usa tem de mostrar a dúvida, nunca ignorar.
 */
export type PhoneMatch = 'same' | 'maybe' | 'no';

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu;
const EXTENSION = /(^|[^a-z])(?:ramais|ramal|ram|rml|ext|r|x|#)[ .:]*[0-9]{1,6}(?![0-9])/gu;
const NOT_PHONE = /[^0-9 +().\u2010-\u2015\u2212-]+/gu;
const UNREADABLE = '?';
const MAX_DIGITS = 40;

/** Número brasileiro sem o país: DDD e número. */
function brazilian(digits: string): string | null {
  const found = /^([1-9][1-9])(9\d{8}|[2-9]\d{7})$/u.exec(digits);
  return found ? `55${found[1]}${withNinthDigit(found[2]!)}` : null;
}

const withNinthDigit = (local: string): string => (/^[6-9]\d{7}$/u.test(local) ? `9${local}` : local);

function complete(digits: string, plus: boolean): string | null {
  if (plus || digits.startsWith('00')) {
    const number = digits.replace(/^00/u, '');
    if (number.startsWith('55')) return brazilian(number.slice(2).replace(/^0/u, ''));
    return /^[1-9]\d{9,14}$/u.test(number) ? number : null;
  }
  if (digits.startsWith('0')) {
    const number = digits.slice(1);
    // 0 + DDD ou 0 + operadora (dois dígitos) + DDD.
    return brazilian(number.length > 11 ? number.slice(2) : number);
  }
  if (digits.length <= 11) return brazilian(digits);
  return digits.startsWith('55') ? brazilian(digits.slice(2).replace(/^0/u, '')) : null;
}

const withoutAreaCode = (digits: string, plus: boolean): string | null => (!plus && /^(?:9\d{8}|[2-9]\d{7})$/u.test(digits) ? withNinthDigit(digits) : null);

/** Os números de um texto. Vazio só quando ele não tem nenhum dígito. */
export function readPhones(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const text = value.normalize('NFKC').toLowerCase().replace(INVISIBLE, '').replace(/\s/gu, ' ').replace(EXTENSION, '$1;').replace(NOT_PHONE, ';').replace(/\+/gu, ';+');
  const keys: string[] = [];
  let left = '';
  for (const part of text.split(';')) {
    const plus = part.startsWith('+');
    const groups = part.match(/\d+/gu) ?? [];
    for (let start = 0; start < groups.length;) {
      let key: string | null = null;
      let end = start;
      for (const read of [complete, withoutAreaCode]) {
        for (end = groups.length; key === null && end > start; end -= 1) key = read(groups.slice(start, end).join(''), plus && start === 0);
        if (key !== null) break;
      }
      if (key === null) { left += groups[start]!; start += 1; continue; }
      keys.push(key);
      start = end + 1;
    }
  }
  if (left.length > 2 || (keys.length === 0 && left !== '')) keys.push(UNREADABLE + left.slice(0, MAX_DIGITS));
  return [...new Set(keys)].sort();
}

/** O número de quem escreveu, pelo endereço do canal: o país vem sempre junto. Endereço que não é número (grupo, visitante) não tem chave. */
export function channelPhones(value: unknown): string[] {
  const found = typeof value === 'string' ? /^(\+?)([\d\s().-]+)(?::\d+)?(?:@(?:s\.whatsapp\.net|c\.us))?$/u.exec(value.trim()) : null;
  const digits = found?.[2]!.replace(/\D/gu, '') ?? '';
  if (digits.length < 8) return [];
  const key = complete(digits, true);
  // Sem o "+", dez ou onze dígitos também podem ser um número daqui gravado sem o país: serve de dúvida, não de prova.
  if (key === null || (found![1] === '' && digits.length <= 11)) return [...(key === null ? [] : [key]), UNREADABLE + digits.slice(0, MAX_DIGITS)];
  return [key];
}

export const isUnreadablePhone = (key: string): boolean => key.startsWith(UNREADABLE);
const isComplete = (key: string): boolean => !isUnreadablePhone(key) && key.length > 9;
/** Os oito finais, iguais com ou sem país, DDD e nono dígito. */
export const phoneTail = (key: string): string | null => { const digits = key.replace(UNREADABLE, ''); return digits.length >= 8 ? digits.slice(-8) : null; };

function comparePair(a: string, b: string): PhoneMatch {
  if (isComplete(a) && isComplete(b)) return a === b ? 'same' : 'no';
  const [tailA, tailB] = [phoneTail(a), phoneTail(b)];
  if (tailA === null || tailB === null) return 'no';
  return (isUnreadablePhone(a) && a.includes(tailB)) || (isUnreadablePhone(b) && b.includes(tailA)) || tailA === tailB ? 'maybe' : 'no';
}

/** O mesmo número, talvez (falta o DDD ou não dá para ler) ou outro. */
export function comparePhones(a: Iterable<string>, b: Iterable<string>): PhoneMatch {
  const others = [...b];
  let match: PhoneMatch = 'no';
  for (const key of a) {
    for (const other of others) {
      const pair = comparePair(key, other);
      if (pair === 'same') return 'same';
      if (pair === 'maybe') match = 'maybe';
    }
  }
  return match;
}
