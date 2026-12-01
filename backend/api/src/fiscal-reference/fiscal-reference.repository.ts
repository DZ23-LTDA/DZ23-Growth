import { sql } from 'drizzle-orm';

import type { SQL } from 'drizzle-orm';
import type { FiscalCodeType } from '../../../shared/src/fiscal-codes.js';
import type { DatabaseService } from '../database/index.js';

/** Uma linha da tabela global `fiscal_reference_codes` (datas ISO AAAA-MM-DD; código só dígitos). */
export type FiscalReferenceRow = {
  type: FiscalCodeType;
  code: string;
  description: string;
  validFrom: string;
  validTo: string | null;
  source: string;
  sourceVersion: string;
};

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

/**
 * Leitura da tabela de referência. `search` devolve UMA linha por código (a vigente hoje; se
 * nenhuma, a de início mais recente), em ordem de código. `findByCode` devolve todas as vigências.
 */
export interface FiscalReferenceRepository {
  search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]>;
  findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceMatch[]>;
  hasAny(type: FiscalCodeType, tenantId?: string): Promise<boolean>;
}

/** Escapa `\`, `%` e `_` para o LIKE tratar o termo como texto literal (escape padrão: barra). */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

type MatchRow = { code: string; description: string; valid_from: string; valid_to: string | null };

function toMatch(row: MatchRow): FiscalReferenceMatch {
  return { code: row.code, description: row.description, validFrom: row.valid_from, validTo: row.valid_to };
}

/**
 * Postgres: lê como dz23_app dentro de `withTenantReadScope` (a política da tabela exige escopo de
 * inquilino). O termo é normalizado UMA vez pela mesma função da coluna search_text
 * (dz23_private.search_normalize) e cada palavra vira um LIKE '%palavra%' (todas obrigatórias).
 */
export class PostgresFiscalReferenceRepository implements FiscalReferenceRepository {
  constructor(private readonly database: DatabaseService) {}

  async search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]> {
    const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 50);
    return this.database.withTenantReadScope(input.tenantId, async (transaction) => {
      let match: SQL;
      if (input.codePrefix !== null) {
        if (!/^\d{1,9}$/u.test(input.codePrefix)) return [];
        match = sql`code LIKE ${`${input.codePrefix}%`}`;
      } else {
        const normalized = await transaction.execute(sql`SELECT dz23_private.search_normalize(${escapeLike(input.term ?? '')}) AS term`);
        const term = (normalized.rows[0] as { term?: unknown } | undefined)?.term;
        const words = typeof term === 'string' ? term.split(' ').filter((word) => word.length > 0).slice(0, 8) : [];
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

  async findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceMatch[]> {
    return this.database.withTenantReadScope(input.tenantId, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT code, description, valid_from::text AS valid_from, valid_to::text AS valid_to
          FROM public.fiscal_reference_codes
         WHERE code_type = ${input.type} AND code = ${input.code}
         ORDER BY valid_from DESC
      `);
      return (result.rows as MatchRow[]).map(toMatch);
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

  async search(input: FiscalReferenceSearchInput): Promise<FiscalReferenceMatch[]> {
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

  async findByCode(input: { tenantId: string; type: FiscalCodeType; code: string }): Promise<FiscalReferenceMatch[]> {
    this.calls += 1;
    return this.rows
      .filter((row) => row.type === input.type && row.code === input.code)
      .sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))
      .map(({ code, description, validFrom, validTo }) => ({ code, description, validFrom, validTo }));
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

/** A linha que representa o código hoje: a vigente; se nenhuma, a de início mais recente. */
export function pickRepresentative(rows: readonly FiscalReferenceMatch[], today: string): { row: FiscalReferenceMatch; valid: boolean } | null {
  let chosen: FiscalReferenceMatch | null = null;
  for (const row of rows) {
    if (!chosen) {
      chosen = row;
      continue;
    }
    const rowValid = isValidOn(row, today);
    const chosenValid = isValidOn(chosen, today);
    if ((rowValid && !chosenValid) || (rowValid === chosenValid && row.validFrom > chosen.validFrom)) chosen = row;
  }
  return chosen ? { row: chosen, valid: isValidOn(chosen, today) } : null;
}
