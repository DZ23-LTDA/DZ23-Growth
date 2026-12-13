import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { businessToday } from '../../../shared/src/business-date.js';
import {
  FISCAL_CODE_TYPES,
  FISCAL_LEGACY_CODE_TYPES,
  FISCAL_PARENT_TYPES,
  fiscalCodeShapeHint,
  isFiscalCodeType,
  isFiscalLegacyCodeType,
  normalizeFiscalCode,
} from '../../../shared/src/fiscal-codes.js';
import { isIsoDateString } from './fiscal-reference.repository.js';

import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { FiscalAttributeScalar, FiscalAttributeValue, FiscalAttributes, FiscalReferenceRow } from './fiscal-reference.repository.js';

/**
 * F2-A5 / F4-B1: leitura e carga das tabelas fiscais de referência (usado pelo script
 * `backend/scripts/importar-tabelas-fiscais.ts`, como dz23_migrator).
 *
 * Formato do diretório (o versionado fica em `backend/data/tabelas-fiscais/`):
 *   manifesto.json  { formato: 'dz23-tabelas-fiscais/2' (ou /1), data_referencia?, tabelas: [{ tipo, arquivo,
 *                     sha256, linhas, source, source_version, ... }] }
 *   <tipo>.csv[.gz] UTF-8, separador ;, aspas RFC 4180, cabeçalho
 *                     code;description;valid_from;valid_to[;attributes][;parent_code]
 *
 * O formato /1 (F2) tem só as quatro primeiras colunas e só os quatro tipos da F2. O /2 (F4-B1) aceita
 * todos os tipos e as colunas opcionais, nesta ordem:
 *   attributes   JSON canônico (chaves [a-z]+(_[a-z]+)* em ordem alfabética, sem espaços; valores texto,
 *                número, booleano ou lista de até 20 desses; até 4 KB). Vazio = `{}`.
 *   parent_code  código do pai (município → UF; cClassTrib → CST IBS/CBS), na forma do tipo do pai.
 * Coluna opcional ausente (sempre, no /1) não apaga nada: a linha nova nasce com `{}`/nulo e a que já existe
 * mantém o que tinha (FIX-O1). Coluna presente grava o que vier, inclusive célula vazia (limpa de propósito).
 *
 * Os arquivos vêm de órgãos públicos e passam por conversão: são DADO NÃO CONFIÁVEL. Tudo é conferido
 * antes de ir ao banco (sha256, nome sem caminho, tamanho, UTF-8, cabeçalho, formato de cada código,
 * datas, chave repetida, atributos, pai, contagem). Qualquer falha recusa o diretório inteiro.
 */
export const FISCAL_REFERENCE_MANIFEST_FORMAT_V1 = 'dz23-tabelas-fiscais/1';
/** Formato gravado hoje (F4-B1). O `/1` continua sendo lido. */
export const FISCAL_REFERENCE_MANIFEST_FORMAT = 'dz23-tabelas-fiscais/2';
export const FISCAL_REFERENCE_CSV_HEADER = ['code', 'description', 'valid_from', 'valid_to'] as const;
/** Colunas opcionais do formato /2, depois das quatro obrigatórias e nesta ordem. */
export const FISCAL_REFERENCE_CSV_OPTIONAL_COLUMNS = ['attributes', 'parent_code'] as const;
export const FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES = 4096;
export const FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST = 20;

const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;
const MAX_ROWS_PER_TABLE = 200_000;
const MAX_DESCRIPTION = 1000;
const MAX_ATTRIBUTE_KEY = 40;
const FILE_NAME = /^[a-z0-9][a-z0-9_-]{0,60}\.csv(\.gz)?$/u;
const ATTRIBUTE_KEY = /^[a-z]+(?:_[a-z]+)*$/u;
const INSERT_BATCH = 1000;
/** Colunas que toda carga (/1 ou /2) atualiza; `attributes` e `parent_code` só quando o arquivo as traz. */
const UPSERT_BASE_COLUMNS = ['description', 'valid_to', 'source', 'source_version'] as const;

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
  /**
   * O arquivo traz a coluna `attributes` / `parent_code` (só no /2). Coluna ausente = a carga não diz nada
   * sobre ela: a linha nova nasce com `{}` / nulo e a linha que já existe fica como está (FIX-O1).
   */
  hasAttributes: boolean;
  hasParentCode: boolean;
};

export type FiscalReferenceManifestFormat = typeof FISCAL_REFERENCE_MANIFEST_FORMAT_V1 | typeof FISCAL_REFERENCE_MANIFEST_FORMAT;

export type FiscalReferenceDirectory = {
  directory: string;
  manifestFormat: FiscalReferenceManifestFormat;
  referenceDate: string | null;
  tables: FiscalReferenceTableFile[];
};

function fail(code: FiscalReferenceImportErrorCode, message: string): never {
  throw new FiscalReferenceImportError(code, message);
}

function boundedText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 300 || hasControlCharacter(value)) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: campo ${field} ausente ou inválido (texto de 1 a 300 caracteres).`);
  }
  return value.trim();
}

type ManifestEntry = { type: FiscalCodeType; file: string; sha256: string; rows: number; source: string; sourceVersion: string };

function parseManifest(raw: unknown): { format: FiscalReferenceManifestFormat; referenceDate: string | null; entries: ManifestEntry[] } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json não é um objeto JSON.');
  const manifest = raw as Record<string, unknown>;
  if (manifest.formato !== FISCAL_REFERENCE_MANIFEST_FORMAT && manifest.formato !== FISCAL_REFERENCE_MANIFEST_FORMAT_V1) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: formato deve ser ${FISCAL_REFERENCE_MANIFEST_FORMAT} (ou ${FISCAL_REFERENCE_MANIFEST_FORMAT_V1}).`);
  }
  const format: FiscalReferenceManifestFormat = manifest.formato;
  const allowedTypes = format === FISCAL_REFERENCE_MANIFEST_FORMAT_V1 ? FISCAL_LEGACY_CODE_TYPES.length : FISCAL_CODE_TYPES.length;
  let referenceDate: string | null = null;
  if (manifest.data_referencia !== undefined) {
    if (typeof manifest.data_referencia !== 'string' || !isIsoDateString(manifest.data_referencia)) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', 'manifesto.json: data_referencia deve ser AAAA-MM-DD.');
    }
    referenceDate = manifest.data_referencia;
  }
  const tables = manifest.tabelas;
  if (!Array.isArray(tables) || tables.length === 0 || tables.length > allowedTypes) {
    fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tabelas deve listar de 1 a ${allowedTypes} tabelas.`);
  }
  const seen = new Set<string>();
  const entries = tables.map((item: unknown, index: number): ManifestEntry => {
    if (typeof item !== 'object' || item === null) fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tabela ${index + 1} inválida.`);
    const entry = item as Record<string, unknown>;
    if (!isFiscalCodeType(entry.tipo)) fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: tipo desconhecido na tabela ${index + 1}.`);
    if (format === FISCAL_REFERENCE_MANIFEST_FORMAT_V1 && !isFiscalLegacyCodeType(entry.tipo)) {
      fail('FISCAL_IMPORT_MANIFEST_INVALID', `manifesto.json: o tipo ${entry.tipo} só existe no formato ${FISCAL_REFERENCE_MANIFEST_FORMAT}.`);
    }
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
  return { format, referenceDate, entries };
}

/** CSV `;` com aspas RFC 4180: devolve todos os registros (cabeçalho inclusive), sem conferir nada além do básico. */
function tokenizeCsv(text: string, fileName: string): string[][] {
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
  return records;
}

export type FiscalReferenceCsvTable = {
  /** Cabeçalho como veio: as 4 colunas fixas e, se houver, `attributes` e/ou `parent_code`, nessa ordem. */
  columns: string[];
  rows: string[][];
};

/**
 * Confere o cabeçalho e devolve as linhas de dados. Com `allowOptionalColumns` (manifesto /2) o cabeçalho
 * pode trazer `attributes` e/ou `parent_code` depois das quatro colunas, nessa ordem; sem ele (/1) só as
 * quatro. Recusa aspas sem fechar, número de campos diferente do cabeçalho e caractere de controle.
 */
export function parseFiscalReferenceCsvTable(text: string, fileName: string, options: { allowOptionalColumns?: boolean } = {}): FiscalReferenceCsvTable {
  const [header, ...rows] = tokenizeCsv(text, fileName);
  const base = FISCAL_REFERENCE_CSV_HEADER.length;
  const optional = FISCAL_REFERENCE_CSV_OPTIONAL_COLUMNS as readonly string[];
  const extra = (header?.slice(base) ?? []).join(',');
  // Subconjuntos das opcionais na ordem fixa: nenhuma, só attributes, só parent_code ou as duas.
  const allowedExtras = [[], [optional[0]!], [optional[1]!], [...optional]].map((columns) => columns.join(','));
  const validExtra = options.allowOptionalColumns === true ? allowedExtras.includes(extra) : extra === '';
  if (!header || header.length < base || FISCAL_REFERENCE_CSV_HEADER.some((column, index) => header[index] !== column) || !validExtra) {
    const allowed = options.allowOptionalColumns === true
      ? `${FISCAL_REFERENCE_CSV_HEADER.join(';')}[;${optional.join('][;')}]`
      : FISCAL_REFERENCE_CSV_HEADER.join(';');
    fail('FISCAL_IMPORT_FILE_INVALID', `${fileName}: cabeçalho deve ser ${allowed}.`);
  }
  rows.forEach((row, index) => {
    if (row.length !== header.length) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${fileName}, linha ${index + 2}: esperava ${header.length} campos, veio ${row.length}.`);
    }
  });
  return { columns: header, rows };
}

/** Só as quatro colunas da F2 (formato /1): devolve as linhas de dados. */
export function parseFiscalReferenceCsv(text: string, fileName: string): string[][] {
  return parseFiscalReferenceCsvTable(text, fileName).rows;
}

/**
 * Forma canônica dos atributos: chaves em ordem alfabética, sem espaços, valores como `JSON.stringify`.
 * É a que o CSV precisa trazer (e a que o conversor da B2–B5 deve gravar), para o arquivo ter um só jeito
 * de dizer a mesma coisa.
 */
export function canonicalFiscalAttributes(attributes: FiscalAttributes): string {
  return `{${Object.keys(attributes).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(attributes[key])}`).join(',')}}`;
}

function attributeScalar(value: unknown): value is FiscalAttributeScalar {
  if (typeof value === 'string') return !hasControlCharacter(value);
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'boolean';
}

/** `attributes` de uma linha: vazio = `{}`; o resto tem de ser objeto, na forma canônica e até 4 KB. */
function parseAttributes(cell: string, where: string): FiscalAttributes {
  if (cell === '') return {};
  const bad = (reason: string): never => fail('FISCAL_IMPORT_ROW_INVALID', `${where}: attributes ${reason}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cell);
  } catch {
    return bad('não é JSON válido.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return bad('deve ser um objeto JSON (ex.: {"chave":"valor"}).');
  const result: Record<string, FiscalAttributeValue> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key.length > MAX_ATTRIBUTE_KEY || !ATTRIBUTE_KEY.test(key)) return bad(`com a chave ${JSON.stringify(key.slice(0, 50))} fora do formato (letras minúsculas separadas por _, até ${MAX_ATTRIBUTE_KEY}).`);
    if (Array.isArray(value)) {
      if (value.length > FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST || !value.every(attributeScalar)) {
        return bad(`com a lista de ${key} fora do limite (até ${FISCAL_REFERENCE_MAX_ATTRIBUTE_LIST} itens, só texto, número ou booleano).`);
      }
      result[key] = value;
    } else if (attributeScalar(value)) {
      result[key] = value;
    } else {
      return bad(`com o valor de ${key} inválido (só texto, número, booleano ou lista curta).`);
    }
  }
  if (canonicalFiscalAttributes(result) !== cell) return bad('não está em JSON canônico (chaves em ordem alfabética, sem espaços; use canonicalFiscalAttributes).');
  if (Buffer.byteLength(cell, 'utf8') > FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES) return bad(`passa de ${FISCAL_REFERENCE_MAX_ATTRIBUTES_BYTES} bytes.`);
  return result;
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

function toRows(entry: ManifestEntry, table: FiscalReferenceCsvTable): FiscalReferenceRow[] {
  const keys = new Set<string>();
  const attributesAt = table.columns.indexOf('attributes');
  const parentAt = table.columns.indexOf('parent_code');
  const parentType = FISCAL_PARENT_TYPES[entry.type];
  const rows = table.rows.map((fields, index): FiscalReferenceRow => {
    const [code = '', rawDescription = '', validFrom = '', rawValidTo = ''] = fields;
    const where = `${entry.file}, linha ${index + 2}`;
    if (normalizeFiscalCode(entry.type, code) !== code) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: código fora do formato ${entry.type} (${fiscalCodeShapeHint(entry.type)}, sem pontuação).`);
    }
    const description = rawDescription.trim();
    if (description.length === 0 || description.length > MAX_DESCRIPTION) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: descrição vazia ou com mais de ${MAX_DESCRIPTION} caracteres.`);
    }
    if (!isIsoDateString(validFrom)) fail('FISCAL_IMPORT_ROW_INVALID', `${where}: valid_from deve ser uma data AAAA-MM-DD.`);
    const validTo = rawValidTo === '' ? null : rawValidTo;
    if (validTo !== null && (!isIsoDateString(validTo) || validTo < validFrom)) {
      fail('FISCAL_IMPORT_ROW_INVALID', `${where}: valid_to deve ser vazio ou uma data AAAA-MM-DD a partir de valid_from.`);
    }
    const key = `${code}|${validFrom}`;
    if (keys.has(key)) fail('FISCAL_IMPORT_ROW_INVALID', `${where}: código ${code} repetido com o mesmo início de vigência.`);
    keys.add(key);
    const attributes = attributesAt >= 0 ? parseAttributes(fields[attributesAt] ?? '', where) : {};
    let parentCode: string | null = null;
    const rawParent = parentAt >= 0 ? (fields[parentAt] ?? '') : '';
    if (rawParent !== '') {
      if (parentType === undefined) fail('FISCAL_IMPORT_ROW_INVALID', `${where}: o tipo ${entry.type} não tem pai; deixe parent_code vazio.`);
      if (normalizeFiscalCode(parentType, rawParent) !== rawParent) {
        fail('FISCAL_IMPORT_ROW_INVALID', `${where}: parent_code ${JSON.stringify(rawParent.slice(0, 20))} fora do formato do pai (${parentType}: ${fiscalCodeShapeHint(parentType)}).`);
      }
      parentCode = rawParent;
    }
    return { type: entry.type, code, description, validFrom, validTo, source: entry.source, sourceVersion: entry.sourceVersion, attributes, parentCode };
  });
  if (rows.length !== entry.rows) {
    fail('FISCAL_IMPORT_ROW_COUNT_MISMATCH', `${entry.file}: o manifesto diz ${entry.rows} linhas, o arquivo tem ${rows.length}.`);
  }
  return rows;
}

/** Quando a carga traz a tabela do pai, todo `parent_code` precisa existir nela (qualquer vigência). */
function checkParentsInDirectory(tables: readonly FiscalReferenceTableFile[]): void {
  for (const table of tables) {
    const parentType = FISCAL_PARENT_TYPES[table.type];
    const parent = parentType === undefined ? undefined : tables.find((candidate) => candidate.type === parentType);
    if (parent === undefined) continue;
    const known = new Set(parent.rows.map((row) => row.code));
    table.rows.forEach((row, index) => {
      if (row.parentCode != null && !known.has(row.parentCode)) {
        fail('FISCAL_IMPORT_ROW_INVALID', `${table.file}, linha ${index + 2}: parent_code ${row.parentCode} não existe na tabela ${parent.type} desta carga.`);
      }
    });
  }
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
    const csv = parseFiscalReferenceCsvTable(text, entry.file, { allowOptionalColumns: manifest.format === FISCAL_REFERENCE_MANIFEST_FORMAT });
    tables.push({
      type: entry.type,
      file: entry.file,
      sha256: entry.sha256,
      source: entry.source,
      sourceVersion: entry.sourceVersion,
      rows: toRows(entry, csv),
      hasAttributes: csv.columns.includes('attributes'),
      hasParentCode: csv.columns.includes('parent_code'),
    });
  }
  checkParentsInDirectory(tables);
  return { directory: root, manifestFormat: manifest.format, referenceDate: manifest.referenceDate, tables };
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
 * (code_type, code, valid_from) DO UPDATE só quando algo mudou (nas colunas que o arquivo traz; ver FIX-O1
 * no topo); rodar de novo o mesmo arquivo não
 * insere nem altera nada nos códigos. Cada tabela carregada grava uma linha em `fiscal_reference_loads`
 * (tipo, fonte, versão, sha256, contagens, quando e quem) na mesma transação — inclusive na repetição,
 * porque o registro é da CARGA, não do dado.
 */
export async function importFiscalReferenceDirectory(
  client: FiscalReferenceSqlClient,
  directory: string,
  options: FiscalReferenceImportOptions = {},
): Promise<FiscalReferenceImportSummary> {
  const data = await readFiscalReferenceDirectory(directory);
  const referenceDate = options.referenceDate ?? data.referenceDate ?? businessToday(new Date());
  if (!isIsoDateString(referenceDate)) fail('FISCAL_IMPORT_MANIFEST_INVALID', 'Data de referência deve ser AAAA-MM-DD.');
  const summary: FiscalReferenceImportSummary = { directory: data.directory, tables: [] };

  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    for (const table of data.tables) {
      let inserted = 0;
      let updated = 0;
      // FIX-O1: só as colunas que o arquivo traz entram no UPDATE (lista fixa, nunca texto do arquivo). Carga /1
      // (ou /2 sem a coluna) não apaga attributes/parent_code já gravados por uma carga /2.
      const updatedColumns = [
        ...UPSERT_BASE_COLUMNS,
        ...(table.hasAttributes ? ['attributes'] : []),
        ...(table.hasParentCode ? ['parent_code'] : []),
      ];
      const setList = updatedColumns.map((column) => `${column} = EXCLUDED.${column}`).join(', ');
      const currentTuple = updatedColumns.map((column) => `f.${column}`).join(', ');
      const incomingTuple = updatedColumns.map((column) => `EXCLUDED.${column}`).join(', ');
      for (let start = 0; start < table.rows.length; start += INSERT_BATCH) {
        const batch = table.rows.slice(start, start + INSERT_BATCH);
        const result = await client.query(`
          INSERT INTO public.fiscal_reference_codes AS f (code_type, code, description, valid_from, valid_to, source, source_version, attributes, parent_code)
          SELECT $1, t.code, t.description, t.valid_from, t.valid_to, $2, $3, t.attributes::jsonb, t.parent_code
            FROM unnest($4::text[], $5::text[], $6::date[], $7::date[], $8::text[], $9::text[]) AS t(code, description, valid_from, valid_to, attributes, parent_code)
          ON CONFLICT (code_type, code, valid_from) DO UPDATE
             SET ${setList}
           WHERE (${currentTuple}) IS DISTINCT FROM (${incomingTuple})
          RETURNING (xmax = 0) AS inserted
        `, [
          table.type,
          table.source,
          table.sourceVersion,
          batch.map((row) => row.code),
          batch.map((row) => row.description),
          batch.map((row) => row.validFrom),
          batch.map((row) => row.validTo),
          batch.map((row) => canonicalFiscalAttributes(row.attributes ?? {})),
          batch.map((row) => row.parentCode ?? null),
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
      await client.query(`
        INSERT INTO public.fiscal_reference_loads (code_type, source, source_version, file_sha256, row_count, inserted_rows, updated_rows, closed_rows)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [table.type, table.source, table.sourceVersion, table.sha256, table.rows.length, inserted, updated, closed]);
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
