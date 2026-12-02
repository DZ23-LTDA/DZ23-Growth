import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { FISCAL_CODE_TYPES, isFiscalCodeType, normalizeFiscalCode } from '../../../shared/src/fiscal-codes.js';
import { todayInBrazil } from './fiscal-reference.service.js';

import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { FiscalReferenceRow } from './fiscal-reference.repository.js';

/**
 * F2-A5: leitura e carga das tabelas fiscais de referência (usado pelo script
 * `backend/scripts/importar-tabelas-fiscais.ts`, como dz23_migrator).
 *
 * Formato do diretório (o versionado fica em `backend/data/tabelas-fiscais/`):
 *   manifesto.json  { formato: 'dz23-tabelas-fiscais/1', data_referencia?, tabelas: [{ tipo, arquivo,
 *                     sha256, linhas, source, source_version, ... }] }
 *   <tipo>.csv[.gz] UTF-8, separador ;, aspas RFC 4180, cabeçalho code;description;valid_from;valid_to
 *
 * Os arquivos vêm de órgãos públicos e passam por conversão: são DADO NÃO CONFIÁVEL. Tudo é conferido
 * antes de ir ao banco (sha256, nome sem caminho, tamanho, UTF-8, cabeçalho, formato de cada código,
 * datas, chave repetida, contagem). Qualquer falha recusa o diretório inteiro.
 */
export const FISCAL_REFERENCE_MANIFEST_FORMAT = 'dz23-tabelas-fiscais/1';
export const FISCAL_REFERENCE_CSV_HEADER = ['code', 'description', 'valid_from', 'valid_to'] as const;

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_ROWS_PER_TABLE = 200_000;
const MAX_DESCRIPTION = 1000;
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,60}\.csv(\.gz)?$/u;
const INSERT_BATCH = 1000;

/** Caractere de controle (U+0000 a U+001F e U+007F): não cabe em código nem descrição. */
function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export type FiscalReferenceImportErrorCode =
  | 'FISCAL_IMPORT_MANIFEST_INVALID'
  | 'FISCAL_IMPORT_FILE_INVALID'
  | 'FISCAL_IMPORT_CHECKSUM_MISMATCH'
  | 'FISCAL_IMPORT_ROW_INVALID'
  | 'FISCAL_IMPORT_ROW_COUNT_MISMATCH';

export class FiscalReferenceImportError extends Error {
  constructor(readonly code: FiscalReferenceImportErrorCode, message: string) {
    super(message);
    this.name = 'FiscalReferenceImportError';
  }
}

export type FiscalReferenceTableFile = {
  type: FiscalCodeType;
  file: string;
  sha256: string;
  source: string;
  sourceVersion: string;
  rows: FiscalReferenceRow[];
};

export type FiscalReferenceDirectory = {
  directory: string;
  referenceDate: string | null;
  tables: FiscalReferenceTableFile[];
};

function fail(code: FiscalReferenceImportErrorCode, message: string): never {
  throw new FiscalReferenceImportError(code, message);
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function boundedText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 300 || hasControlCharacter(value)) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: campo ${field} ausente ou inválido (texto de 1 a 300 caracteres).`);
  }
  return value.trim();
}

type ManifestEntry = { type: FiscalCodeType; file: string; sha256: string; rows: number; source: string; sourceVersion: string };

function parseManifest(raw: unknown): { referenceDate: string | null; entries: ManifestEntry[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json não é um objeto JSON.');
  const manifest = raw as Record<string, unknown>;
  if (manifest.formato !== FISCAL_REFERENCE_MANIFEST_FORMAT) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: formato deve ser ${FISCAL_REFERENCE_MANIFEST_FORMAT}.`);
  }
  let referenceDate: string | null = null;
  if (manifest.data_referencia !== undefined) {
    if (typeof manifest.data_referencia !== 'string' || !isIsoDate(manifest.data_referencia)) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json: data_referencia deve ser AAAA-MM-DD.');
    }
    referenceDate = manifest.data_referencia;
  }
  const tables = manifest.tabelas;
  if (!Array.isArray(tables) || tables.length === 0 || tables.length > FISCAL_CODE_TYPES.length) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json: tabelas deve listar de 1 a 4 tabelas.');
  }
  const seen = new Set<string>();
  const entries = tables.map((item: unknown, index: number): ManifestEntry => {
    if (typeof item !== 'object' || item === null) fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tabela ${index + 1} inválida.`);
    const entry = item as Record<string, unknown>;
    if (!isFiscalCodeType(entry.tipo)) fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tipo desconhecido na tabela ${index + 1}.`);
    if (seen.has(entry.tipo)) fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tipo ${entry.tipo} repetido.`);
    seen.add(entry.tipo);
    const file = entry.arquivo;
    if (typeof file !== 'string' || !FILE_NAME.test(file) || basename(file) !== file) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: arquivo da tabela ${entry.tipo} deve ser um nome simples .csv ou .csv.gz, sem caminho.`);
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(entry.sha256)) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: sha256 da tabela ${entry.tipo} inválido.`);
    }
    if (!Number.isSafeInteger(entry.linhas) || (entry.linhas as number) < 1 || (entry.linhas as number) > MAX_ROWS_PER_TABLE) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: linhas da tabela ${entry.tipo} inválido.`);
    }
    return {
      type: entry.tipo,
      file,
      sha256: entry.sha256,
      rows: entry.linhas as number,
      source: boundedText(entry.source, `source (${entry.tipo})`),
      sourceVersion: boundedText(entry.source_version, `source_version (${entry.tipo})`),
    };
  });
  return { referenceDate, entries };
}

/**
 * CSV `;` com aspas RFC 4180. Confere o cabeçalho e devolve as linhas de dados (4 campos cada).
 * Recusa aspas sem fechar, número de campos diferente e caractere de controle dentro de campo.
 */
export function parseFiscalReferenceCsv(text: string, fileName: string): string[][] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let fieldWasQuoted = false;
  let line = 1;
  const pushField = () => {
    if (hasControlCharacter(field)) fail('FISCAL_IMPORT_ROW_INVALID', `${fileName}, linha ${line}: caractere de controle num campo.`);
    record.push(field);
    field = '';
    fieldWasQuoted = false;
  };
  const pushRecord = () => {
    pushField();
    if (!(record.length === 1 && record[0] === '')) records.push(record);
    record = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === '\n') line += 1;
        field += char;
      }
      continue;
    }
    if (char === '"' && field === '' && !fieldWasQuoted) {
      quoted = true;
      fieldWasQuoted = true;
    } else if (char === ';') {
      pushField();
    } else if (char === '\n') {
      pushRecord();
      line += 1;
    } else if (char === '\r' && text[index + 1] === '\n') {
      continue;
    } else {
      field += char;
    }
  }
  if (quoted) fail('FISCAL_IMPORT_ROW_INVALID', `${fileName}, linha ${line}: aspas sem fechar.`);
  if (field !== '' || record.length > 0) pushRecord();

  const [header, ...rows] = records;
  if (!header || header.join(';') !== FISCAL_REFERENCE_CSV_HEADER.join(';')) {
    fail('FISCAL_IMPORT_FILE_INVALID', `${fileName}: cabeçalho deve ser ${FISCAL_REFERENCE_CSV_HEADER.join(';')}.`);
  }
  rows.forEach((row, index) => {
    if (row.length !== FISCAL_REFERENCE_CSV_HEADER.length) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${fileName}, linha ${index + 2}: esperava ${FISCAL_REFERENCE_CSV_HEADER.length} campos, veio ${row.length}.`);
    }
  });
  return rows;
}

/**
 * Lê um arquivo comum de até `maxBytes` por um único descritor (open → fstat → read), sem checar o
 * caminho e depois ler de novo (CodeQL js/file-system-race). Ausente, não comum ou grande demais: null.
 * O tamanho é conferido no fstat e de novo no que foi lido (o arquivo pode crescer entre os dois).
 */
async function readRegularFile(path: string, maxBytes: number): Promise<Buffer | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'r');
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const bytes = await handle.readFile();
    return bytes.length > maxBytes ? null : bytes;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

async function readTableFile(directory: string, entry: ManifestEntry): Promise<string> {
  const path = join(directory, entry.file);
  const bytes = await readRegularFile(path, MAX_FILE_BYTES);
  if (bytes === null || bytes.length === 0) {
    fail('FISCAL_IMPORT_FILE_INVALID', `${entry.file}: arquivo ausente, vazio ou maior que ${MAX_FILE_BYTES} bytes.`);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
    fail('FISCAL_IMPORT_CHECKSUM_MISMATCH', `${entry.file}: sha256 diferente do manifesto (arquivo alterado ou trocado).`);
  }
  let content: Buffer = bytes;
  if (entry.file.endsWith('.gz')) {
    try {
      content = gunzipSync(bytes, { maxOutputLength: MAX_UNCOMPRESSED_BYTES });
    } catch {
      fail('FISCAL_IMPORT_FILE_INVALID', `${entry.file}: gzip corrompido ou grande demais.`);
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    fail('FISCAL_IMPORT_FILE_INVALID', `${entry.file}: não é UTF-8 válido.`);
  }
}

function toRows(entry: ManifestEntry, records: string[][]): FiscalReferenceRow[] {
  const keys = new Set<string>();
  const rows = records.map(([code = '', rawDescription = '', validFrom = '', rawValidTo = ''], index): FiscalReferenceRow => {
    const where = `${entry.file}, linha ${index + 2}`;
    if (!/^\d+$/u.test(code) || normalizeFiscalCode(entry.type, code) !== code) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: código fora do formato ${entry.type.toUpperCase()} (só dígitos).`);
    }
    const description = rawDescription.trim();
    if (description.length === 0 || description.length > MAX_DESCRIPTION) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: descrição vazia ou com mais de ${MAX_DESCRIPTION} caracteres.`);
    }
    if (!isIsoDate(validFrom)) fail('FISCAL_IMPORT_ROW_INVALID', `${where}: valid_from deve ser uma data AAAA-MM-DD.`);
    const validTo = rawValidTo === '' ? null : rawValidTo;
    if (validTo !== null && (!isIsoDate(validTo) || validTo < validFrom)) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: valid_to deve ser vazio ou uma data AAAA-MM-DD a partir de valid_from.`);
    }
    const key = `${code}|${validFrom}`;
    if (keys.has(key)) fail('FISCAL_IMPORT_ROW_INVALID', `${where}: código ${code} repetido com o mesmo início de vigência.`);
    keys.add(key);
    return { type: entry.type, code, description, validFrom, validTo, source: entry.source, sourceVersion: entry.sourceVersion };
  });
  if (rows.length !== entry.rows) {
    fail('FISCAL_IMPORT_ROW_COUNT_MISMATCH', `${entry.file}: o manifesto diz ${entry.rows} linhas, o arquivo tem ${rows.length}.`);
  }
  return rows;
}

/** Lê e confere o diretório inteiro (manifesto + arquivos). Não toca no banco. */
export async function readFiscalReferenceDirectory(directory: string): Promise<FiscalReferenceDirectory> {
  const root = resolve(directory);
  const manifestPath = join(root, 'manifesto.json');
  const manifestBytes = await readRegularFile(manifestPath, MAX_MANIFEST_BYTES);
  if (manifestBytes === null) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `Sem manifesto.json em ${root} (ou maior que 1 MB).`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json não é JSON válido.');
  }
  const manifest = parseManifest(raw);
  const tables: FiscalReferenceTableFile[] = [];
  for (const entry of manifest.entries) {
    const text = await readTableFile(root, entry);
    tables.push({
      type: entry.type,
      file: entry.file,
      sha256: entry.sha256,
      source: entry.source,
      sourceVersion: entry.sourceVersion,
      rows: toRows(entry, parseFiscalReferenceCsv(text, entry.file)),
    });
  }
  return { directory: root, referenceDate: manifest.referenceDate, tables };
}

/** Cliente `pg` (Client ou PoolClient) conectado como dz23_migrator. */
export type FiscalReferenceSqlClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount?: number | null }>;
};

export type FiscalReferenceImportOptions = {
  /**
   * Encerra (valid_to = data de referência − 1) os códigos ABERTOS do tipo que não estão no arquivo,
   * para carga de tabela COMPLETA nova. Desligado por padrão: carregar uma amostra nunca encerra o resto.
   */
  closeMissing?: boolean;
  /** Data de referência do encerramento (AAAA-MM-DD). Padrão: data_referencia do manifesto ou hoje em Brasília. */
  referenceDate?: string;
};

export type FiscalReferenceImportSummary = {
  directory: string;
  tables: Array<{ type: FiscalCodeType; file: string; sourceVersion: string; rows: number; inserted: number; updated: number; unchanged: number; closed: number }>;
};

/**
 * Carrega o diretório numa transação só: tudo ou nada. Idempotente — INSERT ... ON CONFLICT
 * (code_type, code, valid_from) DO UPDATE só quando algo mudou; rodar de novo o mesmo arquivo não
 * insere nem altera nada.
 */
export async function importFiscalReferenceDirectory(
  client: FiscalReferenceSqlClient,
  directory: string,
  options: FiscalReferenceImportOptions = {},
): Promise<FiscalReferenceImportSummary> {
  const data = await readFiscalReferenceDirectory(directory);
  const referenceDate = options.referenceDate ?? data.referenceDate ?? todayInBrazil(new Date());
  if (!isIsoDate(referenceDate)) fail('FISCAL_IMPORT_MANIFEST_INVALID', 'Data de referência deve ser AAAA-MM-DD.');
  const summary: FiscalReferenceImportSummary = { directory: data.directory, tables: [] };

  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    for (const table of data.tables) {
      let inserted = 0;
      let updated = 0;
      for (let start = 0; start < table.rows.length; start += INSERT_BATCH) {
        const batch = table.rows.slice(start, start + INSERT_BATCH);
        const result = await client.query(`
          INSERT INTO public.fiscal_reference_codes AS f (code_type, code, description, valid_from, valid_to, source, source_version)
          SELECT $1, t.code, t.description, t.valid_from, t.valid_to, $2, $3
            FROM unnest($4::text[], $5::text[], $6::date[], $7::date[]) AS t(code, description, valid_from, valid_to)
          ON CONFLICT (code_type, code, valid_from) DO UPDATE
             SET description = EXCLUDED.description, valid_to = EXCLUDED.valid_to,
                 source = EXCLUDED.source, source_version = EXCLUDED.source_version
           WHERE (f.description, f.valid_to, f.source, f.source_version)
                 IS DISTINCT FROM (EXCLUDED.description, EXCLUDED.valid_to, EXCLUDED.source, EXCLUDED.source_version)
          RETURNING (xmax = 0) AS inserted
        `, [
          table.type,
          table.source,
          table.sourceVersion,
          batch.map((row) => row.code),
          batch.map((row) => row.description),
          batch.map((row) => row.validFrom),
          batch.map((row) => row.validTo),
        ]);
        for (const row of result.rows) {
          if (row.inserted === true) inserted += 1;
          else updated += 1;
        }
      }
      let closed = 0;
      if (options.closeMissing) {
        const result = await client.query(`
          UPDATE public.fiscal_reference_codes AS f
             SET valid_to = $2::date - 1
           WHERE f.code_type = $1 AND f.valid_to IS NULL AND f.valid_from < $2::date
             AND NOT EXISTS (
               SELECT 1 FROM unnest($3::text[], $4::date[]) AS t(code, valid_from)
                WHERE t.code = f.code AND t.valid_from = f.valid_from
             )
          RETURNING f.code
        `, [table.type, referenceDate, table.rows.map((row) => row.code), table.rows.map((row) => row.validFrom)]);
        closed = result.rows.length;
      }
      summary.tables.push({
        type: table.type,
        file: table.file,
        sourceVersion: table.sourceVersion,
        rows: table.rows.length,
        inserted,
        updated,
        unchanged: table.rows.length - inserted - updated,
        closed,
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  return summary;
}
