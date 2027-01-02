/**
 * F4-D4: repositório dos documentos fiscais v2 em `public.fiscal_documents` (expand da migração 20261210000550) e dos
 * eventos em `public.fiscal_document_events` (só-inserção). Roda na transação de quem chama, aberta por
 * `withTenantScope` (dz23_app com RLS da empresa).
 *
 * - Só linhas `model_version = 2` (o caminho antigo `fiscal-focus/*` continua gravando `model_version = 1` até a L1).
 * - Reserva com `ON CONFLICT DO NOTHING`: chave de idempotência, referência, tentativa e "uma viva por origem" (índice
 *   UNIQUE parcial) cobrem o clique duplo e a concorrência; quem perde relê e decide (replay ou 409).
 * - Troca de estado com a versão da linha esperada (`row_version`): duas reconsultas ao mesmo tempo não se atropelam; o
 *   gatilho do banco confere a transição, a prova do modelo e o incremento da versão.
 * - Chamada ao provedor registrada em `fiscal_audit_events` (sem payload nem credencial).
 */

import { sql } from 'drizzle-orm';

import { escapeLikePattern } from '../../search/search-text.js';
import { centsFromDb } from '../db-cents.js';
import { otherEnvironments, totalsEnvironment } from './environment-totals.js';
import { FiscalIssuanceError } from './fiscal-document.types.js';
import { PENDING_FISCAL_STATUSES } from './state-machine.js';

import type { AuthorityDivergence, AuthorityDivergenceRecord } from './authority-values.js';
import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type {
  CanonicalFiscalStatus,
  FiscalDocumentCounters,
  FiscalDocumentEvent,
  FiscalDocumentEventKind,
  FiscalDocumentEventResult,
  FiscalDocumentListQuery,
  FiscalDocumentOutcomePatch,
  FiscalDocumentRow,
  FiscalDocumentType,
  FiscalEnvironment,
  FiscalOriginKind,
  FiscalPurpose,
  FiscalReformTaxes,
  FiscalScope,
} from './fiscal-document.types.js';

export interface FiscalOriginKey {
  originKind: FiscalOriginKind;
  originId: string;
  type: FiscalDocumentType;
  purpose: FiscalPurpose;
}

/**
 * F4-FIX-O7 (item 1): `providerSequence` = o nSeqEvento do evento no emissor (da prova), gravado com o evento registrado; a
 * rotina do arquivo fiscal baixa o XML do evento por ele. Fica só na linha (não vai na linha do tempo da API).
 */
export type NewFiscalDocumentEvent = Omit<FiscalDocumentEvent, 'id' | 'sequence'> & { providerSequence?: number | null };

export interface FiscalProviderCallRecord {
  documentId: string;
  providerId: string;
  type: FiscalDocumentType;
  reference: string;
  /** F4-E1: `cancel` (pedido de cancelamento). */
  operation: 'issue' | 'consult' | 'cancel';
  outcome: 'success' | 'failure';
  httpStatus: number | null;
  errorCode: string | null;
  actorId: string;
  requestId: string | null;
}

export interface FiscalDocumentListResult {
  rows: FiscalDocumentRow[];
  total: number;
  counters: FiscalDocumentCounters;
}

/**
 * FIX-CODEX-O6 (C9): obrigação de devolver a cota gasta por uma tentativa que não chegou ao emissor, gravada na MESMA
 * transação que leva a nota a `erro_envio`. Uma por consumo (`consumptionKey` = instante da reserva ou do reenvio).
 */
export type FiscalQuotaRefundReason = 'nao_enviada' | 'nao_localizada';

export interface FiscalQuotaRefund {
  id: string;
  documentId: string;
  consumptionKey: string;
  reason: FiscalQuotaRefundReason;
  attempts: number;
  nextAttemptAt: string;
  refundedAt: string | null;
}

export interface FiscalDocumentRepository<Tx = unknown> {
  /** `owner` = "só os seus" (dono da operação de origem). */
  findById(tx: Tx, scope: FiscalScope, id: string, owner?: string): Promise<FiscalDocumentRow | null>;
  findByIdempotencyKey(tx: Tx, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null>;
  /** F4-E1: nota cujo pedido de cancelamento usou esta chave (hash), na empresa inteira. */
  findByCancelKey(tx: Tx, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null>;
  findLiveByOrigin(tx: Tx, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null>;
  findLatestAttempt(tx: Tx, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null>;
  /** `false` = conflito (chave, referência, tentativa ou nota viva): quem chama relê. */
  insertReservation(tx: Tx, row: FiscalDocumentRow): Promise<boolean>;
  /** `null` = a linha mudou desde a leitura (versão diferente) ou não existe. */
  applyOutcome(tx: Tx, scope: FiscalScope, id: string, expectedRowVersion: number, patch: FiscalDocumentOutcomePatch, at: Date): Promise<FiscalDocumentRow | null>;
  list(tx: Tx, scope: FiscalScope, query: FiscalDocumentListQuery, owner?: string): Promise<FiscalDocumentListResult>;
  dueForRecheck(tx: Tx, scope: FiscalScope, now: Date, limit: number): Promise<FiscalDocumentRow[]>;
  appendEvent(tx: Tx, scope: FiscalScope, event: NewFiscalDocumentEvent): Promise<FiscalDocumentEvent>;
  listEvents(tx: Tx, scope: FiscalScope, documentId: string): Promise<FiscalDocumentEvent[]>;
  recordProviderCall(tx: Tx, scope: FiscalScope, call: FiscalProviderCallRecord): Promise<void>;
  /** F4-102: grava as diferenças ainda não gravadas da nota (uma por campo) e devolve só as novas. */
  recordAuthorityDivergences(tx: Tx, scope: FiscalScope, documentId: string, divergences: readonly AuthorityDivergence[], at: Date): Promise<AuthorityDivergence[]>;
  listAuthorityDivergences(tx: Tx, scope: FiscalScope, documentId: string): Promise<AuthorityDivergenceRecord[]>;
  /** F4-102: marca as diferenças em aberto como conferidas; devolve quantas mudaram. */
  reviewAuthorityDivergences(tx: Tx, scope: FiscalScope, documentId: string, review: { by: string; at: Date }): Promise<number>;
  /** F4-E5: corpo CIFRADO da primeira transmissão (só o reenvio com a mesma referência lê); `null` = não guardado. */
  findProviderRequest(tx: Tx, scope: FiscalScope, id: string): Promise<Record<string, unknown> | null>;
  /** F4-E5: apaga o corpo guardado de uma nota já final (retenção LGPD: substituída por tentativa nova). */
  clearProviderRequest(tx: Tx, scope: FiscalScope, id: string, expectedRowVersion: number, at: Date): Promise<boolean>;
  /** F4-H5: notas com o corpo cifrado guardado desde antes de `before` (prazo máximo de guarda), as mais antigas primeiro. */
  staleProviderRequests(tx: Tx, scope: FiscalScope, before: Date, limit: number): Promise<Array<{ id: string; rowVersion: number }>>;
  /** FIX-CODEX-O6 (C9): grava a obrigação de devolver a cota (idempotente por nota + consumo). */
  recordQuotaRefund(tx: Tx, scope: FiscalScope, input: { documentId: string; consumptionKey: string; reason: FiscalQuotaRefundReason; at: Date; actorId: string }): Promise<void>;
  /**
   * FIX-CODEX-O6 (C9): toma as obrigações vencidas (ainda não devolvidas) e as reserva até `leaseUntil` (tentativa + 1): duas
   * rodadas ao mesmo tempo nunca tomam a mesma. `documentId` = só as da nota.
   */
  claimQuotaRefunds(tx: Tx, scope: FiscalScope, input: { now: Date; leaseUntil: Date; limit: number; documentId?: string; actorId: string }): Promise<FiscalQuotaRefund[]>;
  /** FIX-CODEX-O6 (C9): devolvida (`refundedAt`) ou falhou (código e próxima tentativa). `actorId` = quem cumpriu (achado 9). */
  finishQuotaRefund(tx: Tx, scope: FiscalScope, id: string, result: ({ refundedAt: Date } | { errorCode: string; nextAttemptAt: Date }) & { actorId: string; at: Date }): Promise<void>;
}

export interface FiscalIssuanceBackend<Tx = unknown> {
  readonly repository: FiscalDocumentRepository<Tx>;
  transaction<T>(scope: FiscalScope, work: (tx: Tx) => Promise<T>): Promise<T>;
}

export function postgresFiscalIssuanceBackend(database: DatabaseService): FiscalIssuanceBackend<DatabaseTransaction> {
  return {
    repository: new PostgresFiscalDocumentRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; type: string; reference: string; issue_idempotency_key_hash: string; issue_request_hash: string;
  provider_status: string; provider_http_status: number; provider_response: Record<string, unknown>; provider_id: string; created_by: string;
  created_at: string; updated_at: string; establishment_id: string; environment: string; authority: string; purpose: string; origin_kind: string;
  origin_id: string; origin_owner_id: string; attempt: number; replaces_reference: string | null; replaces_document_id: string | null;
  canonical_status: string; access_key: string | null; number: string | null; series: string | null; verification_code: string | null;
  protocol: string | null; authorized_at: string | null; processed_at: string | null; authority_status_code: string | null;
  authority_environment: string | null; fact_date: string; calculation_id: string; document_cents: string; withheld_cents: string;
  expected_net_cents: string; payable_cents: string | null; recipient_party_id: string | null; referenced_document_id: string | null; preview_hash: string;
  standing_approval_id: string | null; rejection_code: string | null; rejection_message: string | null; row_version: number;
  pending_since: string | null; next_check_at: string | null; check_count: number; recheck_alert_at: string | null; last_checked_at: string | null;
  cancel_idempotency_key_hash: string | null; cancel_request_hash: string | null; cancelled_at: string | null; provider_connection_ref: string | null;
  has_provider_request: boolean; time_zone: string | null;
};

const iso = (column: string) => sql.raw(`pg_catalog.to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

const SELECT = sql`SELECT d.id::text AS id, d.tenant_id::text AS tenant_id, d.company_id::text AS company_id, d.type, d.reference,
  d.issue_idempotency_key_hash, d.issue_request_hash, d.provider_status, d.provider_http_status, d.provider_response, d.provider_id, d.created_by,
  ${iso('d.created_at')} AS created_at, ${iso('d.updated_at')} AS updated_at, d.establishment_id::text AS establishment_id, d.environment, d.authority,
  d.purpose, d.origin_kind, d.origin_id, d.origin_owner_id, d.attempt, d.replaces_reference, d.replaces_document_id::text AS replaces_document_id,
  d.canonical_status, d.access_key, d.number, d.series, d.verification_code, d.protocol, ${iso('d.authorized_at')} AS authorized_at,
  ${iso('d.processed_at')} AS processed_at, d.authority_status_code, d.authority_environment, d.fact_date::text AS fact_date,
  d.calculation_id::text AS calculation_id, d.document_cents::text AS document_cents, d.withheld_cents::text AS withheld_cents,
  d.expected_net_cents::text AS expected_net_cents, d.payable_cents::text AS payable_cents, d.recipient_party_id::text AS recipient_party_id,
  d.referenced_document_id::text AS referenced_document_id, d.preview_hash, d.standing_approval_id::text AS standing_approval_id,
  d.rejection_code, d.rejection_message, d.row_version, ${iso('d.pending_since')} AS pending_since, ${iso('d.next_check_at')} AS next_check_at,
  d.check_count, ${iso('d.recheck_alert_at')} AS recheck_alert_at, ${iso('d.last_checked_at')} AS last_checked_at,
  d.cancel_idempotency_key_hash, d.cancel_request_hash, ${iso('d.cancelled_at')} AS cancelled_at, d.provider_connection_ref,
  (d.provider_request IS NOT NULL) AS has_provider_request,
  (SELECT e.time_zone FROM public.company_establishments AS e WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.id = d.establishment_id) AS time_zone
  FROM public.fiscal_documents AS d`;

function fromRow(row: DbRow): FiscalDocumentRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    companyId: row.company_id,
    establishmentId: row.establishment_id,
    timeZone: row.time_zone,
    providerId: row.provider_id as FiscalDocumentRow['providerId'],
    environment: row.environment as FiscalDocumentRow['environment'],
    authority: row.authority as FiscalDocumentRow['authority'],
    type: row.type as FiscalDocumentType,
    purpose: row.purpose as FiscalPurpose,
    origin: { kind: row.origin_kind as FiscalOriginKind, id: row.origin_id },
    originOwnerId: row.origin_owner_id,
    attempt: row.attempt,
    reference: row.reference,
    replacesReference: row.replaces_reference,
    replacesDocumentId: row.replaces_document_id,
    status: row.canonical_status as CanonicalFiscalStatus,
    providerStatus: row.provider_status,
    providerHttpStatus: row.provider_http_status,
    providerResponse: row.provider_response ?? {},
    accessKey: row.access_key,
    number: row.number,
    series: row.series,
    verificationCode: row.verification_code,
    protocol: row.protocol,
    authorizedAt: row.authorized_at,
    processedAt: row.processed_at,
    authorityStatusCode: row.authority_status_code,
    authorityEnvironment: row.authority_environment === '1' || row.authority_environment === '2' ? row.authority_environment : null,
    factDate: row.fact_date,
    calculationId: row.calculation_id,
    previewHash: row.preview_hash,
    totals: { documentCents: Number(row.document_cents), withheldCents: Number(row.withheld_cents), expectedNetCents: Number(row.expected_net_cents),
      ...(row.payable_cents === null ? {} : { payableCents: Number(row.payable_cents) }) },
    recipientPartyId: row.recipient_party_id,
    referencedDocumentId: row.referenced_document_id,
    standingApprovalId: row.standing_approval_id,
    rejection: row.rejection_code ? { code: row.rejection_code, message: row.rejection_message ?? '' } : null,
    recheck: { pendingSince: row.pending_since, nextCheckAt: row.next_check_at, checkCount: row.check_count, alertAt: row.recheck_alert_at, lastCheckedAt: row.last_checked_at },
    issueIdempotencyKeyHash: row.issue_idempotency_key_hash,
    issueRequestHash: row.issue_request_hash,
    rowVersion: row.row_version,
    cancelIdempotencyKeyHash: row.cancel_idempotency_key_hash ?? null,
    cancelRequestHash: row.cancel_request_hash ?? null,
    cancelledAt: row.cancelled_at ?? null,
    providerConnectionRef: row.provider_connection_ref ?? null,
    providerRequestStored: row.has_provider_request === true,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const scopeWhere = (scope: FiscalScope) => sql`d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.model_version = 2`;
const ownerWhere = (owner?: string) => (owner === undefined ? sql`` : sql` AND d.origin_owner_id = ${owner}`);
const originWhere = (key: FiscalOriginKey) =>
  sql` AND d.origin_kind = ${key.originKind} AND d.origin_id = ${key.originId} AND d.type = ${key.type} AND d.purpose = ${key.purpose}`;
const LIVE_SQL = sql.raw(`ARRAY['rascunho', 'enviando', 'processando', 'autorizada', 'cancelamento_pendente', 'situacao_incerta', 'em_contingencia']`);
const PENDING_SQL = sql.raw(`ARRAY[${PENDING_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]`);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function pgCode(error: unknown): { code: string | undefined; constraint: string | undefined } {
  const value = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  return { code: value?.code ?? value?.cause?.code, constraint: value?.constraint ?? value?.cause?.constraint };
}

export class PostgresFiscalDocumentRepository implements FiscalDocumentRepository<DatabaseTransaction> {
  private async one(tx: DatabaseTransaction, query: SQL): Promise<FiscalDocumentRow | null> {
    const result = await (tx as unknown as Executor).execute(query);
    const row = result.rows[0] as DbRow | undefined;
    return row ? fromRow(row) : null;
  }

  async findById(tx: DatabaseTransaction, scope: FiscalScope, id: string, owner?: string): Promise<FiscalDocumentRow | null> {
    if (!UUID.test(id)) return null;
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND d.id = ${id}::uuid${ownerWhere(owner)}`);
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null> {
    // A chave é única na empresa inteira (inclusive o caminho antigo): uma linha antiga com a mesma chave é conflito.
    const result = await (tx as unknown as Executor).execute(sql`SELECT d.model_version FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.issue_idempotency_key_hash = ${keyHash}`);
    const found = result.rows[0] as { model_version: number } | undefined;
    if (found && Number(found.model_version) !== 2) throw new FiscalIssuanceError('FISCAL_IDEMPOTENCY_CONFLICT');
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND d.issue_idempotency_key_hash = ${keyHash}`);
  }

  async findByCancelKey(tx: DatabaseTransaction, scope: FiscalScope, keyHash: string): Promise<FiscalDocumentRow | null> {
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND d.cancel_idempotency_key_hash = ${keyHash} LIMIT 1`);
  }

  async findLiveByOrigin(tx: DatabaseTransaction, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null> {
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)}${originWhere(key)} AND d.canonical_status = ANY (${LIVE_SQL}) LIMIT 1`);
  }

  async findLatestAttempt(tx: DatabaseTransaction, scope: FiscalScope, key: FiscalOriginKey): Promise<FiscalDocumentRow | null> {
    return this.one(tx, sql`${SELECT} WHERE ${scopeWhere(scope)}${originWhere(key)} ORDER BY d.attempt DESC LIMIT 1`);
  }

  async insertReservation(tx: DatabaseTransaction, row: FiscalDocumentRow): Promise<boolean> {
    try {
      const result = await (tx as unknown as Executor).execute(sql`
        INSERT INTO public.fiscal_documents (id, tenant_id, company_id, type, reference, issue_idempotency_key_hash, issue_request_hash, provider_status,
            provider_http_status, provider_response, created_by, created_at, updated_at, provider_id, model_version, establishment_id, environment, authority,
            purpose, origin_kind, origin_id, origin_owner_id, attempt, replaces_reference, replaces_document_id, canonical_status, fact_date, calculation_id,
            document_cents, withheld_cents, expected_net_cents, recipient_party_id, referenced_document_id, preview_hash, standing_approval_id, row_version,
            pending_since, next_check_at, check_count, provider_connection_ref, provider_request, payable_cents)
        VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.type}, ${row.reference}, ${row.issueIdempotencyKeyHash},
            ${row.issueRequestHash}, ${row.providerStatus}, ${row.providerHttpStatus}, ${JSON.stringify(row.providerResponse)}::jsonb, ${row.createdBy},
            pg_catalog.now(), pg_catalog.now(), ${row.providerId}, 2, ${row.establishmentId}::uuid, ${row.environment}, ${row.authority}, ${row.purpose},
            ${row.origin.kind}, ${row.origin.id}, ${row.originOwnerId}, ${row.attempt}, ${row.replacesReference}, ${row.replacesDocumentId}::uuid,
            ${row.status}, ${row.factDate}::date, ${row.calculationId}::uuid, ${row.totals.documentCents}, ${row.totals.withheldCents},
            ${row.totals.expectedNetCents}, ${row.recipientPartyId}::uuid, ${row.referencedDocumentId}::uuid, ${row.previewHash},
            ${row.standingApprovalId}::uuid, 0, ${row.recheck.pendingSince}::timestamptz, ${row.recheck.nextCheckAt}::timestamptz, 0, ${row.providerConnectionRef ?? null},
            ${row.providerRequest ? JSON.stringify(row.providerRequest) : null}::jsonb, ${row.totals.payableCents ?? null})
        ON CONFLICT DO NOTHING
        RETURNING id::text AS id`);
      return result.rows.length > 0;
    } catch (error) {
      const { code, constraint } = pgCode(error);
      if (code === '23503' && constraint === 'fiscal_documents_establishment_fkey') throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
      throw error;
    }
  }

  async applyOutcome(tx: DatabaseTransaction, scope: FiscalScope, id: string, expectedRowVersion: number, patch: FiscalDocumentOutcomePatch): Promise<FiscalDocumentRow | null> {
    // F4-E1: campos do cancelamento só mudam quando o patch os traz (ausente = mantém).
    const cancelParts: SQL[] = [];
    if (patch.cancelledAt !== undefined) cancelParts.push(sql`, cancelled_at = ${patch.cancelledAt}::timestamptz`);
    if (patch.cancelRequest !== undefined) {
      cancelParts.push(sql`, cancel_idempotency_key_hash = ${patch.cancelRequest?.keyHash ?? null}, cancel_request_hash = ${patch.cancelRequest?.requestHash ?? null}`);
    }
    // F4-E5: a nota saiu da incerteza: o corpo guardado (dado pessoal) sai na mesma gravação.
    if (patch.clearProviderRequest === true) cancelParts.push(sql`, provider_request = NULL`);
    const cancelSet = sql.join(cancelParts, sql``);
    const updated = await (tx as unknown as Executor).execute(sql`
      UPDATE public.fiscal_documents AS d SET
          canonical_status = ${patch.status}, provider_status = ${patch.providerStatus}, provider_http_status = ${patch.providerHttpStatus},
          provider_response = ${JSON.stringify(patch.providerResponse)}::jsonb, access_key = ${patch.accessKey}, number = ${patch.number},
          series = ${patch.series}, verification_code = ${patch.verificationCode}, protocol = ${patch.protocol},
          authorized_at = ${patch.authorizedAt}::timestamptz, processed_at = ${patch.processedAt}::timestamptz,
          authority_status_code = ${patch.authorityStatusCode}, authority_environment = ${patch.authorityEnvironment},
          rejection_code = ${patch.rejection?.code ?? null}, rejection_message = ${patch.rejection?.message ?? null},
          pending_since = ${patch.pendingSince}::timestamptz, next_check_at = ${patch.nextCheckAt}::timestamptz, check_count = ${patch.checkCount},
          recheck_alert_at = ${patch.alertAt}::timestamptz, last_checked_at = ${patch.lastCheckedAt}::timestamptz${cancelSet},
          row_version = d.row_version + 1, updated_at = pg_catalog.now()
      WHERE ${scopeWhere(scope)} AND d.id = ${id}::uuid AND d.row_version = ${expectedRowVersion}
      RETURNING d.id::text AS id`);
    if (updated.rows.length === 0) return null;
    return this.findById(tx, scope, id);
  }

  async list(tx: DatabaseTransaction, scope: FiscalScope, query: FiscalDocumentListQuery, owner?: string): Promise<FiscalDocumentListResult> {
    // FIX-CODEX-O6 (D2): `anyEnvironment` = todos os filtros menos o ambiente; a lista usa o ambiente só quando pedido.
    const anyEnvironment = sql`${scopeWhere(scope)}${ownerWhere(owner)}${filters(scope, query)}`;
    const base = query.environment ? sql`${anyEnvironment} AND d.environment = ${query.environment}` : anyEnvironment;
    const statusMatch = query.status ? sql`d.canonical_status = ${query.status}` : sql`true`;
    const executor = tx as unknown as Executor;
    const presence = await executor.execute(sql`SELECT d.environment, pg_catalog.count(*) FILTER (WHERE ${statusMatch})::int AS listed
      FROM public.fiscal_documents AS d WHERE ${anyEnvironment} GROUP BY d.environment`);
    const byEnvironment = new Map((presence.rows as Array<{ environment: FiscalEnvironment; listed: number }>).map((row) => [row.environment, Number(row.listed)]));
    const environment = totalsEnvironment(query.environment, byEnvironment.keys());
    const total = query.environment ? (byEnvironment.get(query.environment) ?? 0) : [...byEnvironment.values()].reduce((sum, value) => sum + value, 0);
    // Os contadores (quantidades, valores e IBS/CBS do período) somam UM ambiente só: nunca simulação com produção.
    const counted = environment === null ? sql`${anyEnvironment} AND false` : sql`${anyEnvironment} AND d.environment = ${environment}`;
    // F4-SRV-TELAS (A4): IBS e CBS destacados, do snapshot do cálculo (mesma conta de `reform-taxes.ts`).
    const rows = await executor.execute(sql`SELECT page.*, ${REFORM_COLUMNS} FROM (${SELECT} WHERE ${base} AND ${statusMatch}
      ORDER BY d.fact_date DESC, d.created_at DESC, d.id DESC LIMIT ${query.limit ?? 50} OFFSET ${query.offset ?? 0}) AS page
      LEFT JOIN public.fiscal_tax_calculations AS c ON c.tenant_id = page.tenant_id AND c.company_id = page.company_id AND c.id = page.calculation_id::uuid
      ORDER BY page.fact_date DESC, page.created_at DESC, page.id DESC`);
    const totals = await executor.execute(sql`SELECT
        ${groupSums('pendentes', PENDING_GROUP)}, ${groupSums('autorizadas', sql`d.canonical_status = 'autorizada'`)},
        ${groupSums('canceladas', sql`d.canonical_status = 'cancelada'`)}, ${groupSums('rejeitadas', REJECTED_GROUP)},
        COALESCE(pg_catalog.sum(d.document_cents), 0)::text AS total_cents
      FROM public.fiscal_documents AS d WHERE ${counted}`);
    const reform = await executor.execute(sql`SELECT
        COALESCE(pg_catalog.sum(${IBS_CENTS}), 0)::text AS ibs_cents, COALESCE(pg_catalog.sum(${CBS_CENTS}), 0)::text AS cbs_cents
      FROM public.fiscal_documents AS d
      JOIN public.fiscal_tax_calculations AS c ON c.tenant_id = d.tenant_key AND c.company_id = d.company_key AND c.id = d.calculation_id
      WHERE ${counted} AND ${statusMatch}`);
    const counts = totals.rows[0] as Record<string, string | number>;
    const period = reform.rows[0] as { ibs_cents: string; cbs_cents: string };
    return {
      rows: (rows.rows as Array<DbRow & ReformDbColumns>).map((row) => ({ ...fromRow(row), reformTaxes: reformFromRow(row) })),
      total,
      counters: {
        environment,
        otherEnvironments: otherEnvironments(environment, byEnvironment.keys()),
        pendentes: Number(counts.pendentes), autorizadas: Number(counts.autorizadas), canceladas: Number(counts.canceladas), rejeitadas: Number(counts.rejeitadas),
        amountsCents: {
          pendentes: safeCents(counts.pendentes_cents), autorizadas: safeCents(counts.autorizadas_cents), canceladas: safeCents(counts.canceladas_cents),
          rejeitadas: safeCents(counts.rejeitadas_cents), total: safeCents(counts.total_cents),
        },
        reformTaxesCents: { ibsCents: safeCents(period.ibs_cents), cbsCents: safeCents(period.cbs_cents) },
      },
    };
  }

  async dueForRecheck(tx: DatabaseTransaction, scope: FiscalScope, now: Date, limit: number): Promise<FiscalDocumentRow[]> {
    const result = await (tx as unknown as Executor).execute(sql`${SELECT}
      WHERE ${scopeWhere(scope)} AND d.next_check_at IS NOT NULL AND d.next_check_at <= ${now.toISOString()}::timestamptz
        AND d.canonical_status = ANY (${PENDING_SQL})
      ORDER BY d.next_check_at, d.id LIMIT ${limit}`);
    return (result.rows as DbRow[]).map(fromRow);
  }

  async appendEvent(tx: DatabaseTransaction, scope: FiscalScope, input: NewFiscalDocumentEvent): Promise<FiscalDocumentEvent> {
    const { providerSequence, ...event } = input;
    const result = await (tx as unknown as Executor).execute(sql`
      INSERT INTO public.fiscal_document_events (tenant_id, company_id, document_id, kind, sequence, result, status_before, status_after, protocol,
          provider_status, http_status, error_code, message, actor_id, actor_kind, provider_sequence)
      SELECT ${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${event.documentId}::uuid, ${event.kind},
             COALESCE((SELECT pg_catalog.max(e.sequence) FROM public.fiscal_document_events AS e
                        WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.company_id = ${scope.companyId}::uuid
                          AND e.document_id = ${event.documentId}::uuid AND e.kind = ${event.kind}), 0) + 1,
             ${event.result}, ${event.statusBefore}, ${event.statusAfter}, ${event.protocol}, ${event.providerStatus}, ${event.httpStatus},
             ${event.errorCode}, ${event.message}, ${event.actorId}, ${event.actorKind}, ${providerSequence ?? null}
      RETURNING id::text AS id, sequence, ${iso('occurred_at')} AS occurred_at`);
    const row = result.rows[0] as { id: string; sequence: number; occurred_at: string };
    return { ...event, id: row.id, sequence: Number(row.sequence), occurredAt: row.occurred_at };
  }

  async recordAuthorityDivergences(tx: DatabaseTransaction, scope: FiscalScope, documentId: string, divergences: readonly AuthorityDivergence[], at: Date): Promise<AuthorityDivergence[]> {
    const added: AuthorityDivergence[] = [];
    for (const item of divergences) {
      const result = await (tx as unknown as Executor).execute(sql`
        INSERT INTO public.fiscal_authority_divergences (tenant_id, company_id, document_id, field, dz23_cents, authority_cents, detected_at)
        VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${documentId}::uuid, ${item.field}, ${item.dz23Cents}, ${item.authorityCents}, ${at.toISOString()}::timestamptz)
        ON CONFLICT (tenant_id, company_id, document_id, field) DO NOTHING
        RETURNING field`);
      if (result.rows.length > 0) added.push(item);
    }
    return added;
  }

  async listAuthorityDivergences(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<AuthorityDivergenceRecord[]> {
    if (!UUID.test(documentId)) return [];
    const result = await (tx as unknown as Executor).execute(sql`
      SELECT v.field, v.dz23_cents::text AS dz23_cents, v.authority_cents::text AS authority_cents, ${iso('v.detected_at')} AS detected_at,
             ${iso('v.reviewed_at')} AS reviewed_at, v.reviewed_by
        FROM public.fiscal_authority_divergences AS v
       WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid AND v.document_id = ${documentId}::uuid
       ORDER BY v.field`);
    return (result.rows as Array<{ field: AuthorityDivergence['field']; dz23_cents: string; authority_cents: string; detected_at: string; reviewed_at: string | null; reviewed_by: string | null }>)
      .map((row) => ({
        field: row.field, dz23Cents: Number(row.dz23_cents), authorityCents: Number(row.authority_cents), detectedAt: row.detected_at,
        reviewedAt: row.reviewed_at, reviewedBy: row.reviewed_by,
      }));
  }

  async reviewAuthorityDivergences(tx: DatabaseTransaction, scope: FiscalScope, documentId: string, review: { by: string; at: Date }): Promise<number> {
    const result = await (tx as unknown as Executor).execute(sql`
      UPDATE public.fiscal_authority_divergences AS v SET reviewed_at = ${review.at.toISOString()}::timestamptz, reviewed_by = ${review.by}
       WHERE v.tenant_id = ${scope.tenantId}::uuid AND v.company_id = ${scope.companyId}::uuid AND v.document_id = ${documentId}::uuid AND v.reviewed_at IS NULL
      RETURNING v.field`);
    return result.rows.length;
  }

  async listEvents(tx: DatabaseTransaction, scope: FiscalScope, documentId: string): Promise<FiscalDocumentEvent[]> {
    if (!UUID.test(documentId)) return [];
    const result = await (tx as unknown as Executor).execute(sql`
      SELECT e.id::text AS id, e.document_id::text AS document_id, e.kind, e.sequence, e.result, e.status_before, e.status_after, e.protocol,
             e.provider_status, e.http_status, e.error_code, e.message, e.actor_id, e.actor_kind, ${iso('e.occurred_at')} AS occurred_at
        FROM public.fiscal_document_events AS e
       WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.company_id = ${scope.companyId}::uuid AND e.document_id = ${documentId}::uuid
       ORDER BY e.occurred_at, e.created_at, e.kind, e.sequence`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      documentId: String(row.document_id),
      kind: row.kind as FiscalDocumentEventKind,
      sequence: Number(row.sequence),
      result: row.result as FiscalDocumentEventResult,
      statusBefore: (row.status_before ?? null) as CanonicalFiscalStatus | null,
      statusAfter: (row.status_after ?? null) as CanonicalFiscalStatus | null,
      protocol: (row.protocol ?? null) as string | null,
      providerStatus: (row.provider_status ?? null) as string | null,
      httpStatus: row.http_status === null || row.http_status === undefined ? null : Number(row.http_status),
      errorCode: (row.error_code ?? null) as string | null,
      message: (row.message ?? null) as string | null,
      actorId: String(row.actor_id),
      actorKind: row.actor_kind === 'sistema' ? 'sistema' : 'pessoa',
      occurredAt: String(row.occurred_at),
    }));
  }

  async recordProviderCall(tx: DatabaseTransaction, scope: FiscalScope, call: FiscalProviderCallRecord): Promise<void> {
    await (tx as unknown as Executor).execute(sql`
      INSERT INTO public.fiscal_audit_events (tenant_id, company_id, actor_id, request_id, document_id, type, reference, operation, outcome,
          provider_http_status, error_code, occurred_at, provider_id)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${call.actorId}, ${call.requestId}, ${call.documentId}::uuid, ${call.type},
          ${call.reference}, ${call.operation}, ${call.outcome}, ${call.httpStatus}, ${call.errorCode}, pg_catalog.now(), ${call.providerId})`);
  }

  async findProviderRequest(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<Record<string, unknown> | null> {
    if (!UUID.test(id)) return null;
    const result = await (tx as unknown as Executor).execute(sql`SELECT d.provider_request FROM public.fiscal_documents AS d
      WHERE ${scopeWhere(scope)} AND d.id = ${id}::uuid`);
    const body = (result.rows[0] as { provider_request: unknown } | undefined)?.provider_request;
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  }

  async clearProviderRequest(tx: DatabaseTransaction, scope: FiscalScope, id: string, expectedRowVersion: number, at: Date): Promise<boolean> {
    if (!UUID.test(id)) return false;
    // F4-FIX-O7 (item 4): o instante injetado (`at`), como o repositório em memória; nunca o relógio do banco.
    const result = await (tx as unknown as Executor).execute(sql`UPDATE public.fiscal_documents AS d
      SET provider_request = NULL, row_version = d.row_version + 1, updated_at = ${at.toISOString()}::timestamptz
      WHERE ${scopeWhere(scope)} AND d.id = ${id}::uuid AND d.row_version = ${expectedRowVersion} AND d.provider_request IS NOT NULL
      RETURNING d.id::text AS id`);
    return result.rows.length > 0;
  }

  async staleProviderRequests(tx: DatabaseTransaction, scope: FiscalScope, before: Date, limit: number): Promise<Array<{ id: string; rowVersion: number }>> {
    const result = await (tx as unknown as Executor).execute(sql`SELECT d.id::text AS id, d.row_version FROM public.fiscal_documents AS d
      WHERE ${scopeWhere(scope)} AND d.provider_request IS NOT NULL AND d.created_at < ${before.toISOString()}::timestamptz
      ORDER BY d.created_at, d.id LIMIT ${limit}`);
    return (result.rows as Array<{ id: string; row_version: number | string }>).map((row) => ({ id: row.id, rowVersion: Number(row.row_version) }));
  }

  async recordQuotaRefund(tx: DatabaseTransaction, scope: FiscalScope, input: { documentId: string; consumptionKey: string; reason: FiscalQuotaRefundReason; at: Date; actorId: string }): Promise<void> {
    const at = input.at.toISOString();
    await (tx as unknown as Executor).execute(sql`INSERT INTO public.fiscal_quota_refunds
        (tenant_id, company_id, document_id, consumption_key, reason, attempts, next_attempt_at, created_at, created_by, updated_at)
      VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${input.documentId}::uuid, ${input.consumptionKey}, ${input.reason}, 0,
        ${at}::timestamptz, ${at}::timestamptz, ${input.actorId}, ${at}::timestamptz)
      ON CONFLICT (tenant_id, company_id, document_id, consumption_key) DO NOTHING`);
  }

  async claimQuotaRefunds(tx: DatabaseTransaction, scope: FiscalScope, input: { now: Date; leaseUntil: Date; limit: number; documentId?: string; actorId: string }): Promise<FiscalQuotaRefund[]> {
    const ofDocument = input.documentId !== undefined ? sql` AND r.document_id = ${input.documentId}::uuid` : sql``;
    const result = await (tx as unknown as Executor).execute(sql`UPDATE public.fiscal_quota_refunds AS q
        SET attempts = q.attempts + 1, next_attempt_at = ${input.leaseUntil.toISOString()}::timestamptz,
          updated_at = ${input.now.toISOString()}::timestamptz, updated_by = ${input.actorId}
      WHERE q.id IN (SELECT r.id FROM public.fiscal_quota_refunds AS r
                      WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.refunded_at IS NULL
                        AND r.next_attempt_at <= ${input.now.toISOString()}::timestamptz${ofDocument}
                      ORDER BY r.next_attempt_at, r.id LIMIT ${input.limit} FOR UPDATE SKIP LOCKED)
      RETURNING q.id::text AS id, q.document_id::text AS document_id, q.consumption_key, q.reason, q.attempts, ${iso('q.next_attempt_at')} AS next_attempt_at`);
    return (result.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id), documentId: String(row.document_id), consumptionKey: String(row.consumption_key), reason: row.reason as FiscalQuotaRefundReason,
      attempts: Number(row.attempts), nextAttemptAt: String(row.next_attempt_at), refundedAt: null,
    }));
  }

  async finishQuotaRefund(tx: DatabaseTransaction, scope: FiscalScope, id: string,
    result: ({ refundedAt: Date } | { errorCode: string; nextAttemptAt: Date }) & { actorId: string; at: Date }): Promise<void> {
    if (!UUID.test(id)) return;
    const set = 'refundedAt' in result
      ? sql`refunded_at = ${result.refundedAt.toISOString()}::timestamptz, last_error_code = NULL`
      : sql`next_attempt_at = ${result.nextAttemptAt.toISOString()}::timestamptz, last_error_code = ${result.errorCode}`;
    await (tx as unknown as Executor).execute(sql`UPDATE public.fiscal_quota_refunds AS q
      SET ${set}, updated_at = ${result.at.toISOString()}::timestamptz, updated_by = ${result.actorId}
      WHERE q.tenant_id = ${scope.tenantId}::uuid AND q.company_id = ${scope.companyId}::uuid AND q.id = ${id}::uuid AND q.refunded_at IS NULL`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * F4-SRV-TELAS: valores por grupo, IBS/CBS do snapshot e busca pelo nome do cliente
 * ---------------------------------------------------------------------------------------------- */

const PENDING_GROUP = sql`d.canonical_status = ANY (ARRAY['rascunho', 'enviando', 'processando', 'situacao_incerta', 'em_contingencia', 'cancelamento_pendente'])`;
const REJECTED_GROUP = sql`d.canonical_status = ANY (ARRAY['rejeitada', 'denegada', 'erro_envio'])`;

/** Quantidade e soma de `document_cents` (bigint → texto, sem float) do grupo. */
function groupSums(name: 'pendentes' | 'autorizadas' | 'canceladas' | 'rejeitadas', match: SQL): SQL {
  return sql`pg_catalog.count(*) FILTER (WHERE ${match})::int AS ${sql.raw(name)},
    COALESCE(pg_catalog.sum(d.document_cents) FILTER (WHERE ${match}), 0)::text AS ${sql.raw(`${name}_cents`)}`;
}

/** Valor de um imposto em `result.totals` do snapshot (`c`), ou NULL quando o total não existe. */
const totalOf = (kind: 'cbs' | 'ibs_uf' | 'ibs_mun') => sql.raw(`((c.result #>> '{totals,${kind},amountCents}')::bigint)`);
/**
 * FIX-CODEX-O6 (C12): há destaque só quando algum item do snapshot tem LINHA de CBS ou IBS (UF/município). O motor
 * inicializa os totais de todos os tributos em zero, então o total sozinho não distingue "sem destaque" de "zero".
 * Mesma conta de `reform-taxes.ts` (dublê em memória). Snapshot ausente (LEFT JOIN) → NULL → sem destaque.
 */
const HAS_REFORM = sql.raw(`pg_catalog.jsonb_path_exists(c.result, '$.items[*].taxes[*] ? (@.taxKind == "cbs" || @.taxKind == "ibs_uf" || @.taxKind == "ibs_mun")')`);
const IBS_CENTS = sql`(COALESCE(${totalOf('ibs_uf')}, 0) + COALESCE(${totalOf('ibs_mun')}, 0))`;
const CBS_CENTS = sql`COALESCE(${totalOf('cbs')}, 0)`;
const REFORM_COLUMNS = sql`(${HAS_REFORM}) AS reform_present, (${IBS_CENTS})::text AS reform_ibs_cents, (${CBS_CENTS})::text AS reform_cbs_cents`;

type ReformDbColumns = { reform_present: boolean | null; reform_ibs_cents: string | null; reform_cbs_cents: string | null };

/** Soma/valor em centavos lido como texto: a conversão única das telas fiscais (`db-cents.ts`; texto vazio ou fracionado recusa). */
function safeCents(value: string | number | null | undefined): number {
  return centsFromDb(value, 'notas.valores');
}

function reformFromRow(row: ReformDbColumns): FiscalReformTaxes | null {
  if (row.reform_present !== true) return null;
  return { ibsCents: safeCents(row.reform_ibs_cents), cbsCents: safeCents(row.reform_cbs_cents) };
}

/**
 * Busca: referência, número, chave, id da origem OU o nome/fantasia do cliente. O cliente entra só vivo e não anonimizado
 * (LGPD) e só pelo NOME — nunca pelo documento (o `search_text` da pessoa tem o CPF: ele só filtra pelo índice trigrama,
 * e o nome normalizado decide). A semijunção usa `parties_search_text_idx` e o índice da nota por cliente (migração
 * 20261210001250).
 */
function searchWhere(scope: FiscalScope, search: string): SQL {
  const pattern = `%${search.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
  const term = sql`NULLIF(dz23_private.search_normalize(${escapeLikePattern(search.trim().replace(/\s+/gu, ' '))}), '')`;
  const name = sql`('%' || ${term} || '%')`;
  return sql` AND (d.reference ILIKE ${pattern} OR d.number ILIKE ${pattern} OR d.access_key ILIKE ${pattern} OR d.origin_id ILIKE ${pattern}
    OR d.recipient_party_id IN (SELECT p.id FROM public.parties AS p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.deleted_at IS NULL AND p.anonymized_at IS NULL
        AND ${term} IS NOT NULL AND p.search_text LIKE ${name}
        AND dz23_private.search_normalize(pg_catalog.concat_ws(' ', p.name, p.trade_name)) LIKE ${name}))`;
}

function filters(scope: FiscalScope, query: FiscalDocumentListQuery): SQL {
  const parts: SQL[] = [];
  if (query.from) parts.push(sql` AND d.fact_date >= ${query.from}::date`);
  if (query.to) parts.push(sql` AND d.fact_date <= ${query.to}::date`);
  if (query.type) parts.push(sql` AND d.type = ${query.type}`);
  if (query.types && query.types.length > 0) parts.push(sql` AND d.type IN (${sql.join(query.types.map((type) => sql`${type}`), sql`, `)})`);
  if (query.establishmentId) parts.push(sql` AND d.establishment_id = ${query.establishmentId}::uuid`);
  if (query.recipientPartyId) parts.push(sql` AND d.recipient_party_id = ${query.recipientPartyId}::uuid`);
  // FIX-O9 (item 11): a nota da operação de origem (telas de transporte, NFCom, NFGás e DC-e).
  if (query.originKind) parts.push(sql` AND d.origin_kind = ${query.originKind}`);
  if (query.originId) parts.push(sql` AND d.origin_id = ${query.originId}`);
  if (query.search) parts.push(searchWhere(scope, query.search));
  return sql.join(parts, sql``);
}
