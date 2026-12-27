/*
 * Telefone escrito por gente (cadastro, contato, processo, chat) e endereço que vem do canal, numa leitura só. É a mesma regra do banco
 * (dz23_private.phone_keys, migração 20261229000640) e as duas passam pela mesma tabela de casos (backend/tests/helpers/casos-de-telefone.ts).
 *
 * Cada número vira uma chave:
 *  - completa: 55 + DDD + número, sempre com o nono dígito do celular; de outro país, só com o "+" na frente, os dígitos com o código dele;
 *  - sem DDD: só o número (8 ou 9 dígitos);
 *  - ilegível: "?" e os dígitos como estão. Quem usa tem de mostrar a dúvida, nunca ignorar.
 *
 * Sem o "+", só é completo o que é claramente daqui: DDD que existe, tamanho certo e separado como se escreve aqui. Dígito que sobra junto
 * dele, ou logo antes, pode ser o código de outro país: o trecho inteiro fica ilegível.
 */
export type PhoneMatch = 'same' | 'maybe' | 'no';

const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/gu;
const EXTENSION = /(^|[^a-z])(?:ramais|ramal|ram|rml|ext|r|x|#)[ .:]*[0-9]{1,6}(?![0-9])/gu;
const NOT_PHONE = /[^0-9 +().\u2010-\u2015\u2212-]+/gu;
const UNREADABLE = '?';
const MAX_DIGITS = 40;
/** Nenhum número tem mais dígitos do que isto, então nem mais grupos. */
const MAX_GROUPS = 15;
/** Os grupos de dígitos separados por um espaço: o país (55), o 0 com ou sem operadora, o DDD e o número. */
const BRAZILIAN = /^((?:00 ?)?55 ?)?(?:0 ?(?:[1-9][0-9] ?)?)?(1[1-9]|2[12478]|3[1-578]|4[1-9]|5[1345]|6[1-9]|7[134579]|8[1-9]|9[1-9]) ?(9 ?[0-9]{4} ?[0-9]{4}|[2-9][0-9]{3} ?[0-9]{4})$/u;
const WITHOUT_AREA_CODE = /^(?:9 ?[0-9]{4} ?[0-9]{4}|[2-9][0-9]{3} ?[0-9]{4})$/u;
/** O que pode ser o código de um país escrito antes do número, com ou sem zeros na frente. */
const COUNTRY_CODE = /^0*[1-9][0-9]{0,2}$/u;

const onlyDigits = (text: string): string => text.replaceAll(' ', '');
const withNinthDigit = (local: string): string => (/^[6-9]\d{7}$/u.test(local) ? `9${local}` : local);

function complete(groups: string, plus: boolean): string | null {
  const digits = onlyDigits(groups);
  if (plus && !digits.startsWith('55')) return /^[1-9]\d{9,14}$/u.test(digits) ? digits : null;
  const found = BRAZILIAN.exec(plus ? digits : groups);
  return found === null || (plus && found[1] === undefined) ? null : `55${found[2]}${withNinthDigit(onlyDigits(found[3]!))}`;
}

const withoutAreaCode = (groups: string, plus: boolean): string | null => (!plus && WITHOUT_AREA_CODE.test(groups) ? withNinthDigit(onlyDigits(groups)) : null);

/** Os números de um trecho, se ele for só números; senão, nulo. Do fim para o começo, para cada grupo ser conferido uma vez. */
function numbersOf(groups: readonly string[], plus: boolean): string[] | null {
  const from: Array<string[] | null> = groups.map(() => null);
  from.push([]);
  for (let start = groups.length - 1; start >= 0; start -= 1) {
    const signed = plus && start === 0;
    for (const read of [complete, withoutAreaCode]) {
      for (let end = Math.min(groups.length, start + MAX_GROUPS); from[start] === null && end > start; end -= 1) {
        const rest = from[end];
        const key = rest ? read(groups.slice(start, end).join(' '), signed) : null;
        // O de outro país não tem tamanho certo: só vale se o trecho acaba nele.
        if (key !== null && (!signed || key.startsWith('55') || end === groups.length)) from[start] = [key, ...rest!];
      }
    }
  }
  return from[0]!;
}

/** Os números de um texto. Vazio só quando ele não tem nenhum dígito. */
export function readPhones(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const text = value.normalize('NFKC').toLowerCase().replace(INVISIBLE, '').replace(/\s/gu, ' ').replace(EXTENSION, '$1;').replace(NOT_PHONE, ';').replace(/\+/gu, ';+');
  const keys: string[] = [];
  const unread: string[] = [];
  let loose = '';
  for (const part of text.split(';')) {
    const plus = part.startsWith('+');
    const groups = part.match(/\d+/gu) ?? [];
    if (groups.length === 0) continue;
    const numbers = numbersOf(groups, plus);
    if (numbers !== null && (plus || !COUNTRY_CODE.test(loose))) {
      keys.push(...numbers);
      unread.push(loose);
      loose = '';
    } else if (loose.length <= 3) loose += groups.join('');
    else {
      unread.push(loose);
      loose = groups.join('');
    }
  }
  unread.push(loose);
  // Um ou dois dígitos soltos ao lado de um número não são telefone.
  const long = unread.filter((digits) => digits.length > 2);
  const shown = keys.length + long.length > 0 ? long : [unread.join('')].filter((digits) => digits !== '');
  return [...new Set([...keys, ...shown.map((digits) => UNREADABLE + digits.slice(0, MAX_DIGITS))])].sort();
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
