/**
 * F5-D4: porta da maquininha/TEF (`CardTerminalProvider`). O DZ23 fala com QUALQUER provedor de TEF por esta porta; o
 * adaptador de cada provedor traduz o protocolo dele para estes tipos. Hoje só existe o adaptador do simulador local
 * (`tef-simulator.adapter.ts`, protocolo neutro "TEF DZ23 v1"); o provedor real é a PEND-82 (escolha da dona).
 *
 * O que o DZ23 exige de qualquer provedor (o README da F5-D4 detalha):
 *  1. `authorize` idempotente pela `idempotencyKey`: a mesma chave NUNCA cobra duas vezes; repetir devolve a mesma transação.
 *  2. `status` responde pela NOSSA chave (`idempotencyKey`), mesmo sem a referência do provedor: é o que reconcilia uma
 *     transação aprovada na maquininha quando o DZ23 caiu antes de gravar a resposta. `null` = o provedor não conhece a
 *     chave E não vai mais aprová-la (passada a janela de autorização).
 *  3. `confirm` avisa que o DZ23 registrou a venda (provedores com confirmação desfazem sozinhos o que não for confirmado;
 *     provedor sem esse passo responde o estado atual).
 *  4. `cancel` desfaz/estorna, idempotente pela chave do cancelamento (repetir não estorna duas vezes).
 *  5. Nenhum dado de cartão (número, trilha, CVV) entra ou sai: só bandeira, NSU, autorização, parcelas, valor e os 4
 *     últimos dígitos JÁ MASCARADOS. O DZ23 confere a resposta (`sanitizeAuthorization`) e descarta o que fugir do formato.
 *  6. Erro classificado (`CardTerminalError.failure`): `nao_enviado` (com certeza nada foi cobrado), `incerto` (pode ter
 *     sido cobrado: o DZ23 marca a transação como incerta e CONSULTA antes de qualquer nova tentativa) e `recusado` (o
 *     provedor recusou o pedido em si; nada foi cobrado).
 */

import { normalizeCnpj } from '../../../../shared/src/cnpj.js';

export type CardMethod = 'debito' | 'credito';
export const CARD_METHODS: readonly CardMethod[] = Object.freeze(['debito', 'credito']);
/** Teto de parcelas aceito no crédito (débito é sempre 1). */
export const CARD_MAX_INSTALLMENTS = 12;

/** Estado que o PROVEDOR devolve. `incerta` não existe aqui: é o DZ23 que conclui que não sabe. */
export type CardProviderStatus = 'aprovada' | 'negada' | 'cancelada' | 'pendente';

export interface CardAuthorizeInput {
  /** Identificação do terminal físico no provedor (hoje o código do terminal do PDV, imutável). */
  terminalRef: string;
  amountCents: number;
  method: CardMethod;
  installments: number;
  /** Chave idempotente que o PROVEDOR recebe (derivada do id da transação no DZ23; nunca a chave do cliente). */
  idempotencyKey: string;
}

export interface CardAuthorization {
  status: CardProviderStatus;
  transactionRef: string;
  amountCents: number;
  nsu: string | null;
  authorizationCode: string | null;
  /** Em maiúsculas (VISA, MASTERCARD, ELO…). */
  brand: string | null;
  /** Só os 4 últimos dígitos, já mascarados pelo provedor; qualquer outra coisa vira `null`. */
  cardLast4: string | null;
  /** CNPJ da credenciadora que autorizou (grupo YA da nota, campo CNPJ). O provedor que não informa deixa o pagamento como não integrado na nota. */
  acquirerCnpj?: string | null;
  /** Motivo da recusa em português (para a tela). */
  declineReason: string | null;
  confirmed: boolean;
}

/** O simulador nunca cobra de verdade: a nota não diz que foi integrado. */
export const TEF_SIMULATOR_ID = 'simulador';

export interface CardTerminalProvider {
  readonly id: string;
  readonly isSimulator: boolean;
  authorize(input: CardAuthorizeInput): Promise<CardAuthorization>;
  status(input: { idempotencyKey: string; transactionRef: string | null }): Promise<CardAuthorization | null>;
  confirm(input: { transactionRef: string; idempotencyKey: string }): Promise<CardAuthorization>;
  cancel(input: { transactionRef: string; amountCents: number; idempotencyKey: string }): Promise<CardAuthorization>;
  /** Saúde sem custo e sem dado de cliente (cartão de integrações). */
  healthCheck?(): Promise<{ ok: boolean; latencyMs: number }>;
}

export type CardTerminalFailure = 'nao_enviado' | 'incerto' | 'recusado';

/** Falha do provedor. A mensagem é sempre nossa, em português; nunca o corpo do provedor nem a credencial. */
export class CardTerminalError extends Error {
  constructor(readonly failure: CardTerminalFailure, readonly code: string, message: string) {
    super(message);
    this.name = 'CardTerminalError';
  }
}

export function isCardTerminalError(error: unknown): error is CardTerminalError {
  return error instanceof CardTerminalError;
}

const PROVIDER_STATUSES: readonly CardProviderStatus[] = ['aprovada', 'negada', 'cancelada', 'pendente'];
const NSU = /^[0-9A-Za-z]{1,20}$/u;
const AUTHORIZATION = /^[0-9A-Za-z]{1,12}$/u;
const TRANSACTION_REF = /^[A-Za-z0-9._:-]{1,100}$/u;
const LAST4 = /^[0-9]{4}$/u;
/** Sequência longa de dígitos (13 ou mais) parece número de cartão: nunca é gravada nem mostrada. */
export const LONG_DIGIT_RUN = /[0-9]{13,}/u;

/**
 * FIX-F5-O2 (item 4): número de cartão (PAN) — 13 a 19 dígitos, primeiro dígito de bandeira de pagamento (2 a 6: Mastercard
 * 2/5, Amex/Diners/JCB 3, Visa/Elo 4, Elo/Hipercard/Discover 6) e dígito verificador de Luhn. O id por época em
 * milissegundos (13 dígitos, começa com 1) e NSU comum não são cartão. FIX-F5-O3c (B2): começando com 2, só a faixa de
 * bandeira da série 2 (os 4 primeiros dígitos de 2221 a 2720) — um carimbo de data e hora "2026…" que passe no Luhn não é
 * cartão. A MESMA regra está no banco (`dz23_private.f5_contains_card_number`, CHECK do nsu na migração 20261213000450).
 */
export function isCardNumber(digits: string): boolean {
  if (!/^[2-6][0-9]{12,18}$/u.test(digits)) return false;
  if (digits.startsWith('2') && (digits.slice(0, 4) < '2221' || digits.slice(0, 4) > '2720')) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = digits.charCodeAt(digits.length - 1 - index) - 48;
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * FIX-F5-O3b (R3): todo espaço Unicode (tab, quebra, NBSP, espaço fino, ideográfico, de largura zero…) vira o espaço comum
 * antes de procurar o cartão. A MESMA lista está no banco (`dz23_private.f5_contains_card_number`).
 */
const SPACE_CHARACTERS = /[\t\n\v\f\r \u0085\u00a0\u1680\u180e\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff]/gu;
/**
 * Junção O4 (triagem do FIX-F5-O3c): todo hífen Unicode (hífen, hífen inseparável, traço numérico, meia-risca, travessão,
 * barra horizontal, sinal de menos e o hífen invisível U+00AD) vira o hífen comum antes de procurar o cartão; NEL (U+0085)
 * e U+180E entram na troca por espaço acima. A MESMA troca está no banco (`dz23_private.f5_contains_card_number`).
 */
const HYPHEN_CHARACTERS = /[\u00ad\u2010-\u2015\u2212]/gu;
/**
 * Junção O5 (pendência d, intermitente da D4): um UUID (hexadecimal 8-4-4-4-12, maiúsculo ou minúsculo, sem hexadecimal
 * colado antes ou depois) NUNCA é cartão — o miolo de um UUID aleatório formava, em ~0,017 % dos casos, um 4-4-4-4 com Luhn
 * válido. Depois da troca dos hífens, cada UUID vira a letra `u` (quebra a corrente de grupos). A MESMA troca está no banco
 * (`dz23_private.f5_contains_card_number`, migração 20261213000450).
 */
const UUID_SHAPE = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu;
/** FIX-F5-O3c (B1): espaços repetidos (depois da troca acima) viram um só — "4111  1111 1111 1111" tem um separador só. */
const REPEATED_SPACES = / {2,}/gu;
/** Cada grupo de dígitos com o que vem depois dele até o próximo dígito (o separador, se for um). */
const DIGIT_GROUP = /([0-9]+)([^0-9]*)/gu;
/** O que separa dois grupos de um número formatado: só espaço, ponto, dois-pontos, barra, sublinhado, vírgula e hífen. */
const SEPARATOR_RUN = /^[ .:/_,-]+$/u;

/**
 * FIX-F5-O3c (M1): as JANELAS de grupos contíguos da corrente que formam um formato de cartão (`[início, fim)`):
 *   - 4-6-5 (Amex) e 4-6-4 (Diners): o grupo de 6 já as separa de uma sequência de grupos de 4 (sem conferir vizinhos);
 *   - 4-4-4-4 e 4-4-4-1..7 (até 19 dígitos): só quando os grupos logo fora da janela (se existirem) NÃO têm 4 dígitos — a
 *     chave de NF-e em grupos de 4 e a referência "2026-0001-0002-0003-0004" continuam fora; "4111 1111 1111 1111 12/28",
 *     "150 4111 1111 1111 1111" e a data ISO antes do cartão ("2026-12-13 4111 1111 1111 1111": o último grupo da data tem
 *     2 dígitos) passam a contar. FIX-F5-O4 (M2): o grupo de 4 que é o ANO de uma data `dd[/.-]mm[/.-](19|20)aa` (dia 1–31,
 *     mês 1–12, o mesmo separador entre os três) não conta como "vizinho de 4" — "13/12/2026 4111 1111 1111 1111" (antes um
 *     limite aceito) é cartão; a chave de NF-e em grupos de 4 depois da data continua fora (o vizinho dela é outro grupo dela).
 */
function cardWindows(lengths: readonly number[], dateYear: readonly boolean[]): Array<[number, number]> {
  const windows: Array<[number, number]> = [];
  const fourDigitNeighbor = (index: number) => lengths[index] === 4 && dateYear[index] !== true;
  for (let start = 0; start < lengths.length; start += 1) {
    const [first, second, third, fourth] = [lengths[start], lengths[start + 1], lengths[start + 2], lengths[start + 3]];
    if (first === 4 && second === 6 && (third === 5 || third === 4)) windows.push([start, start + 3]);
    if (first === 4 && second === 4 && third === 4 && fourth !== undefined && fourth >= 1 && fourth <= 7
        && !fourDigitNeighbor(start - 1) && !fourDigitNeighbor(start + 4)) {
      windows.push([start, start + 4]);
    }
  }
  return windows;
}

/** FIX-F5-O4 (M2): separador de data (um caractere só, o mesmo entre dia, mês e ano). */
const DATE_SEPARATOR = /^[/.-]$/u;
const DATE_YEAR = /^(19|20)[0-9]{2}$/u;
const DAY_OR_MONTH = /^[0-9]{1,2}$/u;

/** O grupo `current` é o ano de uma data `dd[/.-]mm[/.-](19|20)aa` formada com os dois grupos antes dele? */
function isDateYear(beforePrevious: { digits: string; after: string } | null, previous: { digits: string; after: string } | null, current: string): boolean {
  if (!beforePrevious || !previous || !DATE_YEAR.test(current)) return false;
  if (!DATE_SEPARATOR.test(beforePrevious.after) || previous.after !== beforePrevious.after) return false;
  if (!DAY_OR_MONTH.test(beforePrevious.digits) || !DAY_OR_MONTH.test(previous.digits)) return false;
  const day = Number(beforePrevious.digits);
  const month = Number(previous.digits);
  return day >= 1 && day <= 31 && month >= 1 && month <= 12;
}

/**
 * Algum trecho do texto é um número de cartão (`isCardNumber`)? FIX-F5-O3b (R3) e FIX-F5-O3c, a regra que o serviço e o
 * banco seguem:
 *   - todo hífen Unicode vira o hífen comum, todo espaço Unicode (NEL e U+180E inclusive) vira o espaço comum e espaços
 *     repetidos viram um (B1; junção O4); um UUID (hexadecimal 8-4-4-4-12) vira uma letra e nunca é cartão (junção O5);
 *   - CONTÍGUO: um grupo de dígitos sem separador, de 13 a 19 dígitos, primeiro dígito 2–6 (2 só de 2221 a 2720, B2) e Luhn
 *     → cartão (uma sequência maior, como a chave de NF-e de 44 dígitos, não é);
 *   - FORMATADO: grupos com o MESMO separador entre si formam uma corrente (espaço, ponto, dois-pontos, barra, sublinhado,
 *     vírgula, hífen). A corrente é a maior sequência de grupos com o mesmo separador ("pedido:20261213:4111-1111-1111-1111"
 *     tem a corrente "4111-1111-1111-1111"). Dentro dela contam as JANELAS de grupos contíguos num formato de cartão
 *     (`cardWindows`, M1). Data ISO com hora, referência com traços, CNPJ e chave de NF-e em grupos de 4 não são cartão, e a
 *     resposta legítima do provedor não vira incerta.
 * A MESMA regra está no banco (`dz23_private.f5_contains_card_number`, migração 20261213000450), provada com UM corpus.
 */
export function containsCardNumber(text: string): boolean {
  const candidates: string[] = [];
  let chain: string[] = [];
  // FIX-F5-O4 (M2): ao lado de cada grupo da corrente, se ele é o ano de uma data dd/mm/aaaa (não conta como vizinho de 4).
  let years: boolean[] = [];
  let separator: string | null = null;
  const flush = () => {
    for (const [from, to] of cardWindows(chain.map((group) => group.length), years)) candidates.push(chain.slice(from, to).join(''));
  };
  let beforePrevious: { digits: string; after: string } | null = null;
  let previous: { digits: string; after: string } | null = null;
  let previousYear = false;
  for (const match of text.replace(HYPHEN_CHARACTERS, '-').replace(UUID_SHAPE, 'u').replace(SPACE_CHARACTERS, ' ').replace(REPEATED_SPACES, ' ').matchAll(DIGIT_GROUP)) {
    const current = { digits: match[1]!, after: match[2]! };
    const currentYear = isDateYear(beforePrevious, previous, current.digits);
    if (current.digits.length >= 13 && current.digits.length <= 19) candidates.push(current.digits);
    if (previous === null || !SEPARATOR_RUN.test(previous.after)) {
      flush();
      chain = [current.digits];
      years = [currentYear];
      separator = null;
    } else if (separator === null || previous.after === separator) {
      chain.push(current.digits);
      years.push(currentYear);
      separator = previous.after;
    } else {
      flush();
      chain = [previous.digits, current.digits];
      years = [previousYear, currentYear];
      separator = previous.after;
    }
    beforePrevious = previous;
    previous = current;
    previousYear = currentYear;
  }
  flush();
  return candidates.some(isCardNumber);
}

function optionalMatch(value: unknown, pattern: RegExp): string | null {
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

function brandOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const brand = value.trim().toUpperCase().replace(/\s+/gu, ' ');
  return /^[A-Z0-9 ]{1,30}$/u.test(brand) && !LONG_DIGIT_RUN.test(brand) && !containsCardNumber(brand) ? brand : null;
}

/** Motivo da recusa: com número de cartão (inteiro ou formatado) ou sequência longa de dígitos → nulo (vira o texto padrão). */
function declineReasonOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reason = value.trim().slice(0, 300);
  if (reason === '' || LONG_DIGIT_RUN.test(reason) || containsCardNumber(value)) return null;
  return reason;
}

const invalid = (detail: string) => new CardTerminalError('incerto', 'TEF_PROVIDER_RESPONSE_INVALID',
  `A maquininha respondeu fora do formato combinado (${detail}). A cobrança fica incerta até a consulta confirmar o resultado.`);

/**
 * Confere a resposta do provedor: só os campos conhecidos, cada um no formato; valor diferente do pedido → incerto (pode ter
 * cobrado outro valor: ninguém decide sozinho). Nada além destes campos é lido (um número de cartão no corpo não passa).
 */
export function sanitizeAuthorization(raw: unknown, expectedAmountCents: number): CardAuthorization {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('corpo vazio');
  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (typeof status !== 'string' || !PROVIDER_STATUSES.includes(status as CardProviderStatus)) throw invalid('estado desconhecido');
  const transactionRef = record.transactionRef;
  if (typeof transactionRef !== 'string' || !TRANSACTION_REF.test(transactionRef)) throw invalid('referência da transação');
  // FIX-F5-O2 (item 4): número de cartão no NSU ou na referência → a resposta inteira é descartada (incerta) e o valor
  // nunca é gravado nem vai para a mensagem.
  if (containsCardNumber(transactionRef)) throw invalid('referência da transação com número de cartão');
  if (typeof record.nsu === 'string' && containsCardNumber(record.nsu)) throw invalid('NSU com número de cartão');
  const amountCents = record.amountCents;
  if (typeof amountCents !== 'number' || !Number.isSafeInteger(amountCents)) throw invalid('valor');
  if (amountCents !== expectedAmountCents) {
    throw new CardTerminalError('incerto', 'TEF_PROVIDER_AMOUNT_MISMATCH',
      'A maquininha informou um valor diferente do pedido. A cobrança fica incerta: confira na maquininha antes de seguir.');
  }
  const nsu = optionalMatch(record.nsu, NSU);
  const authorizationCode = optionalMatch(record.authorizationCode, AUTHORIZATION);
  if (status === 'aprovada' && (nsu === null || authorizationCode === null)) throw invalid('aprovada sem NSU ou autorização');
  return {
    status: status as CardProviderStatus,
    transactionRef,
    amountCents,
    nsu,
    authorizationCode,
    brand: brandOf(record.brand),
    cardLast4: optionalMatch(record.cardLast4, LAST4),
    acquirerCnpj: typeof record.acquirerCnpj === 'string' ? normalizeCnpj(record.acquirerCnpj) : null,
    declineReason: status === 'negada' ? (declineReasonOf(record.declineReason) ?? 'Cobrança recusada pela maquininha.') : null,
    confirmed: record.confirmed === true,
  };
}
