/**
 * F3-D1: leitor de extrato OFX próprio (sem biblioteca), para 1.x (SGML, cabeçalho em texto) e 2.x
 * (XML). Só lê o extrato de UMA conta corrente (STMTRS) ou de cartão (CCSTMTRS): conta, período,
 * lançamentos (STMTTRN) e saldo (LEDGERBAL). Função pura: não grava nada, não acessa a rede.
 *
 * Texto: o cabeçalho diz a codificação (CHARSET 1252, ISO-8859-1 ou UTF-8; no 2.x o `encoding` do
 * `<?xml`). Banco que declara 1252 mas manda UTF-8 é comum: se os bytes forem UTF-8 válido com
 * acento, lê como UTF-8; se declararem UTF-8 e não forem, lê como Windows-1252.
 *
 * Valor (TRNAMT, BALAMT): vírgula ou ponto decimal ("-1.234,56", "-1234.56", "+300.00"), pelo
 * `toCents` de money.ts; mais de 2 casas → erro (nunca arredonda em silêncio).
 *
 * Data (DTPOSTED, DTSTART, DTEND, DTASOF): `AAAAMMDD[HHMMSS[.XXX]][[±H[.MM]][:TZ]]` vira a data do dia
 * em Brasília. Com hora e fuso, converte o instante ("20261203020000[0:GMT]" → 02/12, 23h em
 * Brasília); sem fuso, ou com hora 00:00:00 (muitos bancos usam meia-noite para "só a data"), vale a
 * data escrita.
 *
 * Erro: `OfxParseError('OFX_INVALID', linha, mensagem)` com a linha (1 = primeira) do problema.
 */
import { MoneyError, toCents } from './money.js';

export interface ParsedStatementLine {
  postedOn: string;
  amountCents: number;
  description: string;
  fitid: string | null;
  counterpartyName: string | null;
  counterpartyDocument: string | null;
  checkNumber: string | null;
}

export interface ParsedStatement {
  bankCode: string | null;
  branch: string | null;
  accountNumber: string | null;
  from: string | null;
  to: string | null;
  ledgerBalanceCents: number | null;
  /** Data do saldo do extrato (DTASOF); `null` quando o arquivo não traz saldo. */
  ledgerBalanceOn: string | null;
  lines: ParsedStatementLine[];
}

export type OfxParseErrorCode = 'OFX_INVALID';

export class OfxParseError extends Error {
  constructor(readonly code: OfxParseErrorCode, readonly line: number | null, message: string) {
    super(message);
    this.name = 'OfxParseError';
  }
}

/** Tamanho máximo do texto de um lançamento (o banco guarda até 500 caracteres). */
export const STATEMENT_DESCRIPTION_MAX = 500;
const NAME_MAX = 200;
const FITID_MAX = 255;
const CHECK_MAX = 40;

interface OfxNode {
  name: string;
  line: number;
  value: string | null;
  children: OfxNode[];
}

const SAO_PAULO_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });

export function parseOfx(content: Buffer): ParsedStatement {
  if (!Buffer.isBuffer(content)) throw new OfxParseError('OFX_INVALID', null, 'Arquivo OFX ilegível.');
  const text = decodeOfx(content);
  const start = text.search(/<OFX>/iu);
  if (start < 0) throw new OfxParseError('OFX_INVALID', 1, 'Este arquivo não é um extrato OFX (falta a marca <OFX>). Exporte o extrato em OFX no internet banking.');
  const root = buildTree(text, start);

  const statements = findAll(root, (node) => node.name === 'STMTRS' || node.name === 'CCSTMTRS');
  if (statements.length === 0) throw new OfxParseError('OFX_INVALID', root.line, 'O arquivo OFX não traz extrato de conta (STMTRS).');
  if (statements.length > 1) throw new OfxParseError('OFX_INVALID', statements[1]!.line, 'O arquivo traz mais de uma conta. Exporte um arquivo por conta e envie cada um na conta certa.');
  const statement = statements[0]!;

  const account = child(statement, 'BANKACCTFROM') ?? child(statement, 'CCACCTFROM');
  const list = child(statement, 'BANKTRANLIST');
  const ledger = child(statement, 'LEDGERBAL');

  const lines = (list ? list.children.filter((node) => node.name === 'STMTTRN') : []).map(readTransaction);
  const ledgerAmount = ledger ? leaf(ledger, 'BALAMT') : null;
  const ledgerDate = ledger ? leaf(ledger, 'DTASOF') : null;
  const ledgerBalanceCents = ledgerAmount ? parseAmount(ledgerAmount.value!, ledgerAmount.line, 'saldo (BALAMT)') : null;
  const ledgerBalanceOn = ledgerBalanceCents === null
    ? null
    : ledgerDate ? parseOfxDate(ledgerDate.value!, ledgerDate.line, 'data do saldo (DTASOF)') : null;
  const dtStart = list ? leaf(list, 'DTSTART') : null;
  const dtEnd = list ? leaf(list, 'DTEND') : null;

  return {
    bankCode: account ? normalizeBankCode(leaf(account, 'BANKID')?.value ?? null) : null,
    branch: account ? cleanText(leaf(account, 'BRANCHID')?.value ?? null, 20) : null,
    accountNumber: account ? cleanText(leaf(account, 'ACCTID')?.value ?? null, 30) : null,
    from: dtStart ? parseOfxDate(dtStart.value!, dtStart.line, 'início do período (DTSTART)') : null,
    to: dtEnd ? parseOfxDate(dtEnd.value!, dtEnd.line, 'fim do período (DTEND)') : null,
    ledgerBalanceCents,
    ledgerBalanceOn,
    lines,
  };
}

function readTransaction(node: OfxNode): ParsedStatementLine {
  const posted = leaf(node, 'DTPOSTED');
  if (!posted) throw new OfxParseError('OFX_INVALID', node.line, 'Lançamento sem data (DTPOSTED).');
  const amount = leaf(node, 'TRNAMT');
  if (!amount) throw new OfxParseError('OFX_INVALID', node.line, 'Lançamento sem valor (TRNAMT).');
  const name = cleanText(leaf(node, 'NAME')?.value ?? null, STATEMENT_DESCRIPTION_MAX);
  const memo = cleanText(leaf(node, 'MEMO')?.value ?? null, STATEMENT_DESCRIPTION_MAX);
  const payee = child(node, 'PAYEE');
  const payeeName = payee ? cleanText(leaf(payee, 'NAME')?.value ?? null, NAME_MAX) : null;
  const parts = [name, memo].filter((part, index, all): part is string => part !== null && all.indexOf(part) === index);
  const type = cleanText(leaf(node, 'TRNTYPE')?.value ?? null, 40);
  const description = (parts.join(' - ') || payeeName || type || 'Lançamento sem descrição').slice(0, STATEMENT_DESCRIPTION_MAX);
  return {
    postedOn: parseOfxDate(posted.value!, posted.line, 'data do lançamento (DTPOSTED)'),
    amountCents: parseAmount(amount.value!, amount.line, 'valor do lançamento (TRNAMT)'),
    description,
    fitid: cleanText(leaf(node, 'FITID')?.value ?? null, FITID_MAX),
    counterpartyName: payeeName,
    counterpartyDocument: null,
    checkNumber: cleanText(leaf(node, 'CHECKNUM')?.value ?? null, CHECK_MAX),
  };
}

// --- texto ------------------------------------------------------------------------------------------

function decodeOfx(content: Buffer): string {
  const bytes = content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? content.subarray(3) : content;
  const head = bytes.subarray(0, 1024).toString('latin1');
  const xmlEncoding = /<\?xml[^>]*encoding\s*=\s*["']([^"']+)["']/iu.exec(head)?.[1];
  const charset = /^\s*CHARSET\s*:\s*([^\s]+)/imu.exec(head)?.[1];
  const encodingLine = /^\s*ENCODING\s*:\s*([^\s]+)/imu.exec(head)?.[1];
  const declared = (xmlEncoding ?? (/utf-?8/iu.test(encodingLine ?? '') ? 'utf-8' : charset) ?? '').toLowerCase();
  const asUtf8 = tryUtf8(bytes);
  if (/utf-?8/u.test(declared)) return asUtf8 ?? new TextDecoder('windows-1252').decode(bytes);
  // Declarado 1252/8859-1 (ou nada): se for UTF-8 válido COM acento, o banco mandou UTF-8.
  if (asUtf8 !== null && /[^\p{ASCII}]/u.test(asUtf8)) return asUtf8;
  return new TextDecoder('windows-1252').decode(bytes);
}

function tryUtf8(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

// --- árvore -----------------------------------------------------------------------------------------

/**
 * Lê marcas a partir de `<OFX>`. Folha: `<NOME>valor` (1.x, sem fechamento) ou `<NOME>valor</NOME>`
 * (2.x). Agregado: `<NOME>` sem valor, até `</NOME>`. Fechamento sem abertura é ignorado (SGML
 * tolerante); agregado que não fecha fecha no fim.
 */
function buildTree(text: string, start: number): OfxNode {
  const pattern = /<(\/?)([A-Za-z0-9._]+)>([^<]*)/gu;
  pattern.lastIndex = start;
  let line = 1 + countNewlines(text, 0, start);
  let cursor = start;
  const root: OfxNode = { name: '#root', line, value: null, children: [] };
  const stack: OfxNode[] = [root];
  let match: RegExpExecArray | null;
  let pendingLeaf: OfxNode | null = null;
  while ((match = pattern.exec(text)) !== null) {
    line += countNewlines(text, cursor, match.index);
    cursor = match.index;
    const closing = match[1] === '/';
    const name = match[2]!.toUpperCase();
    const raw = match[3]!;
    if (closing) {
      if (pendingLeaf && pendingLeaf.name === name) {
        pendingLeaf = null;
      } else {
        pendingLeaf = null;
        const at = findOpen(stack, name);
        if (at > 0) stack.length = at;
      }
      continue;
    }
    const value = decodeEntities(raw).trim();
    const node: OfxNode = { name, line, value: value === '' ? null : value, children: [] };
    stack[stack.length - 1]!.children.push(node);
    // Marca vazia: agregado conhecido abre um nível; qualquer outra é folha sem valor ("<MEMO>" vazio).
    if (value === '' && AGGREGATES.has(name)) {
      pendingLeaf = null;
      stack.push(node);
    } else {
      pendingLeaf = node;
    }
  }
  return root;
}

/** Agregados do OFX que importam aqui (e os que costumam envolver o extrato). */
const AGGREGATES: ReadonlySet<string> = new Set([
  'OFX', 'SIGNONMSGSRSV1', 'SONRS', 'STATUS', 'FI', 'BANKMSGSRSV1', 'STMTTRNRS', 'STMTRS', 'BANKACCTFROM', 'BANKACCTTO',
  'BANKTRANLIST', 'STMTTRN', 'PAYEE', 'LEDGERBAL', 'AVAILBAL', 'BALLIST', 'BAL', 'CURRENCY', 'ORIGCURRENCY',
  'CREDITCARDMSGSRSV1', 'CCSTMTTRNRS', 'CCSTMTRS', 'CCACCTFROM', 'CCACCTTO', 'MKTGINFO',
]);

function findOpen(stack: readonly OfxNode[], name: string): number {
  for (let index = stack.length - 1; index > 0; index -= 1) {
    if (stack[index]!.name === name) return index;
  }
  return -1;
}

function countNewlines(text: string, from: number, to: number): number {
  let count = 0;
  for (let index = text.indexOf('\n', from); index >= 0 && index < to; index = text.indexOf('\n', index + 1)) count += 1;
  return count;
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/giu, (entity, body: string) => {
    const key = body.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos') return "'";
    if (key === 'nbsp') return ' ';
    const code = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10);
    return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function child(node: OfxNode, name: string): OfxNode | null {
  return node.children.find((candidate) => candidate.name === name) ?? null;
}

function leaf(node: OfxNode, name: string): OfxNode | null {
  const found = child(node, name);
  return found && found.value !== null ? found : null;
}

function findAll(node: OfxNode, test: (node: OfxNode) => boolean): OfxNode[] {
  const found: OfxNode[] = [];
  const visit = (current: OfxNode) => {
    for (const next of current.children) {
      if (test(next)) found.push(next);
      else visit(next);
    }
  };
  visit(node);
  return found;
}

// --- valores ----------------------------------------------------------------------------------------

function parseAmount(raw: string, line: number, label: string): number {
  const text = raw.trim().replace(/^\+/u, '');
  try {
    return toCents(text);
  } catch (error) {
    if (error instanceof MoneyError) {
      throw new OfxParseError('OFX_INVALID', line, `O ${label} "${raw.slice(0, 40)}" não é um valor em reais válido (até 2 casas decimais).`);
    }
    throw error;
  }
}

const OFX_DATE = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(?:(\d{2})(?:\.\d{1,6})?)?)?\s*(?:\[\s*([+-]?\d{1,2}(?:\.\d{1,2})?)?\s*(?::[^\]]*)?\])?$/u;

/** Data OFX → `AAAA-MM-DD` do dia em Brasília (ver o cabeçalho do arquivo). */
export function parseOfxDate(raw: string, line: number | null, label = 'data'): string {
  const match = OFX_DATE.exec(raw.trim());
  const invalid = () => new OfxParseError('OFX_INVALID', line, `A ${label} "${raw.slice(0, 40)}" não é uma data válida.`);
  if (!match) throw invalid();
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!isCalendarDate(year, month, day)) throw invalid();
  const written = `${match[1]}-${match[2]}-${match[3]}`;
  const hour = match[4] === undefined ? null : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offset = match[7];
  if (hour === null || offset === undefined) return written;
  if (hour > 23 || minute > 59 || second > 59) throw invalid();
  if (hour === 0 && minute === 0 && second === 0) return written;
  const [offsetHours, offsetFraction] = offset.split('.') as [string, string | undefined];
  const sign = offsetHours.startsWith('-') ? -1 : 1;
  const offsetMinutes = sign * (Math.abs(Number(offsetHours)) * 60 + (offsetFraction ? Number(offsetFraction.padEnd(2, '0')) * 60 / 100 : 0));
  if (!Number.isFinite(offsetMinutes) || Math.abs(offsetMinutes) > 14 * 60) throw invalid();
  const utc = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMinutes * 60_000;
  return SAO_PAULO_DATE.format(new Date(utc));
}

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2999 || month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function cleanText(value: string | null, max: number): string | null {
  if (value === null) return null;
  const text = replaceControlChars(value, ' ').replace(/\s+/gu, ' ').trim();
  return text === '' ? null : text.slice(0, max);
}

/** Troca caracteres de controle (U+0000 a U+001F e U+007F) por `replacement`. */
export function replaceControlChars(value: string, replacement: string): string {
  let result = '';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    result += code < 0x20 || code === 0x7f ? replacement : char;
  }
  return result;
}

/** "0341" → "341"; "001" → "001"; sem dígitos → null; código maior (ISPB) fica como veio. */
function normalizeBankCode(value: string | null): string | null {
  const digits = (value ?? '').replace(/\D/gu, '');
  if (digits === '') return null;
  const trimmed = digits.replace(/^0+/u, '');
  if (trimmed.length <= 3) return trimmed.padStart(3, '0');
  return digits.slice(0, 20);
}
