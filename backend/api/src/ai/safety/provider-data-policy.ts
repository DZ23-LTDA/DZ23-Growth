import { isValidCnpj } from '../../../../shared/src/cnpj.js';
import { isValidCpf } from '../../../../shared/src/person-document.js';
import { cleanExternalText, foldForComparison, untangleMixedWords } from './untrusted-content.js';

/**
 * F7-A4: o que pode ir a um provedor de IA (REQ-F7-028). Provedor e finalidade em lista fechada; segredo, certificado e
 * documento bancário nunca vão; CPF e CNPJ vão mascarados, salvo necessidade declarada; cartão e conta, sempre mascarados.
 *
 * A máscara reconhece FORMATO. Segredo sem rótulo ("minha senha é batatinha"), número escrito por extenso e dado partido
 * em duas mensagens passam: quem monta o pedido manda o mínimo de campos e não conta só com ela.
 */

export type ProviderPurpose = 'atendimento' | 'pergunta' | 'extracao_de_texto' | 'leitura_de_foto' | 'transcricao';
/** Tipo que a PESSOA declara ao enviar o arquivo (R-F7-16). */
export type DeclaredDocumentKind = 'nota_ou_recibo' | 'contrato' | 'pedido_ou_orcamento' | BankingDocumentKind;
export type BankingDocumentKind = 'boleto' | 'comprovante' | 'extrato' | 'cartao' | 'cheque';

const TEXT_PURPOSES: readonly ProviderPurpose[] = ['atendimento', 'pergunta', 'extracao_de_texto'];
const PURPOSES = new Set<string>([...TEXT_PURPOSES, 'leitura_de_foto', 'transcricao']);
const BANKING_DOCUMENTS = new Set<string>(['boleto', 'comprovante', 'extrato', 'cartao', 'cheque'] satisfies BankingDocumentKind[]);
const SENDABLE_DOCUMENTS = new Set<string>(['nota_ou_recibo', 'contrato', 'pedido_ou_orcamento']);

/** `a_confirmar`: a região não foi lida na fonte oficial do provedor (PEND-113). */
type ProviderEntry = { region: 'servidor_proprio' | 'a_confirmar'; purposes: readonly ProviderPurpose[] };
/** D22: a Sofia usa DeepSeek e Ollama. Foto e áudio não têm provedor (PEND-102). */
const PROVIDERS: ReadonlyMap<string, ProviderEntry> = new Map<string, ProviderEntry>([
  ['deepseek', { region: 'a_confirmar', purposes: TEXT_PURPOSES }],
  ['ollama_cloud', { region: 'a_confirmar', purposes: TEXT_PURPOSES }],
  ['ollama', { region: 'servidor_proprio', purposes: TEXT_PURPOSES }],
]);

export type ProviderDataPolicyCode =
  | 'SOFIA_PROVIDER_NOT_ALLOWED' | 'SOFIA_PROVIDER_PURPOSE_NOT_ALLOWED' | 'SOFIA_PROVIDER_DATA_REFUSED'
  | 'SOFIA_PROVIDER_DOCUMENT_REFUSED' | 'SOFIA_PROVIDER_DOCUMENT_KIND_REQUIRED';

export class ProviderDataPolicyError extends Error {
  constructor(readonly code: ProviderDataPolicyCode, message: string) {
    super(message);
    this.name = 'ProviderDataPolicyError';
  }
}

export type MaskCode = 'cpf' | 'cnpj' | 'cartao' | 'conta' | 'boleto' | 'pix' | 'identificador';
export type MaskNeed = 'cpf' | 'cnpj';

export type ProviderDataInput = {
  purpose: ProviderPurpose;
  provider: string;
  fields: ReadonlyArray<{ name: string; value: string }>;
  documentKind?: DeclaredDocumentKind;
  /** Documento sem o qual a finalidade não funciona. Cartão e conta não podem ser pedidos. */
  need?: readonly MaskNeed[];
  /** Segredo achado dentro do texto: recusar o envio (padrão) ou tirar o trecho e seguir (conversa). */
  secretsInText?: 'recusar' | 'remover';
};

export type ProviderDataResult = {
  fields: Array<{ name: string; value: string }>;
  /** Para a trilha: sem conteúdo. */
  record: { purpose: ProviderPurpose; provider: string; region: ProviderEntry['region']; fields: string[]; masked: Partial<Record<MaskCode, number>>; secretsRemoved: number };
};

/** Nome de campo que nunca vai, sem olhar o valor (comparado sem acento, separador ou maiúscula). */
const FORBIDDEN_FIELD = /senha|passw|secret|segredo|token|apikey|certificad|pfx|p12|privatekey|chaveprivada|credential|credencial|authorization|cookie|contabancaria|contacorrente|bankaccount|agencia|numerodocartao|numerocartao|cardnumber|cvv|cvc|linhadigitavel|codigodebarras|barcode|chavepix|pixkey/u;

export function providerDataPolicy(input: ProviderDataInput): ProviderDataResult {
  if (!PURPOSES.has(input.purpose)) throw new ProviderDataPolicyError('SOFIA_PROVIDER_PURPOSE_NOT_ALLOWED', 'Finalidade não autorizada para IA.');
  if (input.documentKind !== undefined && BANKING_DOCUMENTS.has(input.documentKind)) {
    throw new ProviderDataPolicyError('SOFIA_PROVIDER_DOCUMENT_REFUSED', 'Documento bancário não é enviado para IA. Digite os dados ou o código de barras.');
  }
  if (input.purpose === 'leitura_de_foto' && !SENDABLE_DOCUMENTS.has(input.documentKind ?? '')) {
    throw new ProviderDataPolicyError('SOFIA_PROVIDER_DOCUMENT_KIND_REQUIRED', 'Informe que documento é este antes de enviar a foto.');
  }
  const provider = PROVIDERS.get(input.provider);
  if (!provider?.purposes.includes(input.purpose)) throw new ProviderDataPolicyError('SOFIA_PROVIDER_NOT_ALLOWED', 'Provedor de IA não autorizado para esta finalidade.');

  const need = input.need ?? [];
  if (need.some((item) => item !== 'cpf' && item !== 'cnpj')) throw new ProviderDataPolicyError('SOFIA_PROVIDER_DATA_REFUSED', 'Este dado não pode ser enviado para IA.');

  const masked: Partial<Record<MaskCode, number>> = {};
  let secretsRemoved = 0;
  const fields = input.fields.map(({ name, value }) => {
    if (FORBIDDEN_FIELD.test(foldForComparison(name).replace(/[^a-z0-9]/gu, ''))) {
      throw new ProviderDataPolicyError('SOFIA_PROVIDER_DATA_REFUSED', 'Senha, certificado, token e dado bancário não são enviados para IA.');
    }
    const result = maskForProvider(value, { need });
    if (result.secretsRemoved > 0 && input.secretsInText !== 'remover') {
      throw new ProviderDataPolicyError('SOFIA_PROVIDER_DATA_REFUSED', 'O texto tem senha, código ou token. Tire esse trecho e tente de novo.');
    }
    secretsRemoved += result.secretsRemoved;
    for (const [code, count] of Object.entries(result.masked) as Array<[MaskCode, number]>) masked[code] = (masked[code] ?? 0) + count;
    return { name, value: result.text };
  });
  return { fields, record: { purpose: input.purpose, provider: input.provider, region: provider.region, fields: fields.map((field) => field.name), masked, secretsRemoved } };
}

/* --------------------------------------------------------------- segredos */

const LABEL = String.raw`(?<![\p{L}\p{N}])(?:senhas?|password|passwd|pwd|token|secret|segredo|api[ _-]?key|client[ _-]?secret|access[ _-]?token|chave (?:de api|secreta|privada)|cvv|cvc|c[oó]digo (?:de )?(?:verifica[cç][aã]o|confirma[cç][aã]o|seguran[cç]a))`;
const SECRETS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]{0,40}-----(?:(?!-----END )[\s\S])*(?:-----END [A-Z0-9 ]{0,40}-----)?/gu,
  /\bauthorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?\S+/giu,
  /\bbearer\s+[\w.~+/=-]{3,}/giu,
  /\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/gu,
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[abprs]|ntn|npm|whsec|shpat|shpss|shpca)[-_][\w-]{16,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{30,}|\bEAA[A-Za-z0-9]{30,}|\bAPP_USR-[\w-]{20,}/gu,
  /\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s:@/]{1,100}:[^\s@/]{1,200}@\S*/giu,
  /\b(?:set-)?cookie\s*:\s*[\w.-]{1,80}=\S+/giu,
  // "senha: x", "senha=x", "\"senha\":\"x\"". "token: não chegou" e "o segredo: manteiga" são conversa: esses pedem algarismo no valor.
  new RegExp(String.raw`(?!token|segredo)${LABEL}["']?\s*[:=]\s*\S{3,}`, 'giu'),
  new RegExp(String.raw`${LABEL}["']?\s*[:=]\s*(?=\S*\d)\S{3,}`, 'giu'),
  // "a senha do wifi é casa1234": até quatro palavras no meio e um valor com algarismo
  new RegExp(String.raw`${LABEL}(?: \p{L}{1,12}){0,4}(?: (?:é|eh)|:) *(?=\S*\d)\S{4,}`, 'giu'),
  // "senha 123456", "cvv 123"
  new RegExp(String.raw`${LABEL} +(?=\S*\d)\S{3,}`, 'giu'),
];

export function removeSecrets(text: string): { text: string; count: number } {
  let count = 0;
  let result = text;
  for (const pattern of SECRETS) result = result.replace(pattern, () => { count += 1; return '[segredo removido]'; });
  return { text: result, count };
}

/* ---------------------------------------------------------------- máscara */

/** Teto de leitura. O que passar daqui é cortado, nunca enviado sem conferir. */
const MAX_TEXT = 200_000;

type MaskRule = { code: MaskCode; label: string; pattern: RegExp; accept?: (found: string) => boolean };
const onlyDigits = (text: string) => text.replace(/\D/gu, '');

// A ordem importa: do número mais longo para o mais curto.
const MASKS: readonly MaskRule[] = [
  { code: 'pix', label: '[Pix ocultado]', pattern: /(?<!\d)000201(?=[^\n]{0,60}br\.gov\.bcb\.pix)(?:[^\n]{20,600}?6304[\dA-F]{4}|\S+)/giu },
  { code: 'boleto', label: '[boleto ocultado]', pattern: /(?<!\d)\d(?:[ .-]{0,2}\d){46,47}(?!\d)/gu },
  { code: 'cartao', label: '[cartão ocultado]', pattern: /(?<![\d.])(?:\d{14,19}|\d{4}([ .-])\d{4}\1\d{4}\1\d{4}|\d{4}[ .-]\d{6}[ .-]\d{4,5})(?!\d)/gu, accept: isCardNumber },
  { code: 'cnpj', label: '[CNPJ ocultado]', pattern: /(?<![\p{L}\d])[\dA-Z]{2}\.?[\dA-Z]{3}\.?[\dA-Z]{3}\/?[\dA-Z]{4}-?\d{2}(?![\p{L}\d])/giu, accept: (found) => /\/[\dA-Z]{4}-/iu.test(found) || isValidCnpj(found) },
  { code: 'cnpj', label: '[CNPJ ocultado]', pattern: /(?<!\d)\d{2}[ .]\d{3}[ .]\d{3}[ /]\d{4}[ -]\d{2}(?!\d)/gu, accept: isValidCnpj },
  { code: 'cpf', label: '[CPF ocultado]', pattern: /(?<!\d)\d{3}[ .-]?\d{3}[ .-]?\d{3}[ ./-]?\d{2}(?!\d)/gu, accept: (found) => /^\d{3}\.\d{3}\.\d{3}\D\d{2}$/u.test(found) || isValidCpf(onlyDigits(found)) },
  { code: 'conta', label: '[conta ocultada]', pattern: /(?<![\p{L}\d])ag(?:[eê]ncia|\.)?\s*(?:n[º°o.]{0,2}\s*)?:?\s*\d{3,5}(?:-[\dx])?(?![\d,])/giu },
  { code: 'conta', label: '[conta ocultada]', pattern: /(?<![\p{L}\d])(?:c\/c|conta (?:corrente|poupan[cç]a|banc[aá]ria))\s*(?:n[º°o.]{0,2}\s*)?:?\s*\d[\d.]{3,14}(?:-[\dx])?(?![\d,])/giu },
  { code: 'conta', label: '[conta ocultada]', pattern: /(?<![\p{L}\d])conta\s*(?:n[º°o.]{0,2}\s*)?:?\s*\d[\d.]{2,14}-[\dx](?![\p{L}\d])/giu },
  { code: 'identificador', label: '[identificador ocultado]', pattern: /(?<![\da-f])[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?![\da-f])/giu },
];

/** Começo de bandeira conhecida e dígito de Luhn: sem isso, protocolo e código de barras seriam mascarados à toa. */
function isCardNumber(found: string): boolean {
  const digits = onlyDigits(found);
  if (!(digits.length === 14 ? /^3[0689]/u : /^(?:3[47]|4|5[0-8]|6|2[2-7])/u).test(digits)) return false;
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

/** Limpa o que está escondido, tira segredo e mascara documento e dado bancário. Rodar duas vezes dá o mesmo texto. */
export function maskForProvider(text: string, options: { need?: readonly MaskNeed[] } = {}): { text: string; masked: Partial<Record<MaskCode, number>>; secretsRemoved: number } {
  const secrets = removeSecrets(untangleMixedWords(cleanExternalText(text.slice(0, MAX_TEXT))));
  const masked: Partial<Record<MaskCode, number>> = {};
  let result = secrets.text;
  for (const rule of MASKS) {
    if ((options.need as readonly string[] | undefined)?.includes(rule.code)) continue;
    result = result.replace(rule.pattern, (found: string) => {
      if (rule.accept && !rule.accept(found)) return found;
      masked[rule.code] = (masked[rule.code] ?? 0) + 1;
      return rule.label;
    });
  }
  return { text: result, masked, secretsRemoved: secrets.count };
}
