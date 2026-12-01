/**
 * F1-D1: máscara da trilha de auditoria. Nada que identifique credencial chega ao banco:
 * qualquer chave cujo nome contenha um dos fragmentos abaixo tem o VALOR INTEIRO trocado por
 * "[oculto]" (mesmo que seja objeto ou lista), em qualquer profundidade.
 *
 * A comparação ignora caixa e separadores (`accessToken`, `access_token`, `ACCESS-TOKEN`).
 * Mascarar demais é aceitável (falha segura); deixar passar segredo não é.
 */
export const AUDIT_REDACTED = '[oculto]';

/** Lista de campos mascarados (fragmento do nome da chave). Contrato da F1-D1 + reforços. */
export const AUDIT_MASKED_KEY_FRAGMENTS = [
  // Contrato do plano (F1-D1).
  'password',
  'senha',
  'token',
  'secret',
  'certificate',
  'pfx',
  'cvv',
  'card',
  // Reforços: mesmos dados com outros nomes comuns no código e nas integrações.
  'segredo',
  'certificado',
  'apikey',
  'privatekey',
  'credential',
  'cartao',
  // F1-FIX1: cabeçalhos HTTP com credencial (cobre também proxy-authorization e set-cookie).
  'authorization',
  'cookie',
  // F1-FIX5: PIN do operador do PDV (o hash também é credencial).
  'pinhash',
] as const;

/** F1-FIX1: chaves mascaradas só quando o nome é EXATAMENTE este (ex.: `key` de integração). */
export const AUDIT_MASKED_EXACT_KEYS = ['key', 'pin'] as const;

/**
 * F1-FIX5: dado pessoal. A trilha registra QUE o campo mudou e QUEM mudou, nunca o valor: o campo
 * aparece em `changes` como `["[dado pessoal]","[dado pessoal]"]`. Valores de negócio (valor,
 * situação, vencimento, responsável, título e nome do registro) seguem legíveis.
 */
export const AUDIT_PERSONAL_DATA = '[dado pessoal]';

/** Fragmentos longos e específicos: casam em qualquer posição do nome (`customerEmail`, `billing_address`). */
export const AUDIT_PERSONAL_DATA_KEY_FRAGMENTS = [
  'email',
  'telefone',
  'phone',
  'celular',
  'whatsapp',
  // Número do WhatsApp do contato (`contactWaId`, `waId`).
  'waid',
  // F1-FIX6 item 7: nome do contato da conversa (`contactName`).
  'contactname',
  // F1-FIX7 item 1: qualquer chave de contato (`contact`, `contactId`, `contacts`, `contato`,
  // `contatoPrincipal`) leva nome ou número da pessoa; o valor inteiro vira "[dado pessoal]".
  'contact',
  'contato',
  // F1-FIX9 item 4: nome de pessoa em registro financeiro (cliente, pagador, favorecido), igual a
  // `contactName`. O `name`/`title` do próprio registro e o responsável (`ownerName`) seguem legíveis.
  'customername',
  'clientname',
  'clientename',
  'nomecliente',
  'payername',
  'payeename',
  // F1-FIX12 item 3: outras grafias do nome do cliente e o fornecedor (texto livre que pode ser
  // pessoa física).
  'clientenome',
  'nomedocliente',
  'suppliername',
  'nomefornecedor',
  'fornecedornome',
  'pagador',
  'favorecido',
  'sacado',
  'cpf',
  'cnpj',
  'endereco',
  'address',
  'logradouro',
  'complemento',
  'bairro',
  'neighborhood',
  'zipcode',
  'postalcode',
  'nascimento',
  'birth',
  'observac',
  'observation',
  'notes',
] as const;

/**
 * Nomes curtos ou ambíguos: só quando a chave é EXATAMENTE um destes (`rg` não pode casar com
 * `charge`, `cep` com `acceptedAt`, `numero` com `numeroNota`, `document` com `documentType`).
 */
export const AUDIT_PERSONAL_DATA_EXACT_KEYS = [
  'rg',
  'documento',
  'document',
  'doc',
  'cep',
  'zip',
  'street',
  'rua',
  'numero',
  'number',
  'city',
  'cidade',
  'state',
  'uf',
  'mobile',
  'fone',
  'tel',
  'obs',
  'note',
  'birthday',
  'aniversario',
  // F1-FIX6 item 7: cliente da conversa do WhatsApp (nome ou, sem nome, o número).
  'customer',
  // F1-FIX12 item 3: a parte do registro (cliente, pagador, favorecido, fornecedor) em texto ou em
  // objeto aninhado (`{payer:{name}}`, `{cliente:{nome}}`): o valor inteiro vira "[dado pessoal]".
  'cliente',
  'client',
  'payer',
  'payee',
  'supplier',
  'fornecedor',
  'beneficiario',
  'recipient',
  'destinatario',
  'tomador',
] as const;

/**
 * F1-FIX12 item 2: campos de identificador e de número de nota/pedido. Documento de pessoa (CPF,
 * `document`, `documento`) NÃO entra aqui; chaves de dado pessoal e de credencial continuam vencendo.
 *
 * F1-FIX15 item 2: o valor de identificador NÃO escapa da máscara de telefone (no omnichannel
 * `providerConversationId`, `chatId` e `recipientId` costumam ser o próprio número). Nele só não
 * vale a máscara "pelo tamanho" do texto livre: mascara o que for telefone plausível (ver
 * `isPlausibleBrazilianPhone`) ou CPF válido; número de nota, pedido, UUID e hash ficam legíveis.
 */
const identifierKeySuffix = /(?:^ids?|Ids?|_ids?|-ids?)$/u;
export const AUDIT_IDENTIFIER_EXACT_KEYS = [
  'uuid',
  'hash',
  'sha',
  'sha1',
  'sha256',
  'checksum',
  'nf',
  'nfe',
  'sku',
  'ean',
  'gtin',
  'pedido',
  'protocolo',
  'protocol',
  'ref',
] as const;
export const AUDIT_IDENTIFIER_KEY_FRAGMENTS = [
  'ordernumber',
  'invoicenumber',
  'numeronota',
  'numeronf',
  'numeropedido',
  'nfnumber',
  'notanumber',
  'externalref',
  'externalid',
  'reference',
  'referencia',
  'idempotency',
] as const;

const normalizedFragments = AUDIT_MASKED_KEY_FRAGMENTS.map(normalizeKey);
const normalizedPersonalFragments = AUDIT_PERSONAL_DATA_KEY_FRAGMENTS.map(normalizeKey);
const normalizedPersonalExactKeys: readonly string[] = AUDIT_PERSONAL_DATA_EXACT_KEYS.map(normalizeKey);
const normalizedExactKeys: readonly string[] = AUDIT_MASKED_EXACT_KEYS.map(normalizeKey);
const normalizedIdentifierExactKeys: readonly string[] = AUDIT_IDENTIFIER_EXACT_KEYS.map(normalizeKey);
const normalizedIdentifierFragments = AUDIT_IDENTIFIER_KEY_FRAGMENTS.map(normalizeKey);

/** Até onde a máscara desce; abaixo disso o valor inteiro vira "[oculto]" (falha segura). */
const maxDepth = 20;

export function isMaskedAuditKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return normalizedExactKeys.includes(normalized) || normalizedFragments.some((fragment) => normalized.includes(fragment));
}

/** F1-FIX5: a chave é de dado pessoal (e-mail, telefone, documento, endereço, nascimento, observações). */
export function isPersonalDataAuditKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return normalizedPersonalExactKeys.includes(normalized) || normalizedPersonalFragments.some((fragment) => normalized.includes(fragment));
}

/**
 * Cópia profunda do valor com as chaves sensíveis mascaradas (credencial → "[oculto]", dado
 * pessoal → "[dado pessoal]"; credencial vence). Não altera a entrada.
 */
export function redactAuditValue(value: unknown, depth = 0, parentKey?: string): unknown {
  if (typeof value === 'string') return maskPersonalValueText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= maxDepth) return AUDIT_REDACTED;
  if (value instanceof Date) return value.toISOString();
  // F1-FIX19 A: a chave-pai atravessa a lista (`participants: [{ id }]`).
  if (Array.isArray(value)) return value.map((item) => redactAuditValue(item, depth + 1, parentKey));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [
    key,
    redactAuditFieldValue(key, item, depth + 1, parentKey),
  ]));
}

/** F1-FIX12 item 2: a chave é de identificador ou de número de nota/pedido (`id`, `orderId`, `hash`...). */
export function isIdentifierAuditKey(key: string): boolean {
  if (identifierKeySuffix.test(key)) return true;
  const normalized = normalizeKey(key);
  return normalizedIdentifierExactKeys.includes(normalized) || normalizedIdentifierFragments.some((fragment) => normalized.includes(fragment));
}

/**
 * F1-FIX12: valor de um campo pela chave — credencial, dado pessoal, lista de mensagens,
 * identificador (só telefone plausível mascarado, F1-FIX15) ou valor comum. Usado no objeto e em `changes`.
 */
export function redactAuditFieldValue(key: string, value: unknown, depth = 0, parentKey?: string): unknown {
  if (isMaskedAuditKey(key)) return AUDIT_REDACTED;
  if (isPersonalDataAuditKey(key)) return AUDIT_PERSONAL_DATA;
  if (isMessageListAuditKey(key) && Array.isArray(value)) return messageCountLabel(value);
  if (isIdentifierAuditKey(key)) return redactIdentifierValue(key, value, depth, parentKey);
  // F1-FIX19 A: esta chave é a chave-pai dos campos de dentro (`sender: { id }`).
  return redactAuditValue(value, depth, key);
}

/** F1-FIX15: chaves de hash; nelas um valor inteiramente hexadecimal é o próprio hash e fica legível. */
const HASH_KEYS: readonly string[] = ['hash', 'sha', 'sha1', 'sha256', 'sha512', 'md5', 'checksum'];
const hexOnly = /^[0-9a-f]+$/iu;

/**
 * Valor de campo de identificador (F1-FIX15): etiqueta `wa:` e telefone PLAUSÍVEL mascarados (não
 * a regra "pelo tamanho" do texto livre, que mascararia número de nota e de pedido). Valor
 * hexadecimal em campo de hash fica como está.
 */
function redactIdentifierValue(key: string, value: unknown, depth: number, parentKey?: string): unknown {
  if (typeof value === 'string') {
    if (HASH_KEYS.includes(normalizeKey(key)) && hexOnly.test(value)) return value;
    // F1-FIX17 item 5 + F1-FIX18 item 3: só o id de contato/conversa (`chatId`, `recipientId`...)
    // esconde também o telefone estrangeiro sem `+`; os demais ids (`orderId`, `paymentId`...)
    // seguem a regra brasileira e o E.164 com `+`.
    return maskPhoneNumbers(maskWhatsAppTag(value), identifierMaskMode(key, parentKey));
  }
  // F1-FIX18 (DeepSeek B): id NUMÉRICO (`chatId: 351912345678`) passa pela mesma regra; se nada
  // for mascarado, segue número.
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    const text = String(value);
    const masked = redactIdentifierValue(key, text, depth, parentKey);
    return masked === text ? value : masked;
  }
  if (Array.isArray(value) && depth < maxDepth) return value.map((item) => redactIdentifierValue(key, item, depth + 1, parentKey));
  return redactAuditValue(value, depth, key);
}

/**
 * F1-FIX18 item 3: bases de id de contato/conversa (a chave sem o sufixo `Id`/`Ids`/`_id`,
 * normalizada). Nelas o telefone estrangeiro plausível SEM `+` também é dado pessoal. As de duas
 * letras ou ambíguas (`wa`, `from`, `to`, `jid`...) só valem inteiras; as demais valem como
 * trecho (`providerConversationId`). `external` e `customer` entram por precaução: no omnichannel
 * o id externo do canal e o do cliente costumam ser o próprio número.
 */
const CONTACT_ID_EXACT_BASES: readonly string[] = ['wa', 'from', 'to', 'jid', 'remotejid', 'msisdn', 'lid'];
const CONTACT_ID_BASE_FRAGMENTS: readonly string[] = [
  'chat', 'recipient', 'contact', 'contato', 'sender', 'remetente', 'destinat', 'destination', 'phone', 'telefone',
  'celular', 'whatsapp', 'conversation', 'conversa', 'participant', 'external', 'customer', 'cliente', 'lead',
  // F1-FIX19 A: autor da mensagem (chave-pai `author: { id }`).
  'author', 'autor',
];

function identifierBase(key: string): string {
  return normalizeKey(identifierKeySuffix.test(key) ? key.replace(identifierKeySuffix, '') : key);
}

function isContactBase(base: string): boolean {
  return CONTACT_ID_EXACT_BASES.includes(base) || CONTACT_ID_BASE_FRAGMENTS.some((fragment) => base.includes(fragment));
}

function identifierMaskMode(key: string, parentKey?: string): PhoneMaskMode {
  // F1-FIX18 (DeepSeek B): a regra vale também nas chaves de identificador sem sufixo `Id`
  // (`externalRef` é de contato; `ref`, `reference`, `orderNumber` são de registro: E.164 com `+`).
  const base = identifierBase(key);
  if (base === '') {
    // F1-FIX19 A: `id`/`ids` genérico decide pela chave-pai (`sender: { id }`, `participants:
    // [{ id }]` → contato; `order: { id }` → registro). Na raiz (sem pai) fica no modo contato:
    // um número de registro com formato de celular estrangeiro vira "[dado pessoal]" (falso
    // positivo aceito; mascarar demais é a falha segura).
    if (parentKey === undefined) return 'contactIdentifier';
    return isContactBase(identifierBase(parentKey)) ? 'contactIdentifier' : 'recordIdentifier';
  }
  return isContactBase(base) ? 'contactIdentifier' : 'recordIdentifier';
}

/**
 * F1-FIX6 item 8: lista de mensagens (`messages`, `chatMessages`, `mensagens`) nunca vai para a
 * trilha: só a contagem ("3 mensagens"). Uma conversa nova gravava o histórico inteiro a cada
 * mensagem; o corpo das mensagens não é dado de auditoria.
 */
export function isMessageListAuditKey(key: string): boolean {
  const normalized = normalizeKey(key);
  return normalized.endsWith('messages') || normalized.endsWith('mensagens');
}

export function messageCountLabel(list: readonly unknown[]): string {
  return list.length === 1 ? '1 mensagem' : `${list.length} mensagens`;
}

/**
 * F1-FIX6 item 3: a Sofia marca o contato com a etiqueta `wa:<número do WhatsApp>`. A chave da
 * lista (`tags`) não é de dado pessoal, então o VALOR que começa com `wa:` é mascarado onde estiver.
 */
const whatsAppTagPrefix = /^wa:/iu;

function maskWhatsAppTag(text: string): string {
  return whatsAppTagPrefix.test(text) ? `wa:${AUDIT_PERSONAL_DATA}` : text;
}

/**
 * F1-FIX6 item 7: telefone em texto livre (resumo, título, qualquer valor de `changes`). Sequência
 * de 10 a 13 dígitos, com ou sem DDI, `+`, parênteses, espaço, ponto ou hífen entre os grupos.
 * Vira "[dado pessoal]" inteira. Mascarar demais é aceitável; deixar passar telefone não é.
 *
 * F1-FIX15 item 2 (substitui a regra do F1-FIX12, que deixava `Maria11987654321` à vista). Critério:
 * 1. Protegidos (ficam legíveis, antes de tudo): UUID (8-4-4-4-12 hexadecimal), hash rotulado
 *    (`sha:`, `sha256:`, `md5:`, `hash:`, `checksum:` + 8 ou mais hexadecimais), hexadecimal com
 *    32+ caracteres e chave de NF-e de 44 dígitos agrupada de 4 em 4. Sequência com mais de 13
 *    dígitos seguidos (chave de NF-e corrida, CNPJ, EAN-14) nunca é telefone.
 * 2. Rótulo de telefone (`Tel`, `cel:`, `Whats`...) + 10 a 13 dígitos: mascara.
 * 3. Sequência de 10 a 13 dígitos SOLTA no texto livre (antes dela não há letra, `_` nem `-`):
 *    mascara pelo tamanho, como desde o F1-FIX6 (11 dígitos soltos podem ser CPF ou celular).
 * 4. Sequência COLADA em letra, `_` ou `-` (`Maria11987654321`, `PED12345678901`) e todo valor de
 *    campo de identificador: mascara só se for telefone brasileiro plausível ou CPF com dígitos
 *    verificadores válidos. O prefixo não importa (NF, PED, SKU...): decide o número.
 *    Custo aceito: código cujo número é um telefone plausível (`PED11987654321`) vira
 *    "[dado pessoal]" na trilha — mascarar demais é a falha segura.
 */
const phoneBody = String.raw`(?:\+\s?)?\(?(?:\d[ .()-]{0,2}){9,12}\d`;
const phoneWindow = new RegExp(String.raw`(?<!\d)${phoneBody}(?!\d)`, 'gu');
const labeledPhone = new RegExp(
  String.raw`(?<![\p{L}\d])(telefone|tel|fone|celular|cel|whatsapp|whats|wpp|zap|phone|mobile)([.:]?\s*)(${phoneBody})(?!\d)`,
  'giu',
);
const PROTECTED_PATTERNS: readonly RegExp[] = [
  /(?<![0-9a-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-z])/giu,
  /(?<![0-9a-z])(?:sha(?:1|256|384|512)?|md5|hash|checksum)[:=]\s*[0-9a-f]{8,}(?![0-9a-z])/giu,
  /(?<![0-9a-z])[0-9a-f]{32,}(?![0-9a-z])/giu,
  /(?<!\d)\d{4}(?:[ .]\d{4}){10}(?!\d)/gu,
];
/**
 * O trecho protegido vira `<U+E000>índice<U+E001>` durante a busca (glifos de uso privado: não são
 * dígito nem separador, então o índice não se junta a número vizinho) e volta no fim.
 */
const protectedToken = /\uE000(\d+)\uE001/gu;
const gluedBefore = /[\p{L}_\-\uE001]/u;
/** F1-FIX18 (DeepSeek B): no id de contato s\u00F3 letra ou trecho protegido "cola"; `_`/`-` separam. */
const contactGluedBefore = /[\p{L}\uE001]/u;

/** DDDs válidos no Brasil (Anatel). */
const BRAZILIAN_AREA_CODES: ReadonlySet<number> = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28, 31, 32, 33, 34, 35, 37, 38,
  41, 42, 43, 44, 45, 46, 47, 48, 49, 51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69,
  71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92, 93, 94, 95, 96, 97, 98, 99,
]);

function isNationalPhone(value: string): boolean {
  if (!BRAZILIAN_AREA_CODES.has(Number(value.slice(0, 2)))) return false;
  if (value.length === 10) return /^[2-9]$/u.test(value.charAt(2));
  return value.length === 11 && value.charAt(2) === '9';
}

/**
 * Telefone brasileiro plausível: DDD válido + fixo (8 dígitos, o primeiro de 2 a 9) ou celular
 * (9 dígitos começando por 9); aceita 55 (DDI) ou 0 (tronco) na frente. 10 a 13 dígitos.
 */
export function isPlausibleBrazilianPhone(digits: string): boolean {
  if (!/^\d{10,13}$/u.test(digits)) return false;
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55') && isNationalPhone(digits.slice(2))) return true;
  if ((digits.length === 11 || digits.length === 12) && digits.startsWith('0') && isNationalPhone(digits.slice(1))) return true;
  return isNationalPhone(digits);
}

/** CPF com os dois dígitos verificadores corretos (11 dígitos, não todos iguais). */
function isValidCpf(digits: string): boolean {
  if (!/^\d{11}$/u.test(digits) || /^(\d)\1{10}$/u.test(digits)) return false;
  const check = (length: number): number => {
    let sum = 0;
    for (let index = 0; index < length; index += 1) sum += Number(digits.charAt(index)) * (length + 1 - index);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return check(9) === Number(digits.charAt(9)) && check(10) === Number(digits.charAt(10));
}

function isPhoneLength(match: string): boolean {
  const digits = match.replace(/\D/gu, '').length;
  return digits >= 10 && digits <= 13;
}

/**
 * `identifier`: só a regra brasileira (uso interno: a passada nacional dos dois modos abaixo).
 * `recordIdentifier` (F1-FIX18 item 3): id e número de registro (`orderId`, `paymentId`, `ref`,
 * `orderNumber`): brasileira e E.164 com `+`.
 * `contactIdentifier`: id de contato/conversa: também o estrangeiro plausível sem `+`.
 */
type PhoneMaskMode = 'text' | 'identifier' | 'recordIdentifier' | 'contactIdentifier';

/**
 * F1-FIX17 item 5: telefone internacional plausível SEM o `+` (E.164 com código de país): NANP
 * (`1` + DDD e prefixo de 2 a 9), celulares dos países mais comuns nas integrações (Portugal,
 * Espanha, Reino Unido, França, Alemanha, Itália, México, Argentina, Chile, Colômbia, Peru,
 * Paraguai, Uruguai, Bolívia, Venezuela, China, Índia). Com `+` na frente qualquer E.164 (8 a 15
 * dígitos) é telefone. O brasileiro já tem a sua regra (`isPlausibleBrazilianPhone`).
 */
const INTERNATIONAL_PHONE_PATTERNS: readonly RegExp[] = [
  /^1[2-9]\d{2}[2-9]\d{6}$/u,
  /^3519\d{8}$/u,
  /^34[67]\d{8}$/u,
  /^447\d{9}$/u,
  /^33[67]\d{8}$/u,
  /^491[5-7]\d{8,9}$/u,
  /^393\d{8,9}$/u,
  /^521?\d{10}$/u,
  /^549\d{10}$/u,
  /^569\d{8}$/u,
  /^573\d{9}$/u,
  /^519\d{8}$/u,
  /^5959\d{8}$/u,
  /^5989\d{7}$/u,
  /^591[67]\d{7}$/u,
  /^584\d{9}$/u,
  /^861[3-9]\d{9}$/u,
  /^91[6-9]\d{9}$/u,
];

export function isPlausibleInternationalPhone(digits: string): boolean {
  return INTERNATIONAL_PHONE_PATTERNS.some((pattern) => pattern.test(digits));
}

/** Candidato a E.164 (8 a 15 dígitos, `+` opcional, separadores curtos), fora de sequência maior. */
const internationalWindow = /(?<![\d+])(\+\s?)?\(?\d(?:[ .()-]{0,2}\d){7,14}(?!\d)/gu;

/**
 * Decide um trecho candidato (até 13 dígitos com separadores). Quando o trecho inteiro não é
 * telefone, tenta de novo depois do primeiro grupo (`Pedido PED12 11987654321`).
 */
function maskPhoneWindow(window: string, glued: boolean, mode: PhoneMaskMode): string {
  const digits = window.replace(/\D/gu, '');
  if (digits.length >= 10 && digits.length <= 13) {
    const byLength = mode === 'text' && !glued;
    if (byLength || isPlausibleBrazilianPhone(digits) || isValidCpf(digits)) return AUDIT_PERSONAL_DATA;
  }
  const split = /^(\+?\s?\(?\d+\)?)([ .()-]{1,2})(.+)$/su.exec(window);
  if (!split) return window;
  const [, head = '', separator = '', rest = ''] = split;
  return `${head}${separator}${rest.replace(phoneWindow, (inner: string) => maskPhoneWindow(inner, false, mode))}`;
}

function maskPhoneNumbers(text: string, mode: PhoneMaskMode = 'text'): string {
  const kept: string[] = [];
  let working = text;
  for (const pattern of PROTECTED_PATTERNS) {
    working = working.replace(pattern, (match: string) => {
      kept.push(match);
      return `\uE000${kept.length - 1}\uE001`;
    });
  }
  const nationalMode = mode === 'contactIdentifier' || mode === 'recordIdentifier' ? 'identifier' : mode;
  let masked = working
    .replace(labeledPhone, (match: string, label: string, separator: string, body: string) =>
      isPhoneLength(body) ? `${label}${separator}${AUDIT_PERSONAL_DATA}` : match)
    .replace(phoneWindow, (match: string, offset: number, whole: string) =>
      maskPhoneWindow(match, offset > 0 && gluedBefore.test(whole.charAt(offset - 1)), nationalMode));
  if (mode === 'contactIdentifier' || mode === 'recordIdentifier') {
    // F1-FIX17 item 5: telefone estrangeiro. Com `+`: todo E.164. Sem `+`: só o plausível e só
    // solto (colado em letra, `_` ou `-` é código, como `PED12345678901`), e (F1-FIX18 item 3) só
    // em id de contato/conversa.
    masked = masked.replace(internationalWindow, (match: string, plus: string | undefined, offset: number, whole: string) => {
      const digits = match.replace(/\D/gu, '');
      if (digits.length < 8 || digits.length > 15) return match;
      if (plus) return AUDIT_PERSONAL_DATA;
      if (mode === 'recordIdentifier') return match;
      // F1-FIX18 (DeepSeek B): no id de contato, `_`/`-` antes do número é separador
      // (`conv_351912345678`); só letra (`PED351...`) ou trecho protegido colado é código.
      const glued = offset > 0 && contactGluedBefore.test(whole.charAt(offset - 1));
      return !glued && isPlausibleInternationalPhone(digits) ? AUDIT_PERSONAL_DATA : match;
    });
  }
  return kept.length === 0 ? masked : masked.replace(protectedToken, (_match: string, index: string) => kept[Number(index)] ?? '');
}

/** Texto de um valor da trilha: etiqueta `wa:` e telefones mascarados. */
function maskPersonalValueText(text: string): string {
  return maskPhoneNumbers(maskWhatsAppTag(text));
}

const formattedCpf =/(?<![\d.])(\d{3})\.(\d{3})\.(\d{3})-(\d{2})(?![\d-])/gu;

/**
 * Mascara dado pessoal no texto livre do resumo.
 * - CPF pontuado (`123.456.789-09`): só os dígitos do meio ficam (`***.456.789-**`).
 * - F1-FIX7 item 1: 11 dígitos colados são ambíguos (CPF ou celular sem DDI, `11999999990`).
 *   A máscara de CPF deixaria 6 dígitos do celular à vista, então viram "[dado pessoal]" inteiro
 *   junto com os demais telefones (10 a 13 dígitos, F1-FIX6 item 7).
 * CNPJ de empresa (14 dígitos sem DDI) não é dado pessoal e fica como está.
 */
export function maskPersonalDocuments(text: string): string {
  return maskPhoneNumbers(text.replace(formattedCpf, (_match, _a: string, b: string, c: string) => `***.${b}.${c}-**`));
}

function normalizeKey(key: string): string {
  return key.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase().replace(/[^a-z0-9]/gu, '');
}
