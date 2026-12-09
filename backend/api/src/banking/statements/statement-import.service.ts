import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { OfxParseError, parseOfx, replaceControlChars, STATEMENT_DESCRIPTION_MAX } from '../../../../shared/src/ofx.js';
import { isValidIsoDate } from '../../../../shared/src/recurrence.js';

import { CsvStatementError, parseCsvStatement } from './csv-statement.js';
import { isStatementUuid, statementSearchNormalize } from './statements.repository.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { ParsedStatement, ParsedStatementLine } from '../../../../shared/src/ofx.js';
import type { CsvStatementMapping } from './csv-statement.js';
import type { NewBankTransaction, StatementBankAccount, StatementScope, StatementsRepository, TwinCandidate } from './statements.repository.js';

/**
 * F3-D1: importação de extrato sem duplicar (risco 1 do plano: "baixa em dobro do mesmo dinheiro").
 *
 * 1. O mesmo arquivo (sha256 dos bytes) na mesma conta é a mesma importação: `reused: true`, nada
 *    novo, sem auditoria nem gancho. O id da importação sai do HKDF (inquilino, empresa, conta, sha256).
 * 2. Cada lançamento tem uma chave de repetição (`statementDedupeKeys`): com FITID, o FITID e o valor;
 *    sem FITID, sha256(data|valor|descrição normalizada|n), n = ordem entre linhas iguais no mesmo
 *    arquivo. Arquivo do mesmo período com uma linha a mais cria só a linha nova. O id do lançamento
 *    sai do HKDF (inquilino, empresa, conta, chave) e o UNIQUE do banco vale sob concorrência.
 * 3. Uma importação por conta de cada vez (trava da conta na transação): duas importações
 *    simultâneas do mesmo arquivo → uma cria, a outra é reaproveitada.
 * 4. Conta do arquivo diferente da escolhida é AVISO (`accountMismatch`), não erro.
 * 5. Auditoria `bank.statement_imported` na MESMA transação (sem descrição dos lançamentos); se
 *    falhar, nada fica. Depois, o gancho `onNewTransactions(tx, scope, ids)` com os ids novos (a D4
 *    liga a conciliação automática: `reconciliationStatementHooks`, banking/reconciliation).
 * 6. Lançamento de valor zero (informativo) é pulado e contado em `skippedZeroLines`.
 * 7. Extrato em PDF fica para a F7 (leitura de documentos): 415 com a próxima ação.
 * 8. F3-D3 (achado Codex da onda 2): a mesma transação pode vir do arquivo E do Open Finance. Na mesma
 *    conta, data e valor: se o FITID do arquivo é o id do provedor, é a MESMA linha (a segunda não é
 *    gravada e conta como repetida); senão a segunda é gravada como PROVÁVEL DUPLICATA (`duplicateOf`
 *    aponta a irmã livre mais antiga; uma irmã por linha) e a conciliação (D4) decide — nunca baixa
 *    as duas. Vale nos dois sentidos (arquivo depois do provedor e provedor depois do arquivo).
 */
export const STATEMENT_LIMITS = Object.freeze({
  /** Arquivo de até 5 MB. */
  maxFileBytes: 5 * 1024 * 1024,
  /** Lançamentos por arquivo ou por lote do provedor. */
  maxLines: 20_000,
});

export const STATEMENT_PDF_MESSAGE = "Envie o arquivo OFX (no internet banking, 'exportar extrato' em OFX ou Money). A leitura de PDF chega com a leitura de documentos.";

export type StatementErrorCode =
  | 'STATEMENT_PDF_NOT_SUPPORTED'
  | 'STATEMENT_FORMAT_UNKNOWN'
  | 'STATEMENT_FILE_REQUIRED'
  | 'STATEMENT_FILE_TOO_LARGE'
  | 'STATEMENT_MULTIPART_REQUIRED'
  | 'STATEMENT_CSV_MAPPING_REQUIRED'
  | 'CSV_MAPPING_INVALID'
  | 'CSV_INVALID'
  | 'OFX_INVALID'
  | 'STATEMENT_EMPTY'
  | 'STATEMENT_TOO_MANY_LINES'
  | 'STATEMENT_PROVIDER_LINE_INVALID'
  | 'STATEMENT_BANK_ACCOUNT_INACTIVE'
  | 'STATEMENT_CONCURRENT_IMPORT'
  | 'FINANCE_BANK_ACCOUNT_NOT_FOUND';

const ERRORS: Record<StatementErrorCode, { status: number; message: string }> = {
  STATEMENT_PDF_NOT_SUPPORTED: { status: 415, message: STATEMENT_PDF_MESSAGE },
  STATEMENT_FORMAT_UNKNOWN: { status: 415, message: 'Formato de extrato não reconhecido. Envie o arquivo OFX (ou um CSV com o mapeamento das colunas).' },
  STATEMENT_FILE_REQUIRED: { status: 422, message: 'Escolha o arquivo do extrato (OFX ou CSV) e envie de novo.' },
  STATEMENT_FILE_TOO_LARGE: { status: 413, message: 'O arquivo passa de 5 MB. Exporte um período menor (um mês, por exemplo) e envie de novo.' },
  STATEMENT_MULTIPART_REQUIRED: { status: 400, message: 'Envie o extrato como formulário (multipart/form-data) com o campo file.' },
  STATEMENT_CSV_MAPPING_REQUIRED: { status: 422, message: 'Para CSV, diga quais colunas são a data, a descrição e o valor (ou débito e crédito).' },
  CSV_MAPPING_INVALID: { status: 422, message: 'O mapeamento das colunas não bate com o arquivo. Confira as colunas escolhidas.' },
  CSV_INVALID: { status: 422, message: 'O CSV tem uma linha que não deu para ler. Confira a linha indicada.' },
  OFX_INVALID: { status: 422, message: 'O arquivo OFX tem uma parte que não deu para ler. Exporte o extrato de novo e tente outra vez.' },
  STATEMENT_EMPTY: { status: 422, message: 'O extrato não tem lançamentos nem período. Confira se exportou o período certo.' },
  STATEMENT_TOO_MANY_LINES: { status: 422, message: `O extrato passa de ${STATEMENT_LIMITS.maxLines} lançamentos. Exporte um período menor.` },
  STATEMENT_PROVIDER_LINE_INVALID: { status: 422, message: 'O provedor mandou um lançamento sem identificador, data ou valor válido.' },
  STATEMENT_BANK_ACCOUNT_INACTIVE: { status: 409, message: 'Esta conta está desativada. Reative a conta antes de importar o extrato.' },
  STATEMENT_CONCURRENT_IMPORT: { status: 409, message: 'Outro extrato desta conta foi importado ao mesmo tempo. Tente de novo.' },
  FINANCE_BANK_ACCOUNT_NOT_FOUND: { status: 404, message: 'Conta não encontrada nesta empresa. Atualize a lista e tente de novo.' },
};

export class StatementError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: StatementErrorCode, message?: string, readonly details: Record<string, unknown> = {}) {
    super(message ?? ERRORS[code].message);
    this.name = 'StatementError';
    this.statusCode = ERRORS[code].status;
  }
}

/** Quem importa: o id para a autoria e a gravação da auditoria na transação da importação. */
export interface StatementActor<Tx = unknown> {
  actorId: string;
  audit: (event: AuditEvent, tx: Tx) => Promise<void>;
}

export interface StatementImportInput {
  bankAccountId: string;
  fileName: string;
  content: Buffer;
  format: 'ofx' | 'csv';
  csvMapping?: CsvStatementMapping | undefined;
}

export interface StatementImportResult {
  importId: string;
  totalLines: number;
  newLines: number;
  duplicateLines: number;
  reused: boolean;
  /** Conta do arquivo diferente da escolhida: aviso, não erro. */
  accountMismatch: boolean;
  /** Lançamentos de valor zero (informativos) que não entraram. */
  skippedZeroLines: number;
  /** F3-D3: novas que têm irmã do Open Finance (mesma data e valor) — prováveis duplicatas. */
  probableDuplicateLines: number;
}

export type ProviderStatementLine = ParsedStatementLine & { providerTxId: string };

export interface StatementHooks<Tx = unknown> {
  /**
   * Depois de inserir (na mesma transação), com os ids NOVOS. F3-D4: a conciliação automática entra por
   * `reconciliationStatementHooks(service)` (banking/reconciliation) — cada linha num ponto de salvamento,
   * então uma linha que não concilia não desfaz a importação.
   */
  onNewTransactions?: (tx: Tx, scope: StatementScope, ids: readonly string[]) => Promise<void>;
}

const IMPORT_ID_INFO = 'dz23:f3:statement-import:v1';
const TRANSACTION_ID_INFO = 'dz23:f3:bank-transaction:v1';
const PROVIDER_AUTHOR = 'sistema:open-finance';
const PROVIDER_BALANCE_ID_INFO = 'dz23:fin-statement-import:open-finance-balance:v1';

export class StatementImportService<Tx = unknown> {
  constructor(private readonly repository: StatementsRepository<Tx>, private readonly hooks: StatementHooks<Tx> = {}) {}

  async importFile(tx: Tx, actor: StatementActor<Tx>, scope: StatementScope, input: StatementImportInput): Promise<StatementImportResult> {
    const account = await this.requireAccount(tx, scope, input.bankAccountId);
    if (!Buffer.isBuffer(input.content) || input.content.length === 0) throw new StatementError('STATEMENT_FILE_REQUIRED');
    if (input.content.length > STATEMENT_LIMITS.maxFileBytes) throw new StatementError('STATEMENT_FILE_TOO_LARGE');
    if (isPdfContent(input.content)) throw new StatementError('STATEMENT_PDF_NOT_SUPPORTED');
    const parsed = parseStatement(input);
    const lines = parsed.lines.filter((line) => line.amountCents !== 0);
    const skippedZeroLines = parsed.lines.length - lines.length;
    if (lines.length > STATEMENT_LIMITS.maxLines) throw new StatementError('STATEMENT_TOO_MANY_LINES');
    const accountMismatch = isAccountMismatch(account, parsed);
    const fileSha256 = createHash('sha256').update(input.content).digest('hex');

    await this.repository.lockBankAccount(tx, scope, account.id);
    const existing = await this.repository.findImportByFile(tx, scope, account.id, fileSha256);
    if (existing) {
      return { importId: existing.id, totalLines: existing.totalLines, newLines: 0, duplicateLines: existing.totalLines, reused: true, accountMismatch, skippedZeroLines, probableDuplicateLines: 0 };
    }

    const period = statementPeriod(parsed, lines);
    if (!period) throw new StatementError('STATEMENT_EMPTY');
    const keys = statementDedupeKeys(lines);
    const known = await this.repository.existingDedupeKeys(tx, scope, account.id, keys);
    const importId = deterministicUuid(IMPORT_ID_INFO, [scope.tenantId, scope.companyId, account.id, fileSha256]);
    const fresh: NewBankTransaction[] = [];
    const twins = new TwinMatcher(await this.repository.twinCandidates(tx, scope, account.id, 'provider', lines.map((line) => line.postedOn)));
    lines.forEach((line, index) => {
      const dedupeKey = keys[index]!;
      if (known.has(dedupeKey)) return;
      const twin = twins.match(line.postedOn, line.amountCents, line.fitid?.trim() || null, 'providerTxId');
      if (twin.same) return;
      fresh.push(newTransaction(scope, account.id, line, dedupeKey, { importId, connectionId: null, providerTxId: null, createdBy: actor.actorId, duplicateOf: twin.duplicateOf }));
    });
    const probableDuplicateLines = fresh.filter((row) => row.duplicateOf !== null).length;
    const duplicateLines = lines.length - fresh.length;
    await this.repository.insertImport(tx, scope, {
      id: importId,
      bankAccountId: account.id,
      source: input.format,
      fileName: cleanFileName(input.fileName),
      fileSha256,
      periodFrom: period.from,
      periodTo: period.to,
      totalLines: lines.length,
      newLines: fresh.length,
      duplicateLines,
      statementBalanceCents: parsed.ledgerBalanceCents === null ? null : parsed.ledgerBalanceCents,
      statementBalanceOn: parsed.ledgerBalanceCents === null ? null : (parsed.ledgerBalanceOn ?? period.to),
      createdBy: actor.actorId,
    });
    const inserted = await this.repository.insertTransactions(tx, scope, fresh);
    // Com a conta travada isto não acontece; se acontecer, desfaz (nunca conta errado).
    if (inserted.length !== fresh.length) throw new StatementError('STATEMENT_CONCURRENT_IMPORT');

    await actor.audit({
      action: 'bank.statement_imported',
      resource: 'reconciliation',
      recordId: importId,
      summary: `Extrato ${input.format.toUpperCase()} importado: ${fresh.length} lançamento(s) novo(s), ${duplicateLines} repetido(s).`,
      after: {
        bankAccountId: account.id,
        source: input.format,
        periodFrom: period.from,
        periodTo: period.to,
        totalLines: lines.length,
        newLines: fresh.length,
        duplicateLines,
        skippedZeroLines,
        accountMismatch,
        probableDuplicateLines,
      },
      scope,
    }, tx);
    if (inserted.length > 0) await this.hooks.onNewTransactions?.(tx, scope, inserted);
    return { importId, totalLines: lines.length, newLines: fresh.length, duplicateLines, reused: false, accountMismatch, skippedZeroLines, probableDuplicateLines };
  }

  /**
   * Linhas do Open Finance (D3): a chave é o id do provedor (`provider:<id>`), sem importação de
   * arquivo; repetição (no lote ou já gravada) não duplica. Quem chama (sincronização) audita.
   */
  async insertProviderLines(
    tx: Tx,
    scope: StatementScope,
    input: { bankAccountId: string; connectionId: string; lines: readonly ProviderStatementLine[] },
  ): Promise<{ inserted: number; duplicates: number; probableDuplicates: number }> {
    const account = await this.requireAccount(tx, scope, input.bankAccountId);
    if (!isStatementUuid(input.connectionId)) throw new StatementError('STATEMENT_PROVIDER_LINE_INVALID', 'Conexão do Open Finance inválida.');
    if (input.lines.length > STATEMENT_LIMITS.maxLines) throw new StatementError('STATEMENT_TOO_MANY_LINES');
    for (const line of input.lines) {
      if (typeof line.providerTxId !== 'string' || line.providerTxId.trim() === '' || line.providerTxId.length > 255
        || !isValidIsoDate(line.postedOn) || !Number.isSafeInteger(line.amountCents)) {
        throw new StatementError('STATEMENT_PROVIDER_LINE_INVALID');
      }
    }
    const lines = input.lines.filter((line) => line.amountCents !== 0);
    await this.repository.lockBankAccount(tx, scope, account.id);
    const unique = new Map<string, ProviderStatementLine>();
    for (const line of lines) {
      const key = `provider:${line.providerTxId.trim()}`;
      if (!unique.has(key)) unique.set(key, line);
    }
    const known = await this.repository.existingDedupeKeys(tx, scope, account.id, [...unique.keys()]);
    const pending = [...unique].filter(([key]) => !known.has(key));
    const twins = new TwinMatcher(await this.repository.twinCandidates(tx, scope, account.id, 'file', pending.map(([, line]) => line.postedOn)));
    const fresh: NewBankTransaction[] = [];
    for (const [key, line] of pending) {
      const providerTxId = line.providerTxId.trim();
      const twin = twins.match(line.postedOn, line.amountCents, providerTxId, 'fitid');
      if (twin.same) continue;
      fresh.push(newTransaction(scope, account.id, line, key, {
        importId: null, connectionId: input.connectionId, providerTxId, createdBy: PROVIDER_AUTHOR, duplicateOf: twin.duplicateOf,
      }));
    }
    const inserted = await this.repository.insertTransactions(tx, scope, fresh);
    if (inserted.length > 0) await this.hooks.onNewTransactions?.(tx, scope, inserted);
    const insertedIds = new Set(inserted);
    const probableDuplicates = fresh.filter((row) => row.duplicateOf !== null && insertedIds.has(row.id)).length;
    return { inserted: inserted.length, duplicates: lines.length - inserted.length, probableDuplicates };
  }

  /**
   * F3-FIX4 (D5): o saldo que o Open Finance informa para a conta (a sincronização da D3 lia e descartava) vira
   * uma "importação" `open_finance` sem linhas, com `statement_balance_cents/_on` — o resumo da conciliação (D5)
   * já lê o saldo mais recente dali. Valor fora do intervalo seguro ou data inválida → nada gravado.
   *
   * F3-FIX7b (2): o id NÃO depende mais do instante (`at`): o provedor que não manda o carimbo do saldo fazia cada
   * sincronização gravar outra linha do mesmo saldo. Agora, com a conta travada: se o último saldo gravado da conta
   * é o mesmo (dia e valor), nada é gravado; senão o id sai da conta, conexão, dia, valor e do id do saldo anterior
   * (encadeado): repetir a mesma sincronização dá o mesmo id (idempotente) e voltar a um valor anterior (A→B→A)
   * grava de novo, como deve (o mais recente vale).
   */
  async recordProviderBalance(tx: Tx, scope: StatementScope, input: { bankAccountId: string; connectionId: string; balanceCents: number; balanceOn: string; at: string }): Promise<boolean> {
    if (!Number.isSafeInteger(input.balanceCents) || !isValidIsoDate(input.balanceOn) || !isStatementUuid(input.connectionId)) return false;
    const account = await this.requireAccount(tx, scope, input.bankAccountId);
    await this.repository.lockBankAccount(tx, scope, account.id);
    const latest = await this.repository.latestProviderBalance(tx, scope, account.id);
    if (latest && latest.cents === input.balanceCents && latest.on === input.balanceOn) return false;
    const id = deterministicUuid(PROVIDER_BALANCE_ID_INFO, [scope.tenantId, scope.companyId, account.id, input.connectionId.toLowerCase(), input.balanceOn,
      String(input.balanceCents), latest?.id ?? 'primeiro']);
    if (await this.repository.hasImport(tx, scope, id)) return false;
    await this.repository.insertImport(tx, scope, {
      id,
      bankAccountId: account.id, source: 'open_finance', fileName: null, fileSha256: null,
      periodFrom: input.balanceOn, periodTo: input.balanceOn, totalLines: 0, newLines: 0, duplicateLines: 0,
      statementBalanceCents: input.balanceCents, statementBalanceOn: input.balanceOn, createdBy: PROVIDER_AUTHOR,
    });
    return true;
  }

  private async requireAccount(tx: Tx, scope: StatementScope, bankAccountId: string): Promise<StatementBankAccount> {
    const account = isStatementUuid(bankAccountId) ? await this.repository.findBankAccount(tx, scope, bankAccountId) : null;
    if (!account) throw new StatementError('FINANCE_BANK_ACCOUNT_NOT_FOUND');
    if (!account.active) throw new StatementError('STATEMENT_BANK_ACCOUNT_INACTIVE');
    return account;
  }
}

/**
 * F3-D3: casa uma linha nova com as da OUTRA origem na mesma data e valor. Identificador igual (FITID
 * do arquivo = id do provedor) → a mesma transação (`same`), mesmo que a irmã já tenha par. Senão, a
 * irmã LIVRE mais antiga vira `duplicateOf` (e sai da lista: uma irmã por linha).
 */
class TwinMatcher {
  private readonly used = new Set<string>();

  constructor(private readonly candidates: readonly TwinCandidate[]) {}

  match(postedOn: string, amountCents: number, identifier: string | null, field: 'fitid' | 'providerTxId'): { same: boolean; duplicateOf: string | null } {
    const sameDay = this.candidates.filter((candidate) => candidate.postedOn === postedOn && candidate.amountCents === amountCents);
    if (identifier !== null && sameDay.some((candidate) => candidate[field]?.trim() === identifier)) return { same: true, duplicateOf: null };
    const sister = sameDay.find((candidate) => candidate.free && !this.used.has(candidate.id));
    if (!sister) return { same: false, duplicateOf: null };
    this.used.add(sister.id);
    return { same: false, duplicateOf: sister.id };
  }
}

/**
 * Chave de repetição de cada linha, na ordem do arquivo. NÃO mude a fórmula: as chaves já gravadas
 * deixariam de bater e o mesmo extrato entraria de novo.
 *   - com FITID: `fitid:<FITID>|<centavos>` (FITID repetido no arquivo para valores diferentes não
 *     some com nenhum; o MESMO FITID e valor repetido no arquivo ganha `|n` a partir do 2º);
 *   - sem FITID: `hash:` + sha256(`<data>|<centavos>|<descrição normalizada>|<n>`), n = ordem (1, 2…)
 *     entre linhas iguais no mesmo arquivo.
 */
export function statementDedupeKeys(lines: readonly ParsedStatementLine[]): string[] {
  const seen = new Map<string, number>();
  return lines.map((line) => {
    const fitid = line.fitid?.trim();
    const base = fitid ? `fitid:${fitid}|${line.amountCents}` : `${line.postedOn}|${line.amountCents}|${statementSearchNormalize(line.description)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    if (fitid) return n === 1 ? base : `${base}|${n}`;
    return `hash:${createHash('sha256').update(`${base}|${n}`).digest('hex')}`;
  });
}

/** PDF pelo conteúdo (`%PDF-` no começo, depois de espaços/BOM). */
export function isPdfContent(content: Buffer): boolean {
  const start = content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? 3 : 0;
  const head = content.subarray(start, start + 1024).toString('latin1').trimStart();
  return head.startsWith('%PDF-');
}

function parseStatement(input: StatementImportInput): ParsedStatement {
  try {
    if (input.format === 'ofx') return parseOfx(input.content);
    if (input.format === 'csv') {
      if (!input.csvMapping) throw new StatementError('STATEMENT_CSV_MAPPING_REQUIRED');
      return parseCsvStatement(input.content, input.csvMapping);
    }
  } catch (error) {
    if (error instanceof OfxParseError || error instanceof CsvStatementError) {
      throw new StatementError(error.code, error.message, error.line === null ? {} : { line: error.line });
    }
    throw error;
  }
  throw new StatementError('STATEMENT_FORMAT_UNKNOWN');
}

function statementPeriod(parsed: ParsedStatement, lines: readonly ParsedStatementLine[]): { from: string; to: string } | null {
  const dates = [parsed.from, parsed.to, ...lines.map((line) => line.postedOn)].filter((value): value is string => value !== null).sort();
  if (dates.length === 0) return null;
  return { from: dates[0]!, to: dates.at(-1)! };
}

function digits(value: string | null): string {
  return (value ?? '').replace(/\D/gu, '').replace(/^0+/u, '');
}

/** Banco diferente, ou número de conta diferente (ignora máscara, zeros à esquerda e o dígito no fim). */
function isAccountMismatch(account: StatementBankAccount, parsed: ParsedStatement): boolean {
  if (parsed.bankCode && account.bankCode && parsed.bankCode !== account.bankCode) return true;
  const fromFile = digits(parsed.accountNumber);
  const registered = digits(account.accountNumber);
  if (fromFile && registered && !(fromFile === registered || fromFile.startsWith(registered) || registered.startsWith(fromFile))) return true;
  return false;
}

function cleanFileName(value: string): string {
  const base = (value ?? '').split(/[\\/]/u).at(-1) ?? '';
  const clean = replaceControlChars(base, '').trim().slice(0, 255);
  return clean === '' ? 'extrato' : clean;
}

function cleanLineText(value: string | null, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = replaceControlChars(String(value), ' ').replace(/\s+/gu, ' ').trim();
  return text === '' ? null : text.slice(0, max);
}

function newTransaction(
  scope: StatementScope,
  bankAccountId: string,
  line: ParsedStatementLine,
  dedupeKey: string,
  origin: { importId: string | null; connectionId: string | null; providerTxId: string | null; createdBy: string; duplicateOf?: string | null },
): NewBankTransaction {
  return {
    id: deterministicUuid(TRANSACTION_ID_INFO, [scope.tenantId, scope.companyId, bankAccountId, dedupeKey]),
    bankAccountId,
    importId: origin.importId,
    connectionId: origin.connectionId,
    postedOn: line.postedOn,
    amountCents: line.amountCents,
    description: cleanLineText(line.description, STATEMENT_DESCRIPTION_MAX) ?? 'Lançamento sem descrição',
    counterpartyName: cleanLineText(line.counterpartyName, 200),
    counterpartyDocument: cleanLineText(line.counterpartyDocument, 40),
    fitid: cleanLineText(line.fitid, 255),
    checkNumber: cleanLineText(line.checkNumber, 40),
    providerTxId: origin.providerTxId,
    dedupeKey,
    balanceAfterCents: null,
    duplicateOf: origin.duplicateOf ?? null,
    createdBy: origin.createdBy,
  };
}
