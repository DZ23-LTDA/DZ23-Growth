import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { CardReconError } from './card-reconciliation.types.js';

import type { DatabaseTransaction } from '../database/index.js';
import type {
  AcquirerFileRow,
  AcquirerLineKind,
  AcquirerLineRow,
  CardMethod,
  CardReconScope,
  MatchPatch,
  MatchReason,
  MatchRow,
  MatchRule,
  MatchState,
  MatchView,
  NewMatchRow,
  ParsedAcquirerLine,
} from './card-reconciliation.types.js';

/**
 * F5-D5: leituras e escritas da conciliação de cartões, SEMPRE na transação de quem chama (nenhuma conexão própria). O
 * Postgres usa a RLS da empresa e da unidade (`dz23.business_unit_ids`) — casamento de venda de unidade fora do alcance não
 * aparece; a memória (testes e app de teste) segue a mesma regra e os mesmos índices únicos.
 */

/** Pagamento em cartão lido do PDV (o serviço calcula o dia da venda no fuso da empresa). */
export type CardPaymentRow = {
  saleId: string;
  paymentIndex: number;
  businessUnitId: string | null;
  createdAt: string;
  status: 'concluida' | 'cancelada';
  method: CardMethod;
  installments: number;
  amountCents: number;
  legacy: boolean;
};

export type CardTransactionRef = { id: string; saleId: string; method: CardMethod; amountCents: number; nsu: string; authorizationCode: string; brand: string | null };

export type NewFileRow = Omit<AcquirerFileRow, 'createdAt'>;
export type MatchListQuery = { fileId?: string; state?: MatchState; kind?: AcquirerLineKind; limit: number; cursor?: { createdAt: string; id: string } };

export interface CardReconRepository<Tx> {
  /** Todas as unidades da empresa (o casamento procura venda em qualquer unidade; quem vê o resultado é a RLS). */
  companyUnitIds(tx: Tx, scope: CardReconScope): Promise<string[]>;
  timeZone(tx: Tx, scope: CardReconScope): Promise<string>;
  feeConfig(tx: Tx, scope: CardReconScope): Promise<unknown>;
  fileByKey(tx: Tx, scope: CardReconScope, key: string): Promise<AcquirerFileRow | null>;
  fileBySha(tx: Tx, scope: CardReconScope, sha256: string): Promise<AcquirerFileRow | null>;
  file(tx: Tx, scope: CardReconScope, id: string): Promise<AcquirerFileRow | null>;
  /** Grava o arquivo; `false` = já existe (mesma chave ou mesmo conteúdo, inclusive em corrida). */
  insertFile(tx: Tx, scope: CardReconScope, row: NewFileRow): Promise<boolean>;
  /** Grava as linhas; a mesma linha (chave natural) de outro arquivo é ignorada. Devolve quantas entraram. */
  insertLines(tx: Tx, scope: CardReconScope, fileId: string, lines: readonly (ParsedAcquirerLine & { id: string })[], actorId: string): Promise<number>;
  listFiles(tx: Tx, scope: CardReconScope, limit: number): Promise<AcquirerFileRow[]>;
  /**
   * Linhas do arquivo na ordem do arquivo, com o casamento ATIVO visível (ou `null`). O casamento roda com TODAS as unidades
   * da empresa no escopo, então nada fica escondido dele.
   */
  fileLines(tx: Tx, scope: CardReconScope, fileId: string): Promise<Array<{ line: AcquirerLineRow; active: MatchRow | null }>>;
  /** Pares (venda:pagamento) já desfeitos para cada linha. */
  undonePairs(tx: Tx, scope: CardReconScope, lineIds: readonly string[]): Promise<Map<string, Set<string>>>;
  /** Parcelas tomadas por casamento ativo (`parcelKey`), das vendas dadas. */
  takenParcels(tx: Tx, scope: CardReconScope, saleIds: readonly string[]): Promise<Set<string>>;
  cardPayments(tx: Tx, scope: CardReconScope, range: { from: string; to: string }, limit: number): Promise<CardPaymentRow[]>;
  cardTransactions(tx: Tx, scope: CardReconScope, saleIds: readonly string[]): Promise<CardTransactionRef[]>;
  /** Grava o casamento; `false` = a linha ou a parcela já tem casamento ativo (índice único; corrida). */
  insertMatch(tx: Tx, scope: CardReconScope, row: NewMatchRow): Promise<boolean>;
  /** Casamentos visíveis, travados (`FOR UPDATE`) na ordem do id quando `lock`. */
  matches(tx: Tx, scope: CardReconScope, ids: readonly string[], lock: boolean): Promise<MatchView[]>;
  updateMatch(tx: Tx, scope: CardReconScope, id: string, version: number, patch: MatchPatch, actorId: string): Promise<boolean>;
  listMatches(tx: Tx, scope: CardReconScope, query: MatchListQuery): Promise<MatchView[]>;
  /** Pagamentos em cartão de venda concluída entre `from` e `to` (instantes) SEM linha `venda` casada (ativa e visível). */
  paymentsWithoutSaleLine(tx: Tx, scope: CardReconScope, range: { from: string; to: string }, limit: number): Promise<CardPaymentRow[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export const isCardReconId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const uuidArray = (ids: readonly string[]) => sql`ARRAY[${sql.join(ids.map((id) => sql`${id.toLowerCase()}`), sql`, `)}]::uuid[]`;
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());
const isoOrNull = (value: unknown) => (value === null || value === undefined ? null : iso(value));
const textOrNull = (value: unknown) => (value === null || value === undefined ? null : String(value));
const day = (value: unknown) => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

/** `bigint` do Postgres (texto) → centavos inteiros seguros; nunca `Number` de `numeric` em reais. */
function cents(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`CARD_RECON_CENTS_OUT_OF_RANGE:${String(value)}`);
}
const centsOrNull = (value: unknown) => (value === null || value === undefined ? null : cents(value));

const FILE_COLUMNS = sql.raw(`f.id::text AS id, f.acquirer_document, f.file_name, f.content_sha256, f.size_bytes, f.line_count, f.bank_account_id::text AS bank_account_id,
  f.idempotency_key, f.request_fingerprint, f.created_at, f.created_by`);
const LINE_COLUMNS = sql.raw(`l.id::text AS l_id, l.file_id::text AS l_file_id, l.line_number AS l_line_number, l.kind AS l_kind, l.acquirer_document AS l_acquirer,
  l.merchant_code AS l_merchant, l.sale_date::text AS l_sale_date, l.nsu AS l_nsu, l.authorization_code AS l_authorization, l.brand AS l_brand, l.method AS l_method,
  l.installment_number AS l_number, l.installments_total AS l_total, l.gross_cents::text AS l_gross, l.mdr_fee_cents::text AS l_mdr,
  l.advance_fee_cents::text AS l_advance, l.net_cents::text AS l_net, l.expected_date::text AS l_expected, l.paid_date::text AS l_paid, l.card_last4 AS l_last4`);
const MATCH_COLUMNS = sql.raw(`m.id::text AS m_id, m.business_unit_id::text AS m_unit, m.line_id::text AS m_line_id, m.kind AS m_kind,
  m.installment_number AS m_number, m.sale_id::text AS m_sale_id, m.payment_index AS m_payment_index, m.card_transaction_id::text AS m_card_transaction_id,
  m.rule AS m_rule, m.state AS m_state, m.reasons AS m_reasons, m.confidence AS m_confidence, m.expected_gross_cents::text AS m_expected,
  m.difference_cents::text AS m_difference, m.contracted_fee_cents::text AS m_contracted, m.fee_difference_cents::text AS m_fee_difference,
  m.legacy_rounding AS m_legacy, m.confirmed_at AS m_confirmed_at, m.confirmed_by AS m_confirmed_by, m.card_account_id::text AS m_card_account,
  m.bank_account_id::text AS m_bank_account, m.expense_cents::text AS m_expense, m.fee_document_id::text AS m_fee_document,
  m.fee_settlement_id::text AS m_fee_settlement, m.transfer_id::text AS m_transfer, m.undone_at AS m_undone_at, m.undone_by AS m_undone_by,
  m.undo_reason AS m_undo_reason, m.version AS m_version, m.created_at AS m_created_at, m.created_by AS m_created_by`);

function fileOf(row: Record<string, unknown>): AcquirerFileRow {
  return {
    id: String(row.id), acquirerDocument: String(row.acquirer_document), fileName: String(row.file_name), contentSha256: String(row.content_sha256),
    sizeBytes: Number(row.size_bytes), lineCount: Number(row.line_count), bankAccountId: textOrNull(row.bank_account_id), idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint), createdAt: iso(row.created_at), createdBy: String(row.created_by),
  };
}

function lineOf(row: Record<string, unknown>): AcquirerLineRow {
  return {
    id: String(row.l_id), fileId: String(row.l_file_id), lineNumber: Number(row.l_line_number), kind: row.l_kind as AcquirerLineKind, acquirerDocument: String(row.l_acquirer),
    merchantCode: String(row.l_merchant), saleDate: String(row.l_sale_date), nsu: String(row.l_nsu), authorizationCode: String(row.l_authorization), brand: String(row.l_brand),
    method: row.l_method as CardMethod, installmentNumber: Number(row.l_number), installmentsTotal: Number(row.l_total), grossCents: cents(row.l_gross),
    mdrFeeCents: cents(row.l_mdr), advanceFeeCents: cents(row.l_advance), netCents: cents(row.l_net), expectedDate: day(row.l_expected), paidDate: day(row.l_paid),
    cardLast4: textOrNull(row.l_last4),
  };
}

function reasonsOf(value: unknown): MatchReason[] {
  if (Array.isArray(value)) return value.map(String) as MatchReason[];
  if (typeof value === 'string') return value.replace(/^\{|\}$/gu, '').split(',').filter((item) => item !== '') as MatchReason[];
  return [];
}

function matchOf(row: Record<string, unknown>): MatchRow {
  return {
    id: String(row.m_id), businessUnitId: textOrNull(row.m_unit), lineId: String(row.m_line_id), kind: row.m_kind as AcquirerLineKind, installmentNumber: Number(row.m_number),
    saleId: textOrNull(row.m_sale_id), paymentIndex: row.m_payment_index === null || row.m_payment_index === undefined ? null : Number(row.m_payment_index),
    cardTransactionId: textOrNull(row.m_card_transaction_id), rule: row.m_rule as MatchRule, state: row.m_state as MatchState, reasons: reasonsOf(row.m_reasons),
    confidence: Number(row.m_confidence), expectedGrossCents: centsOrNull(row.m_expected), differenceCents: cents(row.m_difference),
    contractedFeeCents: centsOrNull(row.m_contracted), feeDifferenceCents: centsOrNull(row.m_fee_difference), legacyRounding: row.m_legacy === true,
    confirmedAt: isoOrNull(row.m_confirmed_at), confirmedBy: textOrNull(row.m_confirmed_by), cardAccountId: textOrNull(row.m_card_account),
    bankAccountId: textOrNull(row.m_bank_account), expenseCents: centsOrNull(row.m_expense), feeDocumentId: textOrNull(row.m_fee_document),
    feeSettlementId: textOrNull(row.m_fee_settlement), transferId: textOrNull(row.m_transfer), undoneAt: isoOrNull(row.m_undone_at), undoneBy: textOrNull(row.m_undone_by),
    undoReason: textOrNull(row.m_undo_reason), version: Number(row.m_version), createdAt: iso(row.m_created_at), createdBy: String(row.m_created_by),
  };
}

function paymentOf(row: Record<string, unknown>): CardPaymentRow {
  const installments = row.installments === null || row.installments === undefined ? 1 : Number.parseInt(String(row.installments), 10);
  return {
    saleId: String(row.sale_id), paymentIndex: Number(row.payment_index), businessUnitId: textOrNull(row.business_unit_id), createdAt: iso(row.created_at),
    status: row.status === 'cancelada' ? 'cancelada' : 'concluida', method: row.method as CardMethod,
    installments: Number.isSafeInteger(installments) && installments >= 1 ? installments : 1, amountCents: cents(row.amount_cents), legacy: row.v2 !== true,
  };
}

/** Pagamentos do PDV com o índice na venda (todas as formas contam para o índice; só cartão sai). */
const PAYMENTS = (scope: CardReconScope) => sql`
  SELECT s.id::text AS sale_id, s.business_unit_id::text AS business_unit_id, s.created_at, s.status, p.method, p.amount_cents::text AS amount_cents,
         p.installments::text AS installments, p.payment_index,
         EXISTS (SELECT 1 FROM public.pos_finalize_idempotency AS f WHERE f.tenant_id = s.tenant_id AND f.company_id = s.company_id AND f.sale_id = s.id
                   AND f.idempotency_key LIKE 'pos-v2:%') AS v2
    FROM public.pos_sales AS s
    JOIN (SELECT pay.sale_id, pay.method, pay.amount_cents, pay.installments,
                 (pg_catalog.row_number() OVER (PARTITION BY pay.sale_id ORDER BY pay.created_at, pay.id) - 1)::int AS payment_index
            FROM public.pos_sale_payments AS pay
           WHERE pay.tenant_id = ${scope.tenantId} AND pay.company_id = ${scope.companyId}) AS p ON p.sale_id = s.id
   WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.deleted_at IS NULL AND p.method IN ('debito', 'credito')`;

export class PostgresCardReconRepository implements CardReconRepository<DatabaseTransaction> {
  async companyUnitIds(tx: DatabaseTransaction, scope: CardReconScope): Promise<string[]> {
    const result = await tx.execute(sql`SELECT u.id::text AS id FROM public.business_units AS u
      WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} ORDER BY u.id`);
    return (result.rows as Array<{ id: string }>).map((row) => String(row.id));
  }

  timeZone(tx: DatabaseTransaction, scope: CardReconScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async feeConfig(tx: DatabaseTransaction, scope: CardReconScope): Promise<unknown> {
    const result = await tx.execute(sql`SELECT card_fee_ppm FROM public.pos_settings WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} LIMIT 1`);
    return (result.rows[0] as { card_fee_ppm?: unknown } | undefined)?.card_fee_ppm ?? null;
  }

  private async oneFile(tx: DatabaseTransaction, scope: CardReconScope, where: ReturnType<typeof sql>): Promise<AcquirerFileRow | null> {
    const result = await tx.execute(sql`SELECT ${FILE_COLUMNS} FROM public.card_acquirer_files AS f
      WHERE f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} AND ${where} LIMIT 1`);
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? fileOf(row) : null;
  }

  fileByKey(tx: DatabaseTransaction, scope: CardReconScope, key: string) {
    return this.oneFile(tx, scope, sql`f.idempotency_key = ${key}`);
  }

  fileBySha(tx: DatabaseTransaction, scope: CardReconScope, sha256: string) {
    return this.oneFile(tx, scope, sql`f.content_sha256 = ${sha256}`);
  }

  async file(tx: DatabaseTransaction, scope: CardReconScope, id: string) {
    return isCardReconId(id) ? this.oneFile(tx, scope, sql`f.id = ${id.toLowerCase()}::uuid`) : null;
  }

  async insertFile(tx: DatabaseTransaction, scope: CardReconScope, row: NewFileRow): Promise<boolean> {
    const result = await tx.execute(sql`
      INSERT INTO public.card_acquirer_files (id, tenant_id, company_id, acquirer_document, file_name, content_sha256, size_bytes, line_count, bank_account_id,
        idempotency_key, request_fingerprint, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.acquirerDocument}, ${row.fileName}, ${row.contentSha256}, ${row.sizeBytes}, ${row.lineCount},
        ${row.bankAccountId}::uuid, ${row.idempotencyKey}, ${row.requestFingerprint}, ${row.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id`);
    return result.rows.length > 0;
  }

  async insertLines(tx: DatabaseTransaction, scope: CardReconScope, fileId: string, lines: readonly (ParsedAcquirerLine & { id: string })[], actorId: string): Promise<number> {
    let inserted = 0;
    for (let start = 0; start < lines.length; start += 500) {
      const chunk = lines.slice(start, start + 500);
      const values = chunk.map((line) => sql`(${line.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${fileId}::uuid, ${line.lineNumber}, ${line.kind}, ${line.acquirerDocument},
        ${line.merchantCode}, ${line.saleDate}::date, ${line.nsu}, ${line.authorizationCode}, ${line.brand}, ${line.method}, ${line.installmentNumber}, ${line.installmentsTotal},
        ${line.grossCents}, ${line.mdrFeeCents}, ${line.advanceFeeCents}, ${line.netCents}, ${line.expectedDate}::date, ${line.paidDate}::date, ${line.cardLast4}, ${actorId})`);
      const result = await tx.execute(sql`
        INSERT INTO public.card_acquirer_lines (id, tenant_id, company_id, file_id, line_number, kind, acquirer_document, merchant_code, sale_date, nsu, authorization_code,
          brand, method, installment_number, installments_total, gross_cents, mdr_fee_cents, advance_fee_cents, net_cents, expected_date, paid_date, card_last4, created_by)
        VALUES ${sql.join(values, sql`, `)}
        ON CONFLICT (tenant_id, company_id, acquirer_document, kind, nsu, authorization_code, installment_number) DO NOTHING
        RETURNING id::text AS id`);
      inserted += result.rows.length;
    }
    return inserted;
  }

  async listFiles(tx: DatabaseTransaction, scope: CardReconScope, limit: number): Promise<AcquirerFileRow[]> {
    const result = await tx.execute(sql`SELECT ${FILE_COLUMNS} FROM public.card_acquirer_files AS f
      WHERE f.tenant_id = ${scope.tenantId} AND f.company_id = ${scope.companyId} ORDER BY f.created_at DESC, f.id DESC LIMIT ${limit}`);
    return (result.rows as Array<Record<string, unknown>>).map(fileOf);
  }

  async fileLines(tx: DatabaseTransaction, scope: CardReconScope, fileId: string) {
    const lines = await tx.execute(sql`SELECT ${LINE_COLUMNS} FROM public.card_acquirer_lines AS l
      WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.file_id = ${fileId}::uuid ORDER BY l.line_number, l.id`);
    const matches = await tx.execute(sql`SELECT ${MATCH_COLUMNS} FROM public.card_reconciliation_matches AS m
      JOIN public.card_acquirer_lines AS l ON l.tenant_id = m.tenant_id AND l.company_id = m.company_id AND l.id = m.line_id
      WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND l.file_id = ${fileId}::uuid AND m.undone_at IS NULL ORDER BY m.id`);
    const active = new Map((matches.rows as Array<Record<string, unknown>>).map((row) => [String(row.m_line_id), matchOf(row)]));
    return (lines.rows as Array<Record<string, unknown>>).map((row) => {
      const line = lineOf(row);
      return { line, active: active.get(line.id) ?? null };
    });
  }

  async undonePairs(tx: DatabaseTransaction, scope: CardReconScope, lineIds: readonly string[]): Promise<Map<string, Set<string>>> {
    const map = new Map<string, Set<string>>();
    if (lineIds.length === 0) return map;
    const result = await tx.execute(sql`SELECT m.line_id::text AS line_id, m.sale_id::text AS sale_id, m.payment_index FROM public.card_reconciliation_matches AS m
      WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.undone_at IS NOT NULL AND m.sale_id IS NOT NULL
        AND m.line_id = ANY (${uuidArray(lineIds)})`);
    for (const row of result.rows as Array<{ line_id: string; sale_id: string; payment_index: number }>) {
      const set = map.get(row.line_id) ?? new Set<string>();
      set.add(`${row.sale_id.toLowerCase()}:${Number(row.payment_index)}`);
      map.set(row.line_id, set);
    }
    return map;
  }

  async takenParcels(tx: DatabaseTransaction, scope: CardReconScope, saleIds: readonly string[]): Promise<Set<string>> {
    if (saleIds.length === 0) return new Set();
    const result = await tx.execute(sql`SELECT m.sale_id::text AS sale_id, m.payment_index, m.kind, m.installment_number FROM public.card_reconciliation_matches AS m
      WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.undone_at IS NULL AND m.sale_id = ANY (${uuidArray(saleIds)})`);
    return new Set((result.rows as Array<{ sale_id: string; payment_index: number; kind: string; installment_number: number }>)
      .map((row) => `${row.sale_id.toLowerCase()}:${Number(row.payment_index)}:${row.kind}:${Number(row.installment_number)}`));
  }

  async cardPayments(tx: DatabaseTransaction, scope: CardReconScope, range: { from: string; to: string }, limit: number): Promise<CardPaymentRow[]> {
    const result = await tx.execute(sql`${PAYMENTS(scope)}
      AND s.created_at >= ${range.from}::timestamptz AND s.created_at < ${range.to}::timestamptz
      ORDER BY s.created_at, s.id, p.payment_index LIMIT ${limit}`);
    return (result.rows as Array<Record<string, unknown>>).map(paymentOf);
  }

  async cardTransactions(tx: DatabaseTransaction, scope: CardReconScope, saleIds: readonly string[]): Promise<CardTransactionRef[]> {
    if (saleIds.length === 0) return [];
    const result = await tx.execute(sql`SELECT t.id::text AS id, t.sale_id::text AS sale_id, t.method, t.amount_cents::text AS amount_cents, t.nsu, t.authorization_code, t.brand
      FROM public.pos_card_transactions AS t
      WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.sale_id = ANY (${uuidArray(saleIds)})
        AND t.status IN ('aprovada', 'cancelada') AND t.nsu IS NOT NULL AND t.authorization_code IS NOT NULL
      ORDER BY t.sale_id, t.created_at, t.id`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id), saleId: String(row.sale_id), method: row.method as CardMethod, amountCents: cents(row.amount_cents), nsu: String(row.nsu),
      authorizationCode: String(row.authorization_code), brand: textOrNull(row.brand),
    }));
  }

  async insertMatch(tx: DatabaseTransaction, scope: CardReconScope, row: NewMatchRow): Promise<boolean> {
    const reasons = sql`ARRAY[${sql.join(row.reasons.map((reason) => sql`${reason}`), sql`, `)}]::text[]`;
    const result = await tx.execute(sql`
      INSERT INTO public.card_reconciliation_matches (id, tenant_id, company_id, line_id, kind, installment_number, sale_id, payment_index, card_transaction_id, rule, state,
        reasons, confidence, expected_gross_cents, difference_cents, contracted_fee_cents, fee_difference_cents, legacy_rounding, created_by, updated_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.lineId}::uuid, ${row.kind}, ${row.installmentNumber}, ${row.saleId}::uuid, ${row.paymentIndex},
        ${row.cardTransactionId}::uuid, ${row.rule}, ${row.state}, ${row.reasons.length > 0 ? reasons : sql`'{}'::text[]`}, ${row.confidence}, ${row.expectedGrossCents},
        ${row.differenceCents}, ${row.contractedFeeCents}, ${row.feeDifferenceCents}, ${row.legacyRounding}, ${row.createdBy}, ${row.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id`);
    return result.rows.length > 0;
  }

  async matches(tx: DatabaseTransaction, scope: CardReconScope, ids: readonly string[], lock: boolean): Promise<MatchView[]> {
    const wanted = [...new Set(ids.filter(isCardReconId).map((id) => id.toLowerCase()))].sort();
    if (wanted.length === 0) return [];
    const result = await tx.execute(sql`SELECT ${MATCH_COLUMNS}, ${LINE_COLUMNS} FROM public.card_reconciliation_matches AS m
      JOIN public.card_acquirer_lines AS l ON l.tenant_id = m.tenant_id AND l.company_id = m.company_id AND l.id = m.line_id
      WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.id = ANY (${uuidArray(wanted)})
      ORDER BY m.id${lock ? sql` FOR UPDATE OF m` : sql``}`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({ ...matchOf(row), line: lineOf(row) }));
  }

  async updateMatch(tx: DatabaseTransaction, scope: CardReconScope, id: string, version: number, patch: MatchPatch, actorId: string): Promise<boolean> {
    const sets = [sql`version = version + 1`, sql`updated_by = ${actorId}`];
    const column = (name: string, value: unknown, cast = '') => sets.push(sql`${sql.raw(name)} = ${value}${sql.raw(cast)}`);
    if (patch.confirmedAt !== undefined) column('confirmed_at', patch.confirmedAt, '::timestamptz');
    if (patch.confirmedBy !== undefined) column('confirmed_by', patch.confirmedBy);
    if (patch.cardAccountId !== undefined) column('card_account_id', patch.cardAccountId, '::uuid');
    if (patch.bankAccountId !== undefined) column('bank_account_id', patch.bankAccountId, '::uuid');
    if (patch.expenseCents !== undefined) column('expense_cents', patch.expenseCents);
    if (patch.feeDocumentId !== undefined) column('fee_document_id', patch.feeDocumentId, '::uuid');
    if (patch.feeSettlementId !== undefined) column('fee_settlement_id', patch.feeSettlementId, '::uuid');
    if (patch.transferId !== undefined) column('transfer_id', patch.transferId, '::uuid');
    if (patch.undoneAt !== undefined) column('undone_at', patch.undoneAt, '::timestamptz');
    if (patch.undoneBy !== undefined) column('undone_by', patch.undoneBy);
    if (patch.undoReason !== undefined) column('undo_reason', patch.undoReason);
    const result = await tx.execute(sql`UPDATE public.card_reconciliation_matches SET ${sql.join(sets, sql`, `)}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND version = ${version} RETURNING id::text AS id`);
    return result.rows.length > 0;
  }

  async listMatches(tx: DatabaseTransaction, scope: CardReconScope, query: MatchListQuery): Promise<MatchView[]> {
    const filters = [sql`m.tenant_id = ${scope.tenantId}`, sql`m.company_id = ${scope.companyId}`, sql`m.undone_at IS NULL`];
    if (query.fileId) filters.push(sql`l.file_id = ${query.fileId}::uuid`);
    if (query.state) filters.push(sql`m.state = ${query.state}`);
    if (query.kind) filters.push(sql`m.kind = ${query.kind}`);
    if (query.cursor) filters.push(sql`(m.created_at, m.id) < (${query.cursor.createdAt}::timestamptz, ${query.cursor.id}::uuid)`);
    const result = await tx.execute(sql`SELECT ${MATCH_COLUMNS}, ${LINE_COLUMNS} FROM public.card_reconciliation_matches AS m
      JOIN public.card_acquirer_lines AS l ON l.tenant_id = m.tenant_id AND l.company_id = m.company_id AND l.id = m.line_id
      WHERE ${sql.join(filters, sql` AND `)} ORDER BY m.created_at DESC, m.id DESC LIMIT ${query.limit}`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({ ...matchOf(row), line: lineOf(row) }));
  }

  async paymentsWithoutSaleLine(tx: DatabaseTransaction, scope: CardReconScope, range: { from: string; to: string }, limit: number): Promise<CardPaymentRow[]> {
    const result = await tx.execute(sql`${PAYMENTS(scope)}
      AND s.status = 'concluida' AND s.created_at >= ${range.from}::timestamptz AND s.created_at < ${range.to}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM public.card_reconciliation_matches AS m WHERE m.tenant_id = s.tenant_id AND m.company_id = s.company_id AND m.sale_id = s.id
                        AND m.payment_index = p.payment_index AND m.kind = 'venda' AND m.undone_at IS NULL)
      ORDER BY s.created_at, s.id, p.payment_index LIMIT ${limit}`);
    return (result.rows as Array<Record<string, unknown>>).map(paymentOf);
  }
}

/** Tradução das recusas do banco que o usuário pode provocar (corrida, versão); o resto sobe como está. */
export function translateCardReconError(error: unknown): unknown {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  const hint = (error as { hint?: unknown; cause?: { hint?: unknown } } | null)?.hint ?? (error as { cause?: { hint?: unknown } } | null)?.cause?.hint;
  if (code === '40P01' || code === '40001' || hint === 'DZ23_CARD_RECONCILIATION_VERSION') return new CardReconError('CARD_RECONCILIATION_CONCURRENT_UPDATE');
  return error;
}
