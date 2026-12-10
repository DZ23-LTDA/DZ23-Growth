/**
 * F3-E7: textos da régua de cobrança (e-mail, SMS e WhatsApp), em pt-BR.
 *
 * Regras (CDC art. 42 e decisão 7 do plano da F3): educados, sem ameaça, sem expor o cliente; sempre com a
 * linha "Se já pagou, desconsidere"; com o link PÚBLICO da cobrança quando houver (a página não mostra
 * documento nem contato, E1). O SMS é curto, sem acento (cabe em 160 caracteres do GSM-7 sem o link) e
 * NUNCA leva CPF nem CNPJ: `stripPersonalDocuments` corta qualquer sequência com cara de documento, mesmo
 * que venha no nome da empresa ou da pessoa.
 *
 * O WhatsApp fora da janela de 24 h só manda MODELO APROVADO pela Meta (o nome do modelo é configurável
 * na política); `whatsappTemplateParams` dá os parâmetros {{1}}…{{5}} na ordem do modelo sugerido.
 *
 * F3-FIX5: a forma de sair vai em todos os canais. O serviço da régua acrescenta ao SMS "Sair: <link>" (o mesmo
 * token do e-mail; o SMS passa de 160 caracteres e vira concatenado). O modelo do WhatsApp não tem variável para
 * link: o texto fixo aprovado na Meta deve terminar com `WHATSAPP_OPT_OUT_INSTRUCTION` (dunning.service.ts), e a
 * resposta "SAIR" à mensagem descadastra o cliente.
 */
export const DUNNING_TEMPLATE_KEYS = ['lembrete_antes', 'vence_hoje', 'atraso_leve', 'atraso_medio', 'atraso_final'] as const;
export type DunningTemplateKey = (typeof DUNNING_TEMPLATE_KEYS)[number];

export interface DunningTemplateVars {
  primeiroNome: string;
  empresa: string;
  /** Já formatado (`formatBRL`). */
  valor: string;
  /** `DD/MM/AAAA`. */
  vencimento: string;
  /** Link público da cobrança (`/cobranca/<token>`), ou `null` sem cobrança gerada. */
  link: string | null;
  /** Dias de atraso (0 antes do vencimento e no dia). */
  diasAtraso: number;
}

export interface RenderedDunningMessage {
  subject: string;
  body: string;
  sms: string;
}

export class DunningTemplateError extends Error {
  readonly code = 'DUNNING_TEMPLATE_UNKNOWN';

  constructor(key: string) {
    super(`DUNNING_TEMPLATE_UNKNOWN: modelo "${key}" não existe`);
    this.name = 'DunningTemplateError';
  }
}

const PAID_LINE = 'Se já pagou, desconsidere esta mensagem.';
const SMS_PAID_LINE = 'Se ja pagou, desconsidere.';

/** Uma linha só, sem controle, sem espaços repetidos, cortada. */
function clean(value: string, max: number): string {
  // Caracteres de controle (quebra de linha no assunto, NUL…) viram espaço, sem regex de controle.
  const text = [...String(value ?? '')].map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char)).join('')
    .replace(/\s+/gu, ' ').trim();
  return text.length > max ? text.slice(0, max).trim() : text;
}

function days(count: number): string {
  const value = Math.max(0, Math.trunc(Number.isFinite(count) ? count : 0));
  return value === 1 ? '1 dia' : `${value} dias`;
}

/**
 * Tira CPF e CNPJ (com máscara completa, parcial ou sem máscara, em qualquer caixa, inclusive o CNPJ
 * alfanumérico de 2026) e qualquer sequência longa
 * de dígitos. Datas (`10/12/2026`) e valores (`R$ 1.234,56`) ficam.
 */
export function stripPersonalDocuments(text: string): string {
  // O link (token base64url) fica intacto; o corte vale só para o texto em volta.
  return String(text ?? '').split(/(https?:\/\/\S+)/u)
    .map((segment) => (/^https?:\/\//u.test(segment) ? segment : stripSegment(segment)))
    .join('')
    .replace(/\s{2,}/gu, ' ')
    .trim();
}

/**
 * F3-FIX6: dígitos verificadores do CNPJ (numérico ou alfanumérico, IN RFB 2.229/2024): cada posição vale
 * `código ASCII − 48` (0–9 → 0–9, A–Z → 17–42), pesos 2–9 da direita para a esquerda, módulo 11.
 */
function cnpjCheckDigits(base12: string): string {
  const values = [...base12.toUpperCase()].map((char) => char.charCodeAt(0) - 48);
  const digit = (list: number[]): number => {
    const sum = list.reduce((acc, value, index) => acc + value * (((list.length - 1 - index) % 8) + 2), 0);
    return sum % 11 < 2 ? 0 : 11 - (sum % 11);
  };
  const first = digit(values);
  return `${first}${digit([...values, first])}`;
}

/**
 * Forma de CNPJ (numérico ou alfanumérico), em qualquer caixa, com máscara completa, parcial ou sem máscara:
 * 2+3+3 posições de raiz, 4 de ordem e 2 dígitos verificadores. Separadores aceitos: `.`, `/` e `-` (espaço não,
 * para não comer texto comum).
 */
const CNPJ_SHAPE = /\b[0-9a-z]{2}[./-]?[0-9a-z]{3}[./-]?[0-9a-z]{3}[./-]?[0-9a-z]{4}[./-]?\d{2}\b/giu;

function looksLikeCnpj(match: string): boolean {
  const compact = match.replace(/[./-]/gu, '');
  const base = compact.slice(0, 12);
  // Mascarado e com algum dígito na raiz/ordem: forma de documento, sai. Sem máscara: sai se a raiz/ordem tiver
  // dígito (palavra comum não tem) ou se os verificadores baterem (documento só de letras). Datas e valores não
  // chegam aqui: não têm 14 posições alfanuméricas seguidas nessa divisão.
  if (/[0-9]/u.test(base)) return true;
  return cnpjCheckDigits(base) === compact.slice(12);
}

/** F3-FIX7a: janela com forma de CNPJ no INÍCIO do texto (sem a borda de palavra do `CNPJ_SHAPE`). */
const CNPJ_WINDOW = /^[0-9a-z]{2}[./-]?[0-9a-z]{3}[./-]?[0-9a-z]{3}[./-]?[0-9a-z]{4}[./-]?\d{2}/iu;

/**
 * F3-FIX7a: CNPJ GRUDADO a letras ou dígitos ("Loja12ABC34501DE35"): o `\b` do `CNPJ_SHAPE` não acha a borda.
 * Dentro de cada trecho longo sem espaço, corta toda janela com forma de CNPJ cujos dígitos verificadores batem
 * (só com DV válido: sem a borda, "tem dígito na raiz" pegaria palavra comum com número). Falha segura.
 */
function stripGluedCnpj(token: string): string {
  let kept = '';
  let index = 0;
  while (index < token.length) {
    const window = CNPJ_WINDOW.exec(token.slice(index))?.[0];
    if (window) {
      const compact = window.replace(/[./-]/gu, '');
      if (cnpjCheckDigits(compact.slice(0, 12)) === compact.slice(12)) {
        index += window.length;
        continue;
      }
    }
    kept += token[index];
    index += 1;
  }
  return kept;
}

function stripSegment(text: string): string {
  return text
    // CNPJ (numérico ou alfanumérico de 2026), em qualquer caixa, com ou sem máscara (F3-FIX6).
    .replace(CNPJ_SHAPE, (match) => (looksLikeCnpj(match) ? '' : match))
    // F3-FIX7a: CNPJ grudado a outras letras ou dígitos (trecho sem espaço maior que um CNPJ).
    .replace(/[0-9a-z./-]{15,}/giu, stripGluedCnpj)
    // CPF com máscara completa ou parcial.
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/gu, '')
    // Qualquer sequência de 9 ou mais dígitos (CPF/CNPJ sem máscara, telefone, conta).
    .replace(/\d{9,}/gu, '')
    .replace(/\s+([,.;:])/gu, '$1')
    .replace(/\s{2,}/gu, ' ');
}

function ascii(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/gu, '');
}

type Parts = { subject: (v: Required<DunningTemplateVars>) => string; lead: (v: Required<DunningTemplateVars>) => string; help?: string; sms: (v: Required<DunningTemplateVars>) => string };

const TEMPLATES: Readonly<Record<DunningTemplateKey, Parts>> = {
  lembrete_antes: {
    subject: (v) => `Lembrete de pagamento — ${v.empresa}`,
    lead: (v) => `Passando para lembrar que o pagamento de ${v.valor} para ${v.empresa} vence em ${v.vencimento}.`,
    sms: (v) => `${v.empresa}: Ola, ${v.primeiroNome}. Lembrete: ${v.valor} vence em ${v.vencimento}.`,
  },
  vence_hoje: {
    subject: (v) => `Seu pagamento vence hoje — ${v.empresa}`,
    lead: (v) => `O pagamento de ${v.valor} para ${v.empresa} vence hoje (${v.vencimento}).`,
    sms: (v) => `${v.empresa}: Ola, ${v.primeiroNome}. ${v.valor} vence hoje (${v.vencimento}).`,
  },
  atraso_leve: {
    subject: (v) => `Pagamento em aberto — ${v.empresa}`,
    lead: (v) => `Notamos que o pagamento de ${v.valor} para ${v.empresa}, com vencimento em ${v.vencimento}, ainda está em aberto.`,
    help: 'Se precisar de ajuda ou de outra forma de pagamento, é só responder.',
    sms: (v) => `${v.empresa}: Ola, ${v.primeiroNome}. ${v.valor} de ${v.vencimento} esta em aberto.`,
  },
  atraso_medio: {
    subject: (v) => `Podemos ajudar com o seu pagamento? — ${v.empresa}`,
    lead: (v) => `O pagamento de ${v.valor} para ${v.empresa}, com vencimento em ${v.vencimento}, está em aberto há ${days(v.diasAtraso)}.`,
    help: 'Podemos ajudar a encontrar a melhor forma de pagar: é só responder.',
    sms: (v) => `${v.empresa}: Ola, ${v.primeiroNome}. ${v.valor} de ${v.vencimento} segue em aberto. Podemos ajudar?`,
  },
  atraso_final: {
    subject: (v) => `Vamos combinar o seu pagamento? — ${v.empresa}`,
    lead: (v) => `Ainda consta em aberto o pagamento de ${v.valor} para ${v.empresa}, com vencimento em ${v.vencimento}.`,
    help: 'Fale com a gente para combinarmos a melhor solução para você.',
    sms: (v) => `${v.empresa}: Ola, ${v.primeiroNome}. ${v.valor} de ${v.vencimento} segue em aberto. Fale com a gente.`,
  },
};

function normalized(vars: DunningTemplateVars): Required<DunningTemplateVars> {
  return {
    primeiroNome: clean(vars.primeiroNome, 40) || 'cliente',
    empresa: clean(vars.empresa, 80) || 'a empresa',
    valor: clean(vars.valor, 40),
    vencimento: clean(vars.vencimento, 10),
    link: vars.link ? clean(vars.link, 300) : null,
    diasAtraso: vars.diasAtraso,
  } as Required<DunningTemplateVars>;
}

export function renderDunningTemplate(key: DunningTemplateKey, vars: DunningTemplateVars): RenderedDunningMessage {
  const parts = Object.prototype.hasOwnProperty.call(TEMPLATES, key) ? TEMPLATES[key] : undefined;
  if (!parts) throw new DunningTemplateError(String(key));
  const v = normalized(vars);
  const lines = [`Olá, ${v.primeiroNome}!`, '', parts.lead(v)];
  if (v.link) lines.push('', `Para pagar, acesse: ${v.link}`);
  if (parts.help) lines.push('', parts.help);
  lines.push('', PAID_LINE, '', 'Obrigado,', v.empresa);
  // SMS: os nomes passam pelo corte de documento ANTES de entrar no texto (e o texto inteiro de novo).
  const smsVars = { ...v, empresa: stripPersonalDocuments(ascii(v.empresa)) || 'Empresa', primeiroNome: stripPersonalDocuments(ascii(v.primeiroNome)) || 'cliente' };
  const smsText = [ascii(parts.sms(smsVars)), v.link ?? '', SMS_PAID_LINE].filter((part) => part !== '').join(' ');
  return {
    subject: clean(parts.subject(v), 200),
    body: lines.join('\n'),
    sms: stripPersonalDocuments(smsText),
  };
}

/** Parâmetros {{1}}…{{5}} do modelo aprovado do WhatsApp: nome, empresa, valor, vencimento, link (ou "-"). */
export function whatsappTemplateParams(vars: DunningTemplateVars): string[] {
  const v = normalized(vars);
  return [v.primeiroNome, v.empresa, v.valor, v.vencimento, v.link ?? '-'];
}
