import { isPersonalNumber, maskPersonalData, maskSecrets } from '../../../core/sensitive-text.js';

/**
 * SEG-13: guarda de saída da Sofia. O texto do modelo sai sem imagem, sem HTML, sem endereço que não seja da
 * plataforma, da empresa ou da própria pessoa, e sem dado pessoal que não estava na conversa nem no contexto.
 *
 * É lista de permitidos: qualquer coisa com forma de endereço (com ou sem http, com qualquer final, IP) sai se
 * não for, por inteiro, um dos que a plataforma, a empresa ou a pessoa já traziam.
 */

const LINK_REMOVED = '[link removido]';
const REDACTED = '[redacted]';

const REST = String.raw`[^\s<>"'\])]`;
const LABEL = String.raw`[\p{L}\p{N}](?:[\p{L}\p{N}_-]{0,61}[\p{L}\p{N}])?`;
const TAIL = String.raw`(?::\d{1,5})?(?:[/?#]${REST}*)?`;
const ADDRESS = new RegExp([
  String.raw`(?<![\p{L}\p{N}])(?:h[tx]{2}ps?|ftp|wss?|file):/{0,3}${REST}+`,
  String.raw`(?:[a-z][a-z0-9+.-]{1,20}:)?//${REST}+`,
  String.raw`(?<![\p{L}\p{N}])(?:mailto|javascript|tel|sms|whatsapp|intent):${REST}+`,
  String.raw`(?<![\p{L}\p{N}])data:[\w.+-]+/[\w.+-]+[;,]${REST}*`,
  String.raw`\[(?=[^\]\s]{0,60}(?:::|[a-f]))(?=[^\]\s]{0,60}:[^\]\s]{0,60}:)[0-9a-f:.%]{3,60}\]${TAIL}`,
  String.raw`(?<![\d.,]|R\$\s{0,2})(?:\d{1,3}\.){3}\d{1,3}(?!\d|[.,]\d)${TAIL}`,
  String.raw`(?<![@\p{L}\p{N}_.-])(?:${LABEL}\.){1,8}(?:xn--[a-z0-9-]{2,59}|\p{L}{2,24})(?![@\p{L}\p{N}_-])${TAIL}`,
].join('|'), 'giu');

/** Finais que valem como endereço mesmo com maiúscula ("Loja.Com"); os outros só em minúscula, para não pegar "Terminou.Depois". */
const COMMON_ENDINGS = new Set(('com net org gov edu mil io app dev me co ai info biz xyz site online store shop link page live click top cloud tech vip zone club pro fun '
  + 'space website digital agency web wiki blog news today world global group team work run win bid loan icu ink lol monster rest buzz cam cc ws to tv ly gl gg sh st la fm am im is it '
  + 'ru cn tk ml ga cf gq pw su br pt us uk eu de fr es nl pl jp kr in ar cl mx uy py bo pe ca au example test').split(' '));
const FILE_ENDINGS = new Set('pdf xml xlsx xls csv ods doc docx odt txt md rtf ppt pptx png jpg jpeg gif webp svg bmp zip rar json ofx ret rem mp3 mp4 ogg opus wav avi html htm js ts css sql log p7s danfe'.split(' '));

/** Caractere sem largura no meio de um endereço, e pontos de outros alfabetos: a tela mostra o endereço inteiro. */
const HIDDEN = /(?<=[\p{L}\p{N}.:/@-])[\u00ad\u200b-\u200d\u2060\ufeff]+(?=[\p{L}\p{N}.:/@-])/gu;
const OTHER_DOTS = /[\u2024\u3002\ufe52\uff0e\uff61]|(?<=[\p{L}\p{N}])[[({](?:\.|dot|ponto)[\])}](?=[\p{L}\p{N}])/giu;
const WIDE_DIGITS = /[\uff10-\uff19]/gu;

/** O que se põe entre os algarismos de um telefone: espaço, ponto, traços e negrito. */
const GAP = String.raw`[ \t\u00a0.*_\u00b7\u2022\u2013\u2014-]{0,3}`;
const AREA_CODE = Object.entries({ 1: '1-9', 2: '12478', 3: '1-578', 4: '1-9', 5: '1345', 6: '1-9', 7: '134579', 8: '1-9', 9: '1-9' })
  .map(([first, second]) => `${first}${GAP}[${second}]`).join('|');
/** Celular: nove algarismos começando por 9, separados como for. Fixo: 4 + 4 (separados à vontade seriam uma lista de tamanhos). */
const PHONE = new RegExp([
  String.raw`(?<![\w.,-])(?:\+?5${GAP}5${GAP})?(?:0(?:${GAP}\d{2})?${GAP})?`,
  String.raw`(?:\*{1,2}(?:${AREA_CODE})\*{1,2}|\(?(?:${AREA_CODE})\)?)(?:${GAP}|\s{0,2}/\s{0,2})`,
  String.raw`(?:9(?:${GAP}\d){8}|[2-5]\d{3}${GAP}\d{4})(?![\w-]|[.,]\d)`,
].join(''), 'gu');
const CPF = /(?<![\w.,-])\d{3}[ .-]?\d{3}[ .-]?\d{3}[ .-]?\d{2}(?![\w-]|[.,]\d)/gu;
const DOCUMENT_OR_NUMBER = /[A-Z0-9]{2}\.[A-Z0-9]{3}\.[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2}|\d(?:[ -]?\d){10,18}|\d{8,}/gu;

export type SofiaOutputPolicy = {
  /** Endereços da própria plataforma (origem http/https). */
  platformUrls: readonly string[];
  /** O que a própria pessoa escreveu nesta conversa: contato e link dela podem ser repetidos. */
  ownText: string;
  /** Conteúdo da empresa que já foi liberado para esta conversa (o contexto dela), sem o que um cliente escreveu. */
  companyText?: string;
};

export function guardSofiaOutput(reply: string, policy: SofiaOutputPolicy): string {
  const platformOrigins = new Set(policy.platformUrls.flatMap((url) => originOf(url)));
  const quotable = plain(`${policy.ownText}\n${policy.companyText ?? ''}`);
  const quotableAddresses = new Set([...quotable.matchAll(ADDRESS)].map(([match]) => trimEnd(match)).filter(isAddress).map(addressKey));
  const quotableLower = quotable.toLowerCase();
  const quotableNumbers = new Set([PHONE, CPF, DOCUMENT_OR_NUMBER].flatMap((pattern) => [...quotable.matchAll(pattern)].map(([match]) => numberKey(match))));

  const withoutMarkup = plain(reply)
    // Com limite de tamanho: colchete aberto sem fim custaria o texto inteiro a cada um. O endereço que sobrar é tratado abaixo.
    .replace(/!\[[^\]]{0,500}\]\s{0,20}(?:\([^)]{0,2000}\)|\[[^\]]{0,200}\])/gu, '')
    .replace(/<\/?[a-z!][^>]*(?:>|$)/giu, '');
  const withoutLinks = withoutMarkup.replace(ADDRESS, (match) => {
    const address = trimEnd(match);
    if (!isAddress(address)) return match;
    const allowed = quotableAddresses.has(addressKey(address))
      || originOf(hasScheme(address) ? address : `https://${address}`).some((origin) => platformOrigins.has(origin));
    return allowed ? match : LINK_REMOVED + match.slice(address.length);
  });
  const known = (value: string) => quotableNumbers.has(numberKey(value));
  const withoutNumbers = maskSecrets(withoutLinks)
    .replace(PHONE, (value) => (known(value) ? value : REDACTED))
    .replace(CPF, (value) => (known(value) || !isPersonalNumber(value.replace(/\D/gu, '')) ? value : REDACTED));
  return maskPersonalData(withoutNumbers, (value) => (value.includes('@') ? quotableLower.includes(value.toLowerCase()) : known(value))).trim();
}

function plain(value: string): string {
  return value.replace(OTHER_DOTS, '.').replace(WIDE_DIGITS, (digit) => String(digit.charCodeAt(0) - 0xff10)).replace(HIDDEN, '');
}

/** Forma de endereço ou só um ponto no meio do texto (arquivo, sigla, frase sem espaço)? */
function isAddress(value: string): boolean {
  if (hasScheme(value) || value.startsWith('[')) return true;
  const host = value.split(/[/?#:]/u, 1)[0] ?? '';
  const labels = host.split('.');
  const ending = labels.at(-1) ?? '';
  if (/^\d+$/u.test(ending)) return labels.length === 4 && labels.every((label) => Number(label) <= 255);
  if (host.length < value.length || /^www\./iu.test(host) || ending.startsWith('xn--')) return true;
  const lower = ending.toLowerCase();
  const sentence = /^\p{Lu}\p{Ll}+$/u.test(ending);
  // "Certo.Me diga": palavra curta com maiúscula depois do ponto é começo de frase.
  if (COMMON_ENDINGS.has(lower)) return !(sentence && ending.length === 2);
  if (ending !== lower || FILE_ENDINGS.has(lower)) return false;
  const name = labels.at(-2) ?? '';
  return name.length > 1 && /\p{L}/u.test(name);
}

function hasScheme(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]{1,20}:(?!\d)|\/\/)/iu.test(value);
}

/** Endereço comparado por inteiro: sem http(s), nome do site em minúsculas, caminho como está. */
function addressKey(value: string): string {
  const [, host = '', path = ''] = /^([^/?#]*)(.*)$/su.exec(value.replace(/^https?:\/{0,3}|^\/\//iu, '')) ?? [];
  return host.toLowerCase() + (path === '/' ? '' : path);
}

/** Número comparado por inteiro: só letras e dígitos, telefone com ou sem 55 e o zero (com operadora) da ligação. */
function numberKey(value: string): string {
  return value.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase().replace(/^(?:55|0(?:\d{2})?)(?=[1-9]\d{9,10}$)/u, '');
}

function trimEnd(value: string): string {
  return value.replace(/[.,;:!?*_]+$/u, '');
}

function originOf(value: string): string[] {
  // Barra invertida: cada programa lê o site num lugar diferente.
  if (value.includes('\\')) return [];
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username ? [url.origin] : [];
  } catch {
    return [];
  }
}
