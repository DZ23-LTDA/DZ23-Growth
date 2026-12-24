import { boletoAmountCents, boletoDueDate, isValidLinhaDigitavel, normalizeLinhaDigitavel } from '../../../../shared/src/boleto.js';
import { MAX_MONEY_CENTS } from '../../../../shared/src/money.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';
import { parseBrazilianMoney } from '../../banking/statements/pdf-statement.js';
import { cleanExternalText } from '../safety/index.js';

/**
 * F7-C4 (REQ-F7-015 e 065; ADR-0010 §4.3): do texto do documento para os campos, só por regra fixa.
 *
 * - O que a regra não lê fica `null` com `sem_dado`; nunca vira zero, data de hoje ou palpite.
 * - `conferido_por_regra` só quando existe uma segunda prova: dígito verificador do boleto, valor escrito igual ao do boleto ou a
 *   conta da nota fechando. Texto lido por rótulo, sozinho, é sempre `precisa_conferir`.
 * - Duas leituras diferentes do mesmo campo: as duas vão em `candidates` e o valor fica `null`. Quem escolhe é a pessoa.
 * - O texto é dado do emitente: nenhuma frase dele muda o que esta função faz.
 */
export const FIELD_NAMES = ['amountCents', 'dueDate', 'competenceDate', 'documentNumber', 'issuerName', 'boletoLine', 'accessKey'] as const;
export type FieldName = (typeof FIELD_NAMES)[number];
export type FieldConfidence = 'alta' | 'media' | 'baixa' | 'nenhuma';
export type FieldStatus = 'conferido_por_regra' | 'precisa_conferir';
export type FieldReason = 'sem_dado' | 'formato_invalido' | 'valores_diferentes' | 'digito_verificador_errado' | 'varias_parcelas' | 'soma_das_parcelas_diferente' | 'leitura_externa';
export type FieldCandidate = { value: string | number; source: string };

export type ExtractionField = {
  name: FieldName;
  /** Dinheiro em centavos inteiros; data em AAAA-MM-DD; `null` = sem dado. */
  value: string | number | null;
  /** O trecho do documento de onde saiu. */
  source: string | null;
  confidence: FieldConfidence;
  status: FieldStatus;
  reasons: FieldReason[];
  candidates: FieldCandidate[];
};

export const TEXT_LIMITS = Object.freeze({ maxLines: 5_000, maxLineChars: 500, maxSourceChars: 160 });
export const BOLETO_SOURCE = 'Linha digitável do boleto';

type Evidence = FieldCandidate & { proved?: boolean };

export function emptyField(name: FieldName, reason: FieldReason = 'sem_dado'): ExtractionField {
  return { name, value: null, source: null, confidence: 'nenhuma', status: 'precisa_conferir', reasons: [reason], candidates: [] };
}

export const sourceText = (text: string): string => Array.from(text.replace(/\s+/gu, ' ').trim()).slice(0, TEXT_LIMITS.maxSourceChars).join('');

/** Junta as leituras de um campo: iguais → um valor; diferentes → nenhum valor e todas à mostra. */
export function fieldFrom(name: FieldName, evidence: readonly Evidence[], unreadable = false): ExtractionField {
  const distinct = evidence.filter((item, index) => evidence.findIndex((other) => other.value === item.value) === index);
  const [first] = distinct;
  if (!first) return emptyField(name, unreadable ? 'formato_invalido' : 'sem_dado');
  if (distinct.length > 1) {
    return { name, value: null, source: null, confidence: 'baixa', status: 'precisa_conferir', reasons: ['valores_diferentes'],
      candidates: distinct.slice(0, 10).map(({ value, source }) => ({ value, source })) };
  }
  const proved = evidence.some((item) => item.proved === true);
  return { name, value: first.value, source: first.source, confidence: proved ? 'alta' : 'media', status: proved ? 'conferido_por_regra' : 'precisa_conferir', reasons: [], candidates: [] };
}

/* ------------------------------------------------------------------ rótulos */

/** Rótulo do total do documento; "Valor" sozinho só vale se nenhum destes aparecer. */
const STRONG_AMOUNT = /(?<![\p{L}\p{N}])(?:valor (?:total(?: d[ao] (?:nota|documento|servi[cç]os?))?|do documento|cobrado|a pagar|l[ií]quido)|total (?:a pagar|geral|d[ao] (?:nota|documento|fatura)))(?![\p{L}\p{N}])/iu;
const WEAK_AMOUNT = /(?<![\p{L}\p{N}])(?:valor|total)(?![\p{L}\p{N}])/iu;
const DUE = /(?<![\p{L}\p{N}])(?:data d[eo] )?venc(?:imento|to)?(?![\p{L}\p{N}])/iu;
const ISSUED = /(?<![\p{L}\p{N}])(?:data d[ae] )?(?:emiss[aã]o|compet[eê]ncia)(?![\p{L}\p{N}])/iu;
const NUMBER = /(?<![\p{L}\p{N}])(?:nota fiscal|nf-?e?|n[uú]mero do documento|n[ºo°.] ?(?:do )?documento|fatura)(?![\p{L}])/iu;
const ISSUER = /(?<![\p{L}\p{N}])(?:benefici[aá]rio|cedente|raz[aã]o social|emitente|fornecedor)\s*:\s*(\S[^:]{1,119})$/iu;

/** Entre o rótulo e o dado: só separador, "nº" e "(R$)". */
const GAP = String.raw`^\s*(?:\(R\$\))?\s*[:.\-–]?\s*`;
const MONEY = new RegExp(String.raw`${GAP}((?:R\$\s*)?-?[\d.,]*\d)(?!\s*%)(?![\d.,]*\d)`, 'u');
const DATE = new RegExp(String.raw`${GAP}(\d{2}/\d{2}/\d{4}|\d{4}-\d{2}-\d{2})(?!\d)`, 'u');
const NUMBER_VALUE = /^\s*(?:n[ºo°.]\.?|:|#|-)?\s*(?:n[ºo°.])?\s*(\d[\d./-]{0,30})(?![\d,])/iu;

type Parsed = { found: string | number } | { unreadable: true } | null;

function moneyOf(text: string): Parsed {
  const match = MONEY.exec(text);
  if (!match) return null;
  const money = parseBrazilianMoney(match[1]!);
  if (!money || money.sign === -1 || money.cents <= 0n || money.cents > BigInt(MAX_MONEY_CENTS)) return { unreadable: true };
  return { found: Number(money.cents) };
}

function dateOf(text: string): Parsed {
  const match = DATE.exec(text);
  if (!match) return null;
  const raw = match[1]!;
  const iso = raw.includes('/') ? `${raw.slice(6, 10)}-${raw.slice(3, 5)}-${raw.slice(0, 2)}` : raw;
  return isValidIsoDate(iso) ? { found: iso } : { unreadable: true };
}

function numberOf(text: string): Parsed {
  const match = NUMBER_VALUE.exec(text);
  const value = match?.[1]?.replace(/[./-]+$/u, '');
  // "Nota fiscal 20/01/2027" é data, não número.
  return value && !/^\d{2}\/\d{2}\/\d{4}$/u.test(value) ? { found: value } : null;
}

/** Procura o rótulo e lê o dado logo depois dele, ou na linha de baixo quando o rótulo termina a linha. */
function readLabel(lines: readonly string[], label: RegExp, parse: (text: string) => Parsed): { evidence: Evidence[]; unreadable: boolean } {
  const evidence: Evidence[] = [];
  let unreadable = false;
  for (const [index, line] of lines.entries()) {
    const match = label.exec(line);
    if (!match) continue;
    const rest = line.slice(match.index + match[0].length);
    const below = /^[\s:().R$\-–]*$/u.test(rest) ? lines[index + 1] : undefined;
    const parsed = parse(below ?? rest);
    if (!parsed) continue;
    if ('unreadable' in parsed) unreadable = true;
    else evidence.push({ value: parsed.found, source: sourceText(below === undefined ? line : `${line} ${below}`) });
  }
  return { evidence, unreadable };
}

/* ------------------------------------------------------------------- boleto */

const LINE_47 = /(?<![\d.])\d{5}\.?\d{5}[ ]?\d{5}\.?\d{6}[ ]?\d{5}\.?\d{6}[ ]?\d[ ]?\d{14}(?![\d])/gu;
const LINE_48 = /(?<![\d.])8\d{10}[- ]?\d(?:[ ]?\d{11}[- ]?\d){3}(?![\d])/gu;

function boletoLines(lines: readonly string[]): string[] {
  const found = new Set<string>();
  for (const line of lines) {
    for (const pattern of [LINE_48, LINE_47]) for (const [match] of line.matchAll(pattern)) found.add(normalizeLinhaDigitavel(match));
  }
  return [...found];
}

/* --------------------------------------------------------------------- texto */

export function cleanLines(lines: readonly string[]): string[] {
  return lines.slice(0, TEXT_LIMITS.maxLines)
    .flatMap((line) => cleanExternalText(line.slice(0, TEXT_LIMITS.maxLineChars)).split('\n'))
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter((line) => line !== '');
}

/** `today`: dia de hoje no fuso da empresa (escolhe o ciclo do fator de vencimento do boleto). */
export function readFieldsFromText(input: readonly string[], options: { today: string }): ExtractionField[] {
  const lines = cleanLines(input);
  const boletos = boletoLines(lines);
  const line = boletos.length === 1 ? boletos[0]! : null;
  const valid = line !== null && isValidLinhaDigitavel(line);

  // As linhas do boleto saem da busca por rótulo: um pedaço delas não é valor nem número de nota.
  const written = boletos.length === 0 ? lines : lines.filter((item) => boletoLines([item]).length === 0);
  const strong = readLabel(written, STRONG_AMOUNT, moneyOf);
  const amounts = strong.evidence.length > 0 || strong.unreadable ? strong : readLabel(written, WEAK_AMOUNT, moneyOf);
  const due = readLabel(written, DUE, dateOf);
  const issued = readLabel(written, ISSUED, dateOf);
  const numbers = readLabel(written, NUMBER, numberOf);
  const issuers = written.flatMap((item): Evidence[] => {
    const match = ISSUER.exec(item);
    return match ? [{ value: sourceText(match[1]!), source: sourceText(item) }] : [];
  });

  const boletoAmount = valid ? boletoAmountCents(line) : null;
  const boletoDue = valid ? boletoDueDate(line, options.today) : null;
  const fromBoleto = (value: string | number | null): Evidence[] => (value === null ? [] : [{ value, source: BOLETO_SOURCE, proved: true }]);

  let boletoField = fieldFrom('boletoLine', boletos.map((value) => ({ value, source: BOLETO_SOURCE, proved: valid })));
  if (line !== null && !valid) boletoField = { ...boletoField, confidence: 'baixa', status: 'precisa_conferir', reasons: ['digito_verificador_errado'] };

  return [
    fieldFrom('amountCents', [...amounts.evidence, ...fromBoleto(boletoAmount)], amounts.unreadable),
    fieldFrom('dueDate', [...due.evidence, ...fromBoleto(boletoDue)], due.unreadable),
    fieldFrom('competenceDate', issued.evidence, issued.unreadable),
    fieldFrom('documentNumber', numbers.evidence),
    fieldFrom('issuerName', issuers),
    boletoField,
    emptyField('accessKey'),
  ];
}
