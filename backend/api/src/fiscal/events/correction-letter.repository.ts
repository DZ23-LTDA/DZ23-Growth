/**
 * F4-E2: cartas de correção gravadas pelo DZ23 (`public.fiscal_correction_letters`, migração 20261210000660). A tabela guarda
 * o que a linha do tempo só-inserção (`fiscal_document_events`) não guarda: o texto, a chave de idempotência (só o hash), o
 * hash do pedido e a sequência reservada ANTES de falar com o emissor. A linha do tempo recebe só a carta REGISTRADA (com o
 * protocolo do evento), por isso `fiscal_document_events.sequence` de `cce` = nSeqEvento da carta.
 *
 * Estados: `pendente` (reservada; o emissor ainda não devolveu a prova), `registrada` (com protocolo e evento), `rejeitada`
 * (a autoridade recusou) e `nao_enviada` (o pedido não saiu; a mesma chave pode tentar de novo). Sequência 1–20 única por nota
 * enquanto a carta está `pendente` ou `registrada`.
 */

import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { postgresFiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalIssuanceBackend } from '../issuance/fiscal-document.repository.js';
import type { InMemoryFiscalIssuanceBackend } from '../issuance/in-memory-fiscal-document.repository.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { CteCorrectionChange } from './correction-letter-rules.js';

export const CORRECTION_LETTER_STATES = ['pendente', 'registrada', 'rejeitada', 'nao_enviada'] as const;
export type CorrectionLetterState = (typeof CORRECTION_LETTER_STATES)[number];

export interface CorrectionLetterRow {
  id: string;
  tenantId: string;
  companyId: string;
  documentId: string;
  /** Sequência do DZ23 (nSeqEvento esperado), 1–20. */
  sequence: number;
  /** nSeqEvento que o emissor devolveu na prova; diferente de `sequence` = divergência (alerta; bloqueia a próxima carta). */
  providerSequence: number | null;
  text: string;
  /** CT-e/CT-e OS: as correções (grupo, campo, valor); NF-e: null. */
  changes: CteCorrectionChange[] | null;
  keyHash: string;
  requestHash: string;
  state: CorrectionLetterState;
  protocol: string | null;
  /** Linha da linha do tempo (`fiscal_document_events`, kind `cce`), só em `registrada`. */
  eventId: string | null;
  registeredAt: string | null;
  rejection: { code: string; message: string } | null;
  requestedBy: string;
  createdAt: string;
  concludedAt: string | null;
}

export interface NewCorrectionLetter {
  tenantId: string;
  companyId: string;
  documentId: string;
  sequence: number;
  text: string;
  changes: CteCorrectionChange[] | null;
  keyHash: string;
  requestHash: string;
  requestedBy: string;
  createdAt: string;
}

export interface CorrectionLetterConclusion {
  state: Exclude<CorrectionLetterState, 'pendente'>;
  protocol?: string | null;
  eventId?: string | null;
  registeredAt?: string | null;
  providerSequence?: number | null;
  rejection?: { code: string; message: string } | null;
  concludedAt: string;
}

export interface CorrectionLetterRepository<Tx = unknown> {
  /** Cartas da nota, da primeira à última (sequência, depois criação). */
  list(tx: Tx, scope: FiscalScope, documentId: string): Promise<CorrectionLetterRow[]>;
  findById(tx: Tx, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null>;
  findByKey(tx: Tx, scope: FiscalScope, keyHash: string): Promise<CorrectionLetterRow | null>;
  /** FIX-DS-B (item 4, PEND-75): cartas `pendente` pedidas antes de `createdBefore` (as mais antigas primeiro), para a rotina de reconsulta. */
  listPending(tx: Tx, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<CorrectionLetterRow[]>;
  /** `null` = conflito (chave já usada, ou a sequência já tem carta pendente/registrada): quem chama relê e decide. */
  insertPending(tx: Tx, letter: NewCorrectionLetter): Promise<CorrectionLetterRow | null>;
  /** `nao_enviada` → `pendente` (mesma chave, mesmo pedido) com a sequência atual; `null` = a linha mudou. */
  reopen(tx: Tx, scope: FiscalScope, id: string, sequence: number): Promise<CorrectionLetterRow | null>;
  /** Trava a carta PENDENTE até o fim da transação (`FOR UPDATE`); `null` = já não está pendente (outra chamada concluiu antes). */
  lockPending(tx: Tx, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null>;
  /** `pendente` → estado final; `null` = a linha já não está pendente. */
  conclude(tx: Tx, scope: FiscalScope, id: string, conclusion: CorrectionLetterConclusion): Promise<CorrectionLetterRow | null>;
}

/** Documentos + cartas na MESMA transação (o serviço usa um só `transaction`). */
export interface CorrectionLetterBackend<Tx = unknown> {
  readonly documents: FiscalIssuanceBackend<Tx>;
  readonly letters: CorrectionLetterRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

const clone = <T>(value: T): T => structuredClone(value);

/* ------------------------------------------------------------------------------------------------
 * Em memória (testes e app de teste): mesmas regras do banco
 * ---------------------------------------------------------------------------------------------- */

const sameScope = (row: FiscalScope, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
const ACTIVE: ReadonlySet<CorrectionLetterState> = new Set(['pendente', 'registrada']);

export class InMemoryCorrectionLetterRepository implements CorrectionLetterRepository<unknown> {
  constructor(private readonly state: { letters: Map<string, CorrectionLetterRow> }) {}

  private visible(scope: FiscalScope) {
    return [...this.state.letters.values()].filter((row) => sameScope(row, scope));
  }

  async list(_tx: unknown, scope: FiscalScope, documentId: string): Promise<CorrectionLetterRow[]> {
    return this.visible(scope).filter((row) => row.documentId === documentId)
      .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).map(clone);
  }

  async findById(_tx: unknown, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null> {
    const row = this.visible(scope).find((item) => item.id === id);
    return row ? clone(row) : null;
  }

  async findByKey(_tx: unknown, scope: FiscalScope, keyHash: string): Promise<CorrectionLetterRow | null> {
    const row = this.visible(scope).find((item) => item.keyHash === keyHash);
    return row ? clone(row) : null;
  }

  async listPending(_tx: unknown, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<CorrectionLetterRow[]> {
    return this.visible(scope).filter((row) => row.state === 'pendente' && row.createdAt < query.createdBefore)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).slice(0, query.limit).map(clone);
  }

  async insertPending(_tx: unknown, letter: NewCorrectionLetter): Promise<CorrectionLetterRow | null> {
    const scoped = this.visible(letter);
    if (scoped.some((item) => item.keyHash === letter.keyHash)) return null;
    if (scoped.some((item) => item.documentId === letter.documentId && item.sequence === letter.sequence && ACTIVE.has(item.state))) return null;
    const row: CorrectionLetterRow = {
      id: randomUUID(), ...letter, providerSequence: null, state: 'pendente', protocol: null, eventId: null, registeredAt: null, rejection: null, concludedAt: null,
    };
    this.state.letters.set(row.id, row);
    return clone(row);
  }

  async reopen(_tx: unknown, scope: FiscalScope, id: string, sequence: number): Promise<CorrectionLetterRow | null> {
    const row = this.state.letters.get(id);
    if (!row || !sameScope(row, scope) || row.state !== 'nao_enviada') return null;
    if (this.visible(scope).some((item) => item.id !== id && item.documentId === row.documentId && item.sequence === sequence && ACTIVE.has(item.state))) return null;
    const next: CorrectionLetterRow = { ...row, state: 'pendente', sequence, concludedAt: null };
    this.state.letters.set(id, next);
    return clone(next);
  }

  async lockPending(_tx: unknown, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null> {
    const row = this.state.letters.get(id);
    return row && sameScope(row, scope) && row.state === 'pendente' ? clone(row) : null;
  }

  async conclude(_tx: unknown, scope: FiscalScope, id: string, conclusion: CorrectionLetterConclusion): Promise<CorrectionLetterRow | null> {
    const row = this.state.letters.get(id);
    if (!row || !sameScope(row, scope) || row.state !== 'pendente') return null;
    const next: CorrectionLetterRow = {
      ...row, state: conclusion.state, protocol: conclusion.protocol ?? null, eventId: conclusion.eventId ?? null, registeredAt: conclusion.registeredAt ?? null,
      providerSequence: conclusion.providerSequence ?? null, rejection: conclusion.rejection ? { ...conclusion.rejection } : null, concludedAt: conclusion.concludedAt,
    };
    this.state.letters.set(id, next);
    return clone(next);
  }
}

export type InMemoryCorrectionLetterBackend = CorrectionLetterBackend<unknown> & {
  readonly memory: { letters(): CorrectionLetterRow[] };
};

/** Cartas em memória sobre o MESMO armazenamento de documentos; a transação desfaz documentos, eventos e cartas juntos. */
export function inMemoryCorrectionLetterBackend(documents: InMemoryFiscalIssuanceBackend): InMemoryCorrectionLetterBackend {
  const state = { letters: new Map<string, CorrectionLetterRow>() };
  // Transações em série (o banco serializa quem disputa a mesma linha): sem isso o "desfazer" de uma apagaria a outra.
  let tail: Promise<unknown> = Promise.resolve();
  return {
    documents,
    letters: new InMemoryCorrectionLetterRepository(state),
    transaction: (scope, work) => {
      const run = tail.then(async () => {
        const snapshot = clone(state.letters);
        try {
          return await documents.transaction(scope, work);
        } catch (error) {
          state.letters = snapshot;
          throw error;
        }
      });
      tail = run.catch(() => undefined);
      return run;
    },
    memory: { letters: () => [...state.letters.values()].map(clone) },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; document_id: string; sequence: number; provider_sequence: number | null; correction_text: string;
  changes: CteCorrectionChange[] | null; idempotency_key_hash: string; request_hash: string; state: string; protocol: string | null; event_id: string | null;
  registered_at: string | null; rejection_code: string | null; rejection_message: string | null; requested_by: string; created_at: string; concluded_at: string | null;
};

const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const SELECT = sql`SELECT l.id::text AS id, l.tenant_id::text AS tenant_id, l.company_id::text AS company_id, l.document_id::text AS document_id,
  l.sequence, l.provider_sequence, l.correction_text, l.changes, l.idempotency_key_hash, l.request_hash, l.state, l.protocol, l.event_id::text AS event_id,
  ${iso('l.registered_at')} AS registered_at, l.rejection_code, l.rejection_message, l.requested_by, ${iso('l.created_at')} AS created_at,
  ${iso('l.concluded_at')} AS concluded_at
  FROM public.fiscal_correction_letters AS l`;

function fromRow(row: DbRow): CorrectionLetterRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, documentId: row.document_id, sequence: Number(row.sequence),
    providerSequence: row.provider_sequence === null || row.provider_sequence === undefined ? null : Number(row.provider_sequence),
    text: row.correction_text, changes: row.changes ?? null, keyHash: row.idempotency_key_hash, requestHash: row.request_hash,
    state: row.state as CorrectionLetterState, protocol: row.protocol ?? null, eventId: row.event_id ?? null, registeredAt: row.registered_at ?? null,
    rejection: row.rejection_code ? { code: row.rejection_code, message: row.rejection_message ?? '' } : null,
    requestedBy: row.requested_by, createdAt: row.created_at, concludedAt: row.concluded_at ?? null,
  };
}

const scopeWhere = (scope: FiscalScope) => sql`l.tenant_id = ${scope.tenantId}::uuid AND l.company_id = ${scope.companyId}::uuid`;

function pgCode(error: unknown): string | undefined {
  const value = error as { code?: string; cause?: { code?: string } };
  return value?.code ?? value?.cause?.code;
}

export class PostgresCorrectionLetterRepository implements CorrectionLetterRepository<DatabaseTransaction> {
  private async rows(tx: DatabaseTransaction, query: SQL): Promise<CorrectionLetterRow[]> {
    const result = await (tx as unknown as Executor).execute(query);
    return (result.rows as DbRow[]).map(fromRow);
  }

  async list(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<CorrectionLetterRow[]> {
    if (!UUID.test(documentId)) return [];
    return this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.document_id = ${documentId}::uuid ORDER BY l.sequence, l.created_at, l.id`);
  }

  async findById(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null> {
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid`))[0] ?? null;
  }

  async findByKey(tx: DatabaseTransaction, scope: FiscalScope, keyHash: string): Promise<CorrectionLetterRow | null> {
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.idempotency_key_hash = ${keyHash} LIMIT 1`))[0] ?? null;
  }

  async listPending(tx: DatabaseTransaction, scope: FiscalScope, query: { createdBefore: string; limit: number }): Promise<CorrectionLetterRow[]> {
    const limit = Math.min(Math.max(1, Math.trunc(query.limit)), 200);
    return this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.state = 'pendente' AND l.created_at < ${query.createdBefore}::timestamptz
      ORDER BY l.created_at, l.id LIMIT ${limit}`);
  }

  async insertPending(tx: DatabaseTransaction, letter: NewCorrectionLetter): Promise<CorrectionLetterRow | null> {
    const executor = tx as unknown as Executor;
    // SAVEPOINT: o conflito de unicidade não pode abortar a transação inteira de quem chama (ela ainda relê e decide).
    await executor.execute(sql`SAVEPOINT correction_letter_insert`);
    try {
      const result = await executor.execute(sql`
        INSERT INTO public.fiscal_correction_letters (tenant_id, company_id, document_id, sequence, correction_text, changes, idempotency_key_hash,
            request_hash, state, requested_by, created_at)
        VALUES (${letter.tenantId}::uuid, ${letter.companyId}::uuid, ${letter.documentId}::uuid, ${letter.sequence}, ${letter.text},
            ${letter.changes === null ? null : JSON.stringify(letter.changes)}::jsonb, ${letter.keyHash}, ${letter.requestHash}, 'pendente',
            ${letter.requestedBy}, ${letter.createdAt}::timestamptz)
        RETURNING id::text AS id`);
      await executor.execute(sql`RELEASE SAVEPOINT correction_letter_insert`);
      const id = (result.rows[0] as { id: string }).id;
      return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(letter)} AND l.id = ${id}::uuid`))[0] ?? null;
    } catch (error) {
      await executor.execute(sql`ROLLBACK TO SAVEPOINT correction_letter_insert`);
      await executor.execute(sql`RELEASE SAVEPOINT correction_letter_insert`);
      if (pgCode(error) === '23505') return null;
      throw error;
    }
  }

  async reopen(tx: DatabaseTransaction, scope: FiscalScope, id: string, sequence: number): Promise<CorrectionLetterRow | null> {
    const executor = tx as unknown as Executor;
    await executor.execute(sql`SAVEPOINT correction_letter_reopen`);
    try {
      const result = await executor.execute(sql`UPDATE public.fiscal_correction_letters AS l SET state = 'pendente', sequence = ${sequence}, concluded_at = NULL
        WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid AND l.state = 'nao_enviada' RETURNING l.id::text AS id`);
      await executor.execute(sql`RELEASE SAVEPOINT correction_letter_reopen`);
      if (result.rows.length === 0) return null;
      return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid`))[0] ?? null;
    } catch (error) {
      await executor.execute(sql`ROLLBACK TO SAVEPOINT correction_letter_reopen`);
      await executor.execute(sql`RELEASE SAVEPOINT correction_letter_reopen`);
      if (pgCode(error) === '23505') return null;
      throw error;
    }
  }

  async lockPending(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<CorrectionLetterRow | null> {
    if (!UUID.test(id)) return null;
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid AND l.state = 'pendente' FOR UPDATE OF l`))[0] ?? null;
  }

  async conclude(tx: DatabaseTransaction, scope: FiscalScope, id: string, conclusion: CorrectionLetterConclusion): Promise<CorrectionLetterRow | null> {
    const result = await (tx as unknown as Executor).execute(sql`
      UPDATE public.fiscal_correction_letters AS l SET state = ${conclusion.state}, protocol = ${conclusion.protocol ?? null},
        event_id = ${conclusion.eventId ?? null}::uuid, registered_at = ${conclusion.registeredAt ?? null}::timestamptz,
        provider_sequence = ${conclusion.providerSequence ?? null}, rejection_code = ${conclusion.rejection?.code ?? null},
        rejection_message = ${conclusion.rejection?.message ?? null}, concluded_at = ${conclusion.concludedAt}::timestamptz
      WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid AND l.state = 'pendente' RETURNING l.id::text AS id`);
    if (result.rows.length === 0) return null;
    return (await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND l.id = ${id}::uuid`))[0] ?? null;
  }
}

/** Documentos e cartas sobre a MESMA transação `withTenantScope` (dz23_app com RLS da empresa). */
export function postgresCorrectionLetterBackend(database: DatabaseService): CorrectionLetterBackend<DatabaseTransaction> {
  return {
    documents: postgresFiscalIssuanceBackend(database),
    letters: new PostgresCorrectionLetterRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}
