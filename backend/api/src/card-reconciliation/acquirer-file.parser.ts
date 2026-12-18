import { createHash } from 'node:crypto';

import { normalizeCnpj } from '../../../shared/src/cnpj.js';
import { isValidIsoDate } from '../../../shared/src/recurrence.js';
import { LONG_DIGIT_RUN, containsCardNumber } from '../pos/tef/card-terminal.port.js';
import { ACQUIRER_LINE_KINDS, CardReconError } from './card-reconciliation.types.js';

import type { AcquirerLineKind, CardMethod, ParsedAcquirerLine } from './card-reconciliation.types.js';

/**
 * F5-D5: leitor ESTRITO do arquivo do adquirente no layout SINTÉTICO do DZ23 ("Extrato de cartões DZ23 v1"), o único aceito
 * enquanto nenhuma adquirente real é indicada (PEND-83). O arquivo é dado NÃO confiável:
 *
 *   - até 5 MiB e 50.000 linhas de dados; UTF-8 válido (BOM no início é tirado); fim de linha LF ou CRLF;
 *   - separador `;`, SEM aspas e sem caractere de controle; cabeçalho exato (17 colunas, nesta ordem):
 *       tipo;adquirente_cnpj;estabelecimento;data_venda;nsu;autorizacao;bandeira;forma;parcela;total_parcelas;valor_bruto;
 *       taxa_mdr;taxa_antecipacao;valor_liquido;data_prevista;data_pagamento;cartao_final
 *   - `tipo`: venda (captura, com data_prevista e sem data_pagamento) | liquidacao (com data_pagamento) | cancelamento |
 *     chargeback; um adquirente (CNPJ, inclusive o alfanumérico, sem máscara) por arquivo;
 *   - valores em reais com PONTO e exatamente 2 casas (`1234.56`, formato de máquina, R-F5-07) → centavos inteiros por texto,
 *     sem ponto flutuante; bruto − taxa MDR − taxa de antecipação = líquido, ao centavo;
 *   - datas `AAAA-MM-DD`; parcela de 1 a total (1 a 12; débito sempre 1/1); `cartao_final` vazio ou 4 dígitos;
 *   - NÚMERO DE CARTÃO: todo campo, cada linha inteira e o nome do arquivo passam pelo MESMO detector da maquininha
 *     (`containsCardNumber`, corpus compartilhado com o banco); qualquer sinal → o arquivo inteiro é recusado
 *     (`CARD_FILE_CONTAINS_CARD_NUMBER`) e NADA é gravado nem devolvido (a resposta diz a linha e a coluna, nunca o valor);
 *   - nada de fórmula de planilha: campo começando com `=`, `+`, `-` ou `@` é recusado;
 *   - a mesma linha (tipo, NSU, autorização, parcela) duas vezes no arquivo → recusa.
 * Qualquer erro recusa o arquivo inteiro (até 20 erros listados, por linha e coluna). Nenhuma mensagem repete conteúdo do arquivo.
 */
export const ACQUIRER_FILE_HEADER = ['tipo', 'adquirente_cnpj', 'estabelecimento', 'data_venda', 'nsu', 'autorizacao', 'bandeira', 'forma', 'parcela',
  'total_parcelas', 'valor_bruto', 'taxa_mdr', 'taxa_antecipacao', 'valor_liquido', 'data_prevista', 'data_pagamento', 'cartao_final'] as const;
export type AcquirerColumn = (typeof ACQUIRER_FILE_HEADER)[number];

export const ACQUIRER_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const ACQUIRER_FILE_MAX_LINES = 50_000;
const MAX_LISTED_ERRORS = 20;
const MAX_CENTS = 99_999_999_999_999n;

export type AcquirerFileProblem = { line: number; column: AcquirerColumn | 'arquivo' | 'linha'; code: string };

export interface ParsedAcquirerFile {
  acquirerDocument: string;
  contentSha256: string;
  sizeBytes: number;
  lines: ParsedAcquirerLine[];
}

const FILE_NAME = /^[A-Za-z0-9._ -]{1,200}$/u;
const MERCHANT = /^[0-9A-Za-z][0-9A-Za-z-]{0,39}$/u;
const NSU = /^[0-9A-Za-z]{1,20}$/u;
const AUTHORIZATION = /^[0-9A-Za-z]{1,12}$/u;
const BRAND = /^[A-Z][A-Z0-9 ]{0,29}$/u;
const MONEY = /^([0-9]{1,12})\.([0-9]{2})$/u;
const SMALL_INT = /^[0-9]{1,2}$/u;
const LAST4 = /^[0-9]{4}$/u;
/** Aspas (o layout não usa), caractere de controle (C0 menos tab/quebra, DEL, C1) ou separador de linha Unicode. */
function hasForbiddenCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x22 || (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}
const FORMULA_START = /^[=+\-@]/u;

/** Algo no texto parece número de cartão (corrido ou formatado) ou é uma sequência longa de dígitos? */
export function looksLikeCardData(text: string): boolean {
  return LONG_DIGIT_RUN.test(text) || containsCardNumber(text);
}

/** "1234.56" → 123456 (centavos, por texto; nunca `Number` de reais). `null` = fora do formato. */
export function moneyTextToCents(text: string): number | null {
  const match = MONEY.exec(text);
  if (!match) return null;
  const cents = BigInt(match[1]!) * 100n + BigInt(match[2]!);
  return cents <= MAX_CENTS ? Number(cents) : null;
}

function fail(code: 'CARD_FILE_INVALID' | 'CARD_FILE_TOO_LARGE', problems: AcquirerFileProblem[]): never {
  throw new CardReconError(code, undefined, { errors: problems.slice(0, MAX_LISTED_ERRORS), total: problems.length });
}

function cardFound(line: number, column: AcquirerFileProblem['column']): never {
  // Nunca o valor: só onde está.
  throw new CardReconError('CARD_FILE_CONTAINS_CARD_NUMBER', undefined, { line, column });
}

/** Confere só o nome (antes de ler o conteúdo). */
export function assertAcquirerFileName(fileName: string): string {
  const name = typeof fileName === 'string' ? fileName.trim() : '';
  if (name !== '' && looksLikeCardData(name)) cardFound(0, 'arquivo');
  if (!FILE_NAME.test(name)) fail('CARD_FILE_INVALID', [{ line: 0, column: 'arquivo', code: 'NOME_INVALIDO' }]);
  return name;
}

export function parseAcquirerFile(input: { fileName: string; bytes: Uint8Array }): ParsedAcquirerFile {
  assertAcquirerFileName(input.fileName);
  const bytes = input.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) fail('CARD_FILE_INVALID', [{ line: 0, column: 'arquivo', code: 'ARQUIVO_VAZIO' }]);
  if (bytes.byteLength > ACQUIRER_FILE_MAX_BYTES) fail('CARD_FILE_TOO_LARGE', [{ line: 0, column: 'arquivo', code: 'ACIMA_DE_5_MIB' }]);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    fail('CARD_FILE_INVALID', [{ line: 0, column: 'arquivo', code: 'UTF8_INVALIDO' }]);
  }
  const contentSha256 = createHash('sha256').update(bytes).digest('hex');
  const rows = text.split(/\r?\n/u);
  if (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  if (rows.length - 1 > ACQUIRER_FILE_MAX_LINES) fail('CARD_FILE_TOO_LARGE', [{ line: 0, column: 'arquivo', code: 'ACIMA_DE_50000_LINHAS' }]);

  // 1ª passada: número de cartão em QUALQUER lugar (antes do formato: um campo fora do formato também é procurado).
  for (const [index, row] of rows.entries()) {
    const line = index + 1;
    // A regra do banco (NSU de 13+ dígitos que não é cartão passa, como na D4); o nome do arquivo recusa também a sequência longa.
    for (const [position, field] of row.split(';').entries()) {
      if (containsCardNumber(field)) cardFound(line, ACQUIRER_FILE_HEADER[position] ?? 'linha');
    }
    if (containsCardNumber(row)) cardFound(line, 'linha');
  }

  if (rows.length < 2) fail('CARD_FILE_INVALID', [{ line: 1, column: 'arquivo', code: 'SEM_LINHAS' }]);
  if (rows[0] !== ACQUIRER_FILE_HEADER.join(';')) fail('CARD_FILE_INVALID', [{ line: 1, column: 'linha', code: 'CABECALHO_DIFERENTE' }]);

  const problems: AcquirerFileProblem[] = [];
  const lines: ParsedAcquirerLine[] = [];
  const seen = new Set<string>();
  let acquirer: string | null = null;
  for (let index = 1; index < rows.length; index += 1) {
    const line = index + 1;
    const row = rows[index]!;
    const problem = (column: AcquirerFileProblem['column'], code: string) => problems.push({ line, column, code });
    // Tab e CR soltos dentro da linha também não entram (o fim de linha CRLF já saiu no split).
    if (hasForbiddenCharacter(row) || /[\t\r]/u.test(row)) {
      problem('linha', 'CARACTERE_PROIBIDO');
      continue;
    }
    const fields = row.split(';');
    if (fields.length !== ACQUIRER_FILE_HEADER.length) {
      problem('linha', 'QUANTIDADE_DE_COLUNAS');
      continue;
    }
    const value = (column: AcquirerColumn) => fields[ACQUIRER_FILE_HEADER.indexOf(column)]!;
    let lineOk = true;
    const bad = (column: AcquirerColumn, code: string) => {
      problem(column, code);
      lineOk = false;
    };
    for (const column of ACQUIRER_FILE_HEADER) if (FORMULA_START.test(value(column))) bad(column, 'FORMULA');
    if (!lineOk) continue;

    const kind = value('tipo') as AcquirerLineKind;
    if (!(ACQUIRER_LINE_KINDS as readonly string[]).includes(kind)) bad('tipo', 'TIPO_DESCONHECIDO');
    const document = normalizeCnpj(value('adquirente_cnpj'));
    if (document === null || document !== value('adquirente_cnpj')) bad('adquirente_cnpj', 'CNPJ_INVALIDO');
    else if (acquirer === null) acquirer = document;
    else if (acquirer !== document) bad('adquirente_cnpj', 'MAIS_DE_UM_ADQUIRENTE');
    if (!MERCHANT.test(value('estabelecimento'))) bad('estabelecimento', 'FORMATO');
    if (!isValidIsoDate(value('data_venda'))) bad('data_venda', 'DATA_INVALIDA');
    if (!NSU.test(value('nsu'))) bad('nsu', 'FORMATO');
    if (!AUTHORIZATION.test(value('autorizacao'))) bad('autorizacao', 'FORMATO');
    if (!BRAND.test(value('bandeira')) || LONG_DIGIT_RUN.test(value('bandeira'))) bad('bandeira', 'FORMATO');
    const method = value('forma') as CardMethod;
    if (method !== 'debito' && method !== 'credito') bad('forma', 'FORMA_DESCONHECIDA');
    const number = SMALL_INT.test(value('parcela')) ? Number(value('parcela')) : NaN;
    const total = SMALL_INT.test(value('total_parcelas')) ? Number(value('total_parcelas')) : NaN;
    if (!(total >= 1 && total <= 12)) bad('total_parcelas', 'FORA_DE_1_A_12');
    else if (!(number >= 1 && number <= total)) bad('parcela', 'FORA_DO_TOTAL');
    else if (method === 'debito' && total !== 1) bad('total_parcelas', 'DEBITO_PARCELADO');
    const money = (column: AcquirerColumn) => {
      const cents = moneyTextToCents(value(column));
      if (cents === null) bad(column, 'VALOR_FORA_DO_FORMATO');
      return cents;
    };
    const gross = money('valor_bruto');
    const mdr = money('taxa_mdr');
    const advance = money('taxa_antecipacao');
    const net = money('valor_liquido');
    if (gross !== null && gross <= 0) bad('valor_bruto', 'VALOR_ZERO');
    if (gross !== null && mdr !== null && advance !== null && net !== null && BigInt(gross) - BigInt(mdr) - BigInt(advance) !== BigInt(net)) {
      bad('valor_liquido', 'LIQUIDO_DIFERENTE_DE_BRUTO_MENOS_TAXAS');
    }
    const expected = value('data_prevista');
    const paid = value('data_pagamento');
    if (expected !== '' && !isValidIsoDate(expected)) bad('data_prevista', 'DATA_INVALIDA');
    if (paid !== '' && !isValidIsoDate(paid)) bad('data_pagamento', 'DATA_INVALIDA');
    if (kind === 'venda' && (expected === '' || paid !== '')) bad('data_pagamento', 'VENDA_SEM_PREVISAO_OU_JA_PAGA');
    if (kind === 'liquidacao' && paid === '') bad('data_pagamento', 'LIQUIDACAO_SEM_DATA_DE_PAGAMENTO');
    const last4 = value('cartao_final');
    if (last4 !== '' && !LAST4.test(last4)) bad('cartao_final', 'SO_4_DIGITOS');
    if (!lineOk) continue;

    const key = `${kind}|${value('nsu').toUpperCase()}|${value('autorizacao').toUpperCase()}|${number}`;
    if (seen.has(key)) {
      problem('linha', 'LINHA_REPETIDA');
      continue;
    }
    seen.add(key);
    lines.push({
      lineNumber: line, kind, acquirerDocument: document!, merchantCode: value('estabelecimento'), saleDate: value('data_venda'),
      nsu: value('nsu').toUpperCase(), authorizationCode: value('autorizacao').toUpperCase(), brand: value('bandeira'), method, installmentNumber: number,
      installmentsTotal: total, grossCents: gross!, mdrFeeCents: mdr!, advanceFeeCents: advance!, netCents: net!,
      expectedDate: expected === '' ? null : expected, paidDate: paid === '' ? null : paid, cardLast4: last4 === '' ? null : last4,
    });
  }
  if (problems.length > 0) fail('CARD_FILE_INVALID', problems);
  return { acquirerDocument: acquirer!, contentSha256, sizeBytes: bytes.byteLength, lines };
}
