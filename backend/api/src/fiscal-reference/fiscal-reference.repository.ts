import { sql } from 'drizzle-orm';

import { normalizeFiscalCode } from '../../../shared/src/fiscal-codes.js';

import type { SQL } from 'drizzle-orm';
import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { DatabaseService } from '../database/index.js';

/** Valor de um atributo estruturado de código fiscal (F4-B1): texto, número, booleano ou lista curta deles. */
export type FiscalAttributeScalar = string | number | boolean;
export type FiscalAttributeValue = FiscalAttributeScalar | readonly FiscalAttributeScalar[];
/** Atributos do código (`attributes` da tabela), chaves `[a-z_]+` em ordem alfabética. */
export type FiscalAttributes = Readonly<Record<string, FiscalAttributeValue>>;

/**
 * Uma linha da tabela global `fiscal_reference_codes` (datas ISO AAAA-MM-DD; código canônico). `attributes`
 * e `parentCode` são da F4-B1: ausentes valem `{}` e `null` (a carga `/1` da F2 não os traz).
 */
export type FiscalReferenceRow = {
  type: FiscalCodeType;
  code: string;
  description: string;
  validFrom: string;
  validTo: string | null;
  source: string;
  sourceVersion: string;
  attributes?: FiscalAttributes;
  parentCode?: string | null;
};

/** A linha completa, como a leitura por data a devolve. */
export type FiscalReferenceEntry = Required<FiscalReferenceRow>;

export type FiscalReferenceSearchInput = {
  /** Inquilino da sessão: a leitura só acontece dentro do escopo dele (RLS da tabela). */
  tenantId: string;
  type: FiscalCodeType;
  /** Prefixo do código (só dígitos) quando o termo é numérico; senão null e vale `term`. */
  codePrefix: string | null;
  /** Termo de texto aparado (sem escapar; o repositório escapa os curingas do LIKE). */
  term: string | null;
  /** Data de hoje (AAAA-MM-DD, Brasília): decide qual vigência representa o código. */
  today: string;
  limit: number;
};

export type FiscalReferenceMatch = Pick<FiscalReferenceRow, 'code' | 'description' | 'validFrom' | 'validTo'>;

/** Uma vigência de um código (todas as que a tabela guarda), com a versão da fonte de onde veio (F4-B6). */
export type FiscalReferenceVigency = FiscalReferenceMatch & Pick<FiscalReferenceRow, 'sourceVersion'>;

/** Resultados da busca por data (F4-B1): no máximo isto, em ordem de código. */
export const FISCAL_REFERENCE_SEARCH_ON_LIMIT = 20;

/**
 * Leitura da tabela de referência.
 *
 * Bi-temporal (F4-B1/B6; é o que a API e o serviço usam): `findValid(type, code, on, tenantId)` e
 * `search(type, q, on, tenantId)` leem a vigência da DATA DO FATO GERADOR `on` (AAAA-MM-DD, obrigatória, sem
 * relógio por dentro) e devolvem a linha inteira (atributos e pai); `findByCode` devolve todas as vigências do
 * código, para dizer "existe, mas não vale nesta data". Sem escopo de inquilino a tabela não responde (RLS).
 *
 * Caminho antigo da F2 (`search(input)`, com `today` dentro do objeto): fica só por compatibilidade; o serviço
 * não o usa mais.
 */
export interface FiscalReferenceRepository {
  search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]>;
  search(type: FiscalCodeType, q: string, on: string, tenantId: string): Promise<FiscalReferenceEntry[]>;
  findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceVigency[]>;
  findValid(type: FiscalCodeType, code: string, on: string, tenantId: string): Promise<FiscalReferenceEntry | null>;
  hasAny(type: FiscalCodeType, tenantId?: string): Promise<boolean>;
}

/** Data de calendário AAAA-MM-DD existente. */
export function isIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** A leitura por data exige `on` válida: sem ela o erro é explícito, nunca "hoje" por baixo dos panos. */
export function assertFiscalReferenceDate(on: unknown): asserts on is string {
  if (!isIsoDateString(on)) {
    throw new Error('FISCAL_REFERENCE_DATE_INVALID: informe a data do fato gerador no formato AAAA-MM-DD.');
  }
}

function assertTenant(tenantId: unknown): asserts tenantId is string {
  if (typeof tenantId !== 'string' || tenantId.length === 0) throw new Error('FISCAL_REFERENCE_TENANT_REQUIRED');
}

/** Escapa `\`, `%` e `_` para o LIKE tratar o termo como texto literal (escape padrão: barra). */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

type MatchRow = { code: string; description: string; valid_from: string; valid_to: string | null };

function toMatch(row: MatchRow): FiscalReferenceMatch {
  return { code: row.code, description: row.description, validFrom: row.valid_from, validTo: row.valid_to };
}

type EntryRow = MatchRow & { type: FiscalCodeType; source: string; source_version: string; attributes: FiscalAttributes | null; parent_code: string | null };

function toEntry(row: EntryRow): FiscalReferenceEntry {
  return {
    type: row.type,
    code: row.code,
    description: row.description,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    source: row.source,
    sourceVersion: row.source_version,
    attributes: row.attributes ?? {},
    parentCode: row.parent_code,
  };
}

const ENTRY_COLUMNS = sql.raw('code_type AS type, code, description, valid_from::text AS valid_from, valid_to::text AS valid_to, source, source_version, attributes, parent_code');

/**
 * Termo da busca por data: só dígitos (com a pontuação da máscara) vira prefixo do código; senão texto da
 * descrição. Mesma regra da busca da F2, mas com 1 dígito já valendo (CFOP "5" lista as saídas).
 */
export function parseFiscalSearchTerm(q: string): { codePrefix: string | null; term: string | null } {
  const term = q.trim().replace(/\s+/gu, ' ');
  if (term.length === 0) return { codePrefix: null, term: null };
  if (/^[\d.\s]+$/u.test(term)) {
    const digits = term.replace(/\D/gu, '');
    return digits.length > 0 ? { codePrefix: digits.slice(0, 12), term: null } : { codePrefix: null, term: null };
  }
  return { codePrefix: null, term };
}

/**
 * Postgres: lê como dz23_app dentro de `withTenantReadScope` (a política da tabela exige escopo de
 * inquilino). O termo é normalizado UMA vez pela mesma função da coluna search_text
 * (dz23_private.search_normalize) e cada palavra vira um LIKE '%palavra%' (todas obrigatórias).
 */
export class PostgresFiscalReferenceRepository implements FiscalReferenceRepository {
  constructor(private readonly database: DatabaseService) {}

  search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]>;
  search(type: FiscalCodeType, q: string, on: string, tenantId: string): Promise<FiscalReferenceEntry[]>;
  search(first: FiscalReferenceSearchInput | FiscalCodeType, q?: string, on?: string, tenantId?: string): Promise<FiscalReferenceMatch[] | FiscalReferenceEntry[]> {
    if (typeof first === 'string') return this.searchOn(first, q, on, tenantId);
    return this.searchToday(first);
  }

  private async searchToday(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]> {
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 50);
    return this.database.withTenantReadScope(input.tenantId, async (transaction) => {
      let match: SQL;
      if (input.codePrefix !== null) {
        if (!/^\d{1,9}$/u.test(input.codePrefix)) return [];
        match = sql`code LIKE ${`${input.codePrefix}%`}`;
      } else {
        const words = await this.words(transaction, input.term ?? '');
        if (words.length === 0) return [];
        match = sql.join(words.map((word) => sql`search_text LIKE ${`%${word}%`}`), sql` AND `);
      }
      const result = await transaction.execute(sql`
        SELECT DISTINCT ON (code) code, description, valid_from::text AS valid_from, valid_to::text AS valid_to
          FROM public.fiscal_reference_codes
         WHERE code_type = ${input.type} AND ${match}
         ORDER BY code,
                  (valid_from <= ${input.today}::date AND (valid_to IS NULL OR valid_to >= ${input.today}::date)) DESC,
                  valid_from DESC
         LIMIT ${limit}
      `);
      return (result.rows as MatchRow[]).map(toMatch);
    });
  }

  private async searchOn(type: FiscalCodeType, q: unknown, on: unknown, tenantId: unknown): Promise<FiscalReferenceEntry[]> {
    assertFiscalReferenceDate(on);
    assertTenant(tenantId);
    const parsed = parseFiscalSearchTerm(typeof q === 'string' ? q : '');
    return this.database.withTenantReadScope(tenantId, async (transaction) => {
      let match: SQL;
      if (parsed.codePrefix !== null) {
        match = sql`code LIKE ${`${escapeLike(parsed.codePrefix)}%`}`;
      } else {
        const words = await this.words(transaction, parsed.term ?? '');
        if (words.length === 0) return [];
        match = sql.join(words.map((word) => sql`search_text LIKE ${`%${word}%`}`), sql` AND `);
      }
      const result = await transaction.execute(sql`
        SELECT DISTINCT ON (code) ${ENTRY_COLUMNS}
          FROM public.fiscal_reference_codes
         WHERE code_type = ${type} AND valid_from <= ${on}::date AND (valid_to IS NULL OR valid_to >= ${on}::date) AND ${match}
         ORDER BY code, valid_from DESC
         LIMIT ${FISCAL_REFERENCE_SEARCH_ON_LIMIT}
      `);
      return (result.rows as EntryRow[]).map(toEntry);
    });
  }

  private async words(transaction: { execute: (query: SQL) => Promise<{ rows: unknown[] }> }, term: string): Promise<string[]> {
    if (term.trim().length === 0) return [];
    const normalized = await transaction.execute(sql`SELECT dz23_private.search_normalize(${escapeLike(term)}) AS term`);
    const value = (normalized.rows[0] as { term?: unknown } | undefined)?.term;
    return typeof value === 'string' ? value.split(' ').filter((word) => word.length > 0).slice(0, 8) : [];
  }

  async findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceVigency[]> {
    return this.database.withTenantReadScope(input.tenantId, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT code, description, valid_from::text AS valid_from, valid_to::text AS valid_to, source_version
          FROM public.fiscal_reference_codes
         WHERE code_type = ${input.type} AND code = ${input.code}
         ORDER BY valid_from DESC
      `);
      return (result.rows as Array<MatchRow & { source_version: string }>).map((row) => ({ ...toMatch(row), sourceVersion: row.source_version }));
    });
  }

  async findValid(type: FiscalCodeType, code: string, on: string, tenantId: string): Promise<FiscalReferenceEntry | null> {
    assertFiscalReferenceDate(on);
    assertTenant(tenantId);
    const canonical = normalizeFiscalCode(type, code);
    if (canonical === null) return null;
    return this.database.withTenantReadScope(tenantId, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT ${ENTRY_COLUMNS}
          FROM public.fiscal_reference_codes
         WHERE code_type = ${type} AND code = ${canonical} AND valid_from <= ${on}::date AND (valid_to IS NULL OR valid_to >= ${on}::date)
         ORDER BY valid_from DESC
         LIMIT 1
      `);
      const row = result.rows[0] as EntryRow | undefined;
      return row ? toEntry(row) : null;
    });
  }

  async hasAny(type: FiscalCodeType, tenantId?: string): Promise<boolean> {
    if (!tenantId) throw new Error('FISCAL_REFERENCE_TENANT_REQUIRED');
    return this.database.withTenantReadScope(tenantId, async (transaction) => {
      const result = await transaction.execute(sql`SELECT EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = ${type}) AS present`);
      return (result.rows[0] as { present?: boolean } | undefined)?.present === true;
    });
  }
}

/** Mesma normalização do banco (minúsculas, sem acento, espaços únicos), em JavaScript. */
export function normalizeFiscalSearchText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function isValidOn(row: Pick<FiscalReferenceRow, 'validFrom' | 'validTo'>, today: string): boolean {
  return row.validFrom <= today && (row.validTo === null || row.validTo >= today);
}

function toFullEntry(row: FiscalReferenceRow): FiscalReferenceEntry {
  return {
    type: row.type,
    code: row.code,
    description: row.description,
    validFrom: row.validFrom,
    validTo: row.validTo,
    source: row.source,
    sourceVersion: row.sourceVersion,
    attributes: row.attributes ?? {},
    parentCode: row.parentCode ?? null,
  };
}

/**
 * Em memória (app de teste e desenvolvimento sem banco), com o mesmo contrato do Postgres.
 * `calls` conta as leituras (o teste prova que 401/400 não chegam à tabela).
 */
export class InMemoryFiscalReferenceRepository implements FiscalReferenceRepository {
  calls = 0;
  private readonly rows: ReadonlyArray<FiscalReferenceRow & { searchText: string }>;

  constructor(rows: readonly FiscalReferenceRow[] = []) {
    this.rows = rows.map((row) => ({ ...row, searchText: normalizeFiscalSearchText(`${row.code} ${row.description}`) }));
  }

  search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]>;
  search(type: FiscalCodeType, q: string, on: string, tenantId: string): Promise<FiscalReferenceEntry[]>;
  async search(first: FiscalReferenceSearchInput | FiscalCodeType, q?: string, on?: string, tenantId?: string): Promise<FiscalReferenceMatch[] | FiscalReferenceEntry[]> {
    if (typeof first === 'string') return this.searchOn(first, q, on, tenantId);
    return this.searchToday(first);
  }

  private searchToday(input: FiscalReferenceSearchInput): FiscalReferenceMatch[] {
    this.calls += 1;
    const words = input.codePrefix === null ? normalizeFiscalSearchText(input.term ?? '').split(' ').filter(Boolean).slice(0, 8) : [];
    if (input.codePrefix === null && words.length === 0) return [];
    const candidates = this.rows.filter((row) => row.type === input.type && (input.codePrefix !== null
      ? row.code.startsWith(input.codePrefix)
      : words.every((word) => row.searchText.includes(word))));
    const best = new Map<string, FiscalReferenceRow>();
    for (const row of candidates) {
      const current = best.get(row.code);
      if (!current || preferred(row, current, input.today)) best.set(row.code, row);
    }
    return [...best.values()]
      .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
      .slice(0, Math.min(Math.max(Math.trunc(input.limit), 1), 50))
      .map(({ code, description, validFrom, validTo }) => ({ code, description, validFrom, validTo }));
  }

  private searchOn(type: FiscalCodeType, q: unknown, on: unknown, tenantId: unknown): FiscalReferenceEntry[] {
    assertFiscalReferenceDate(on);
    assertTenant(tenantId);
    this.calls += 1;
    const parsed = parseFiscalSearchTerm(typeof q === 'string' ? q : '');
    const words = parsed.codePrefix === null ? normalizeFiscalSearchText(parsed.term ?? '').split(' ').filter(Boolean).slice(0, 8) : [];
    if (parsed.codePrefix === null && words.length === 0) return [];
    const best = new Map<string, FiscalReferenceRow>();
    for (const row of this.rows) {
      if (row.type !== type || !isValidOn(row, on)) continue;
      const hit = parsed.codePrefix !== null ? row.code.startsWith(parsed.codePrefix) : words.every((word) => row.searchText.includes(word));
      if (!hit) continue;
      const current = best.get(row.code);
      if (!current || row.validFrom > current.validFrom) best.set(row.code, row);
    }
    return [...best.values()]
      .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
      .slice(0, FISCAL_REFERENCE_SEARCH_ON_LIMIT)
      .map(toFullEntry);
  }

  async findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceVigency[]> {
    this.calls += 1;
    return this.rows
      .filter((row) => row.type === input.type && row.code === input.code)
      .sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))
      .map(({ code, description, validFrom, validTo, sourceVersion }) => ({ code, description, validFrom, validTo, sourceVersion }));
  }

  async findValid(type: FiscalCodeType, code: string, on: string, tenantId: string): Promise<FiscalReferenceEntry | null> {
    assertFiscalReferenceDate(on);
    assertTenant(tenantId);
    this.calls += 1;
    const canonical = normalizeFiscalCode(type, code);
    if (canonical === null) return null;
    const rows = this.rows
      .filter((row) => row.type === type && row.code === canonical && isValidOn(row, on))
      .sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1));
    return rows[0] ? toFullEntry(rows[0]) : null;
  }

  async hasAny(type: FiscalCodeType): Promise<boolean> {
    return this.rows.some((row) => row.type === type);
  }
}

function preferred(candidate: FiscalReferenceRow, current: FiscalReferenceRow, today: string): boolean {
  const candidateValid = isValidOn(candidate, today);
  const currentValid = isValidOn(current, today);
  if (candidateValid !== currentValid) return candidateValid;
  return candidate.validFrom > current.validFrom;
}

/** A linha que representa o código na data `on` (fato gerador): a vigente; se nenhuma, a de início mais recente. */
export function pickRepresentative<T extends Pick<FiscalReferenceMatch, 'validFrom' | 'validTo'>>(rows: readonly T[], on: string): { row: T; valid: boolean } | null {
  let chosen: T | null = null;
  for (const row of rows) {
    if (!chosen) {
      chosen = row;
      continue;
    }
    const rowValid = isValidOn(row, on);
    const chosenValid = isValidOn(chosen, on);
    if ((rowValid && !chosenValid) || (rowValid === chosenValid && row.validFrom > chosen.validFrom)) chosen = row;
  }
  return chosen ? { row: chosen, valid: isValidOn(chosen, on) } : null;
}
