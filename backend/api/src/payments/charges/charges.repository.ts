import { sql } from 'drizzle-orm';
import { checkedTimeZone, companyTimeZoneSql, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { DrizzleOutsideSendsRepository, InMemoryOutsideSendsRepository } from '../../outside-sends/outside-sends.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { ImputationSettlement } from '../../finance/ledger/settlement-imputation.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ChargeTerms, FinanceDirection, InstallmentStatus } from '../../../../shared/src/finance.js';
import type { OutsideSendsRepository } from '../../outside-sends/outside-sends.js';
import type { ChargeKind, ChargePayer } from '../payment-provider.port.js';

/**
 * F3-E1: repositório das cobranças (`fin_charges`, migração 20261203000600) e da leitura da parcela a
 * cobrar (parcela, título, rateio e pagador do cadastro). Roda na transação de quem chama (já no escopo
 * da empresa: `withTenantScope`); toda leitura filtra pela empresa e o RLS confere de novo. A página
 * pública descobre a empresa pelo hash do token com `dz23_private.fin_charge_public_scope` (SECURITY
 * DEFINER) e lê o resto no escopo da empresa.
 *
 * F3-FIX2 (migração 20261203000650): só UM processo chama o provedor por tentativa.
 *   - 'criando' parada: `update(..., guard: { attemptedAt })` é compare-and-set com o `attempted_at` LIDO
 *     (ao milissegundo); quem chega depois não grava e recebe o estado atual.
 *   - incerta ('falhou' + dúvida): `claimUncertain` grava a marca "em envio" (`sending_at`) se estiver livre
 *     ou vencida; quem não pega a marca não reconsulta. A marca sai junto com o resultado.
 *   - o índice único `fin_charges_one_open_attempt_per_installment` recusa outra tentativa viva enquanto
 *     houver uma incerta na parcela (`uncertain_conflict`).
 */
export const CHARGE_STATUSES = ['criando', 'ativa', 'paga', 'cancelada', 'expirada', 'falhou'] as const;
export type ChargeStatus = (typeof CHARGE_STATUSES)[number];

export interface ChargeRecord {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  /** Chave lógica do provedor (`pix_bcb`, `stripe`, `parceiro_asaas`), igual no simulador. */
  provider: string;
  simulated: boolean;
  status: ChargeStatus;
  amountCents: number;
  dueDate: string | null;
  expiresAt: string | null;
  description: string;
  terms: ChargeTerms;
  maxInstallments: number | null;
  payer: ChargePayer;
  publicTokenHash: string;
  replacesChargeId: string | null;
  providerChargeId: string | null;
  txid: string | null;
  pixCopiaECola: string | null;
  linhaDigitavel: string | null;
  barcode: string | null;
  checkoutUrl: string | null;
  paidAt: string | null;
  paidCents: number | null;
  failureCode: string | null;
  failureMessage: string | null;
  /** Falha sem certeza (prazo, fora do ar, resposta estranha): reconsultar antes de outra tentativa. */
  outcomeUncertain: boolean;
  attemptedAt: string | null;
  /** F3-FIX2: reconsulta da incerta em andamento desde (marca "em envio"; vence em 2 min). */
  sendingAt: string | null;
  cancelReason: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  idempotencyKey: string;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string | null;
  /** F3-FIX11: primeira abertura da página pública por um navegador (só a hora; nada da pessoa). */
  viewedAt: string | null;
}

export type NewCharge = Pick<ChargeRecord, 'id' | 'installmentId' | 'kind' | 'provider' | 'simulated' | 'amountCents' | 'dueDate' | 'expiresAt'
  | 'description' | 'terms' | 'maxInstallments' | 'payer' | 'publicTokenHash' | 'replacesChargeId' | 'idempotencyKey' | 'createdBy'>;

export type ChargePatch = Partial<Pick<ChargeRecord, 'status' | 'providerChargeId' | 'txid' | 'pixCopiaECola' | 'linhaDigitavel' | 'barcode'
  | 'checkoutUrl' | 'paidAt' | 'paidCents' | 'failureCode' | 'failureMessage' | 'outcomeUncertain' | 'attemptedAt' | 'sendingAt' | 'cancelReason'
  | 'cancelledAt' | 'cancelledBy'>> & { updatedBy: string };

/** A parcela a cobrar, com o que a cobrança precisa (valor aberto, vencimento, condições e pagador). */
export interface ChargeInstallmentContext {
  installmentId: string;
  documentId: string;
  number: number;
  installmentsCount: number;
  dueDate: string;
  amountCents: number;
  paidCents: number;
  discountCents: number;
  discountUntil: string | null;
  status: InstallmentStatus;
  ownerId: string;
  expectedBankAccountId: string | null;
  direction: FinanceDirection;
  documentStatus: 'ativo' | 'cancelado' | 'renegociado';
  description: string;
  documentNumber: string | null;
  fineBp: number;
  interestMonthlyBp: number;
  /** Centros de custo do rateio (`null` = linha sem centro). */
  costCenterIds: Array<string | null>;
  /** Pagador do cadastro de pessoas (endereço de cobrança, senão o primeiro); `null` sem pessoa. */
  payer: ChargePayer | null;
  /** F3-ARRED: baixas e estornos da parcela (só valores e datas), para não cobrar de novo encargo já pago adiantado. */
  settlements?: ImputationSettlement[];
  /** F3-FUSO: fuso de negócio da empresa (IANA) para o "hoje" da cobrança; ausente → America/Sao_Paulo. */
  timeZone?: string;
}

export type ChargeVisibility = { ownerId?: string; costCenterIds: readonly string[] | 'all'; bankAccountIds: readonly string[] | 'all' };

export interface ChargeListFilter {
  status?: ChargeStatus;
  kind?: ChargeKind;
  /** Criadas de/até (AAAA-MM-DD, dia de Brasília). */
  from?: string;
  to?: string;
  partyId?: string;
  installmentId?: string;
  page: number;
  pageSize: number;
}

export interface ChargeListRow extends ChargeRecord {
  installmentNumber: number;
  installmentsCount: number;
  documentId: string;
  partyId: string | null;
  ownerId: string;
}

/** `uncertain_conflict`: a parcela tem tentativa incerta (reconsultar antes de outra). */
export type InsertOutcome = 'inserted' | 'live_conflict' | 'uncertain_conflict' | 'duplicate';

/**
 * Compare-and-set: só grava se o `attempted_at` ainda for o lido (`null` = nunca enviada) — ou, na liberação da
 * reconsulta da incerta (F3-FIX3), se a marca "em envio" (`sending_at`) ainda for a gravada por quem libera.
 */
export type ChargeUpdateGuard = { attemptedAt: string | null } | { sendingAt: string };

export type PaidReview = 'pendente' | 'resolvido';

export interface ChargesRepository<Tx = DatabaseTransaction> {
  /** F7-FILA-EXTERNA: a fila do que vai ao provedor, gravada na transação da cobrança. */
  readonly sends: OutsideSendsRepository<Tx>;
  /** F4-H5 (F3 B1): fuso de negócio da empresa (sem isto: America/Sao_Paulo). */
  businessTimeZone?(tx: Tx, scope: FinanceScope): Promise<string>;
  /** A hora do banco: a mesma para todos os programas, qualquer que seja o relógio de cada um. */
  currentTime(tx: Tx): Promise<Date>;
  /** `lock: true` (F3-FIX4) trava a linha da parcela (`FOR UPDATE`) até o fim da transação. */
  installmentContext(tx: Tx, scope: FinanceScope, installmentId: string, options?: { lock?: boolean }): Promise<ChargeInstallmentContext | null>;
  insert(tx: Tx, scope: FinanceScope, row: NewCharge): Promise<InsertOutcome>;
  findById(tx: Tx, scope: FinanceScope, id: string): Promise<ChargeRecord | null>;
  findByIdempotency(tx: Tx, scope: FinanceScope, createdBy: string, key: string): Promise<ChargeRecord | null>;
  /** A cobrança viva ('criando' ou 'ativa') da parcela. */
  liveForInstallment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<ChargeRecord | null>;
  /** As 'criando' deste tipo paradas desde antes de `staleBefore` (hora da tentativa ou, sem ela, da criação). */
  stalledCreations(tx: Tx, scope: FinanceScope, kind: ChargeKind, staleBefore: string, limit: number): Promise<ChargeRecord[]>;
  /** Tentativas que falharam sem certeza (reconsultar antes de outra). */
  uncertainForInstallment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<ChargeRecord[]>;
  /** `expectedStatus` (e o `guard`, se vier): só muda se ainda for isso (senão `null`, sem gravar). */
  update(tx: Tx, scope: FinanceScope, id: string, expectedStatus: ChargeStatus, patch: ChargePatch, guard?: ChargeUpdateGuard): Promise<ChargeRecord | null>;
  /**
   * Marca "em envio" de uma tentativa incerta: grava `sending_at = at` só se ela ainda for 'falhou' com
   * dúvida e a marca estiver livre ou vencida (anterior a `staleBefore`). Sem marca → `null`.
   */
  claimUncertain(tx: Tx, scope: FinanceScope, id: string, input: { at: string; staleBefore: string; updatedBy: string }): Promise<ChargeRecord | null>;
  list(tx: Tx, scope: FinanceScope, filter: ChargeListFilter, visibility: ChargeVisibility): Promise<{ items: ChargeListRow[]; total: number }>;
  /** Destas, as que são a última cobrança de uma parcela que ainda pode ser cobrada. */
  currentOf(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<Set<string>>;
  /** Destas, as pagas no provedor sem baixa aqui: o pagamento está na conferência ('pendente') ou já teve destino ('resolvido'). */
  paidReviews(tx: Tx, scope: FinanceScope, ids: readonly string[]): Promise<Map<string, PaidReview>>;
  /**
   * As cobranças que podem ter deixado uma segunda no provedor, e já não estão em envio nem em dúvida: as que tiveram dúvida ou mais de uma tentativa ao gerar
   * (desde `since`, se vier) e as que têm sobra em aberto (`leftoverPrefix`). Em ordem aleatória: o que não couber numa rodada entra em outra.
   */
  leftoverCandidates(tx: Tx, scope: FinanceScope, input: { leftoverPrefix: string; installmentId?: string; since?: string; limit: number }): Promise<ChargeRecord[]>;
  /** Todas as cobranças da parcela, de qualquer situação. */
  idsOfInstallment(tx: Tx, scope: FinanceScope, installmentId: string): Promise<string[]>;
  /** Destes ids do provedor, os que já viraram dinheiro aqui (cobrança paga ou pagamento sem título). */
  receivedPayments(tx: Tx, scope: FinanceScope, providerChargeIds: readonly string[]): Promise<Set<string>>;
  /** Leva à conferência o pagamento que o provedor acabou de confirmar: a rotina de reconsulta confere de novo e o registra em "pagamentos sem título". */
  reviewPaid(tx: Tx, scope: FinanceScope, input: { chargeId: string; provider: string; providerChargeId: string; at: string; actorId: string }): Promise<void>;
  companyName(tx: Tx, scope: FinanceScope): Promise<string>;
  findByTokenHash(tx: Tx, scope: FinanceScope, tokenHash: string): Promise<ChargeRecord | null>;
  /** F3-FIX11: grava a primeira abertura da página pública (uma vez; depois não muda). Nada da pessoa. */
  markViewed(tx: Tx, scope: FinanceScope, id: string): Promise<void>;
}

/** A empresa da cobrança pelo hash do token (sem sessão). */
export interface ChargePublicScopeResolver {
  resolvePublicScope(tokenHash: string): Promise<FinanceScope | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
export const isChargeUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

type PgErrorLike = { code?: string; constraint?: string; cause?: PgErrorLike };
function pgError(error: unknown): PgErrorLike | null {
  let current = error as PgErrorLike | undefined;
  for (let depth = 0; current && depth < 5; depth += 1) {
    if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) return current;
    current = current.cause;
  }
  return null;
}

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));
const num = (value: string | number) => Number(value);
const numOrNull = (value: string | number | null) => (value === null ? null : Number(value));

type ChargeDbRow = {
  id: string; installment_id: string; kind: ChargeKind; provider: string; simulated: boolean; status: ChargeStatus; amount_cents: string;
  due_date: string | null; expires_at: Date | string | null; description: string; terms: ChargeTerms; max_installments: number | null; payer: ChargePayer;
  public_token_hash: string; replaces_charge_id: string | null; provider_charge_id: string | null; txid: string | null; pix_copia_cola: string | null;
  linha_digitavel: string | null; barcode: string | null; checkout_url: string | null; paid_at: Date | string | null; paid_cents: string | null;
  failure_code: string | null; failure_message: string | null; outcome_uncertain: boolean; attempted_at: Date | string | null; sending_at: Date | string | null;
  cancel_reason: string | null;
  cancelled_at: Date | string | null; cancelled_by: string | null; idempotency_key: string; created_at: Date | string; updated_at: Date | string;
  created_by: string; updated_by: string | null; viewed_at: Date | string | null;
};

const CHARGE_COLUMNS = sql.raw(`c.id, c.installment_id, c.kind, c.provider, c.simulated, c.status, c.amount_cents::text AS amount_cents,
  c.due_date::text AS due_date, c.expires_at, c.description, c.terms, c.max_installments, c.payer, c.public_token_hash, c.replaces_charge_id,
  c.provider_charge_id, c.txid, c.pix_copia_cola, c.linha_digitavel, c.barcode, c.checkout_url, c.paid_at, c.paid_cents::text AS paid_cents,
  c.failure_code, c.failure_message, c.outcome_uncertain, c.attempted_at, c.sending_at, c.cancel_reason, c.cancelled_at, c.cancelled_by, c.idempotency_key,
  c.created_at, c.updated_at, c.created_by, c.updated_by, c.viewed_at`);

function toCharge(row: ChargeDbRow): ChargeRecord {
  return {
    id: row.id, installmentId: row.installment_id, kind: row.kind, provider: row.provider, simulated: row.simulated, status: row.status,
    amountCents: num(row.amount_cents), dueDate: row.due_date, expiresAt: isoOrNull(row.expires_at), description: row.description, terms: row.terms,
    maxInstallments: row.max_installments, payer: row.payer, publicTokenHash: row.public_token_hash, replacesChargeId: row.replaces_charge_id,
    providerChargeId: row.provider_charge_id, txid: row.txid, pixCopiaECola: row.pix_copia_cola, linhaDigitavel: row.linha_digitavel, barcode: row.barcode,
    checkoutUrl: row.checkout_url, paidAt: isoOrNull(row.paid_at), paidCents: numOrNull(row.paid_cents), failureCode: row.failure_code,
    failureMessage: row.failure_message, outcomeUncertain: row.outcome_uncertain, attemptedAt: isoOrNull(row.attempted_at), sendingAt: isoOrNull(row.sending_at),
    cancelReason: row.cancel_reason,
    cancelledAt: isoOrNull(row.cancelled_at), cancelledBy: row.cancelled_by, idempotencyKey: row.idempotency_key, createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at), createdBy: row.created_by, updatedBy: row.updated_by, viewedAt: isoOrNull(row.viewed_at),
  };
}

const PATCH_COLUMNS: Record<keyof Omit<ChargePatch, 'updatedBy'>, string> = {
  status: 'status', providerChargeId: 'provider_charge_id', txid: 'txid', pixCopiaECola: 'pix_copia_cola', linhaDigitavel: 'linha_digitavel',
  barcode: 'barcode', checkoutUrl: 'checkout_url', paidAt: 'paid_at', paidCents: 'paid_cents', failureCode: 'failure_code',
  failureMessage: 'failure_message', outcomeUncertain: 'outcome_uncertain', attemptedAt: 'attempted_at', sendingAt: 'sending_at', cancelReason: 'cancel_reason',
  cancelledAt: 'cancelled_at', cancelledBy: 'cancelled_by',
};

const uuidArray = (ids: readonly string[]) => `{${ids.filter(isChargeUuid).map((id) => id.toLowerCase()).join(',')}}`;

function visibilityConditions(visibility: ChargeVisibility): SQL[] {
  const conditions: SQL[] = [];
  if (visibility.ownerId !== undefined) conditions.push(sql`i.owner_id = ${visibility.ownerId}`);
  if (visibility.costCenterIds !== 'all') {
    conditions.push(sql`NOT EXISTS (SELECT 1 FROM public.fin_allocations AS a
      WHERE a.tenant_id = i.tenant_id AND a.company_id = i.company_id AND a.document_id = i.document_id
        AND (a.cost_center_id IS NULL OR NOT (a.cost_center_id = ANY (${uuidArray(visibility.costCenterIds)}::uuid[]))))`);
  }
  if (visibility.bankAccountIds !== 'all') {
    conditions.push(sql`(i.expected_bank_account_id IS NULL OR i.expected_bank_account_id = ANY (${uuidArray(visibility.bankAccountIds)}::uuid[]))`);
  }
  return conditions;
}

export class DrizzleChargesRepository implements ChargesRepository<DatabaseTransaction>, ChargePublicScopeResolver {
  readonly sends = new DrizzleOutsideSendsRepository();

  constructor(private readonly database?: DatabaseService) {}

  async currentTime(tx: DatabaseTransaction): Promise<Date> {
    const { rows: [row] } = await tx.execute(sql`SELECT pg_catalog.clock_timestamp() AS now`) as { rows: Array<{ now: Date | string }> };
    return new Date(row!.now);
  }

  businessTimeZone(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async resolvePublicScope(tokenHash: string): Promise<FinanceScope | null> {
    if (!HASH.test(tokenHash) || !this.database) return null;
    const result = await this.database.withRlsContext({}, (tx) => tx.execute(sql`
      SELECT tenant_id, company_id FROM dz23_private.fin_charge_public_scope(${tokenHash})
    `));
    const row = result.rows[0] as { tenant_id: string; company_id: string } | undefined;
    return row ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
  }

  async installmentContext(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string, options: { lock?: boolean } = {}): Promise<ChargeInstallmentContext | null> {
    if (!isChargeUuid(installmentId)) return null;
    if (options.lock === true) {
      // FIX-F6-RISCO: trava ANTES e lê num comando novo. Num comando só, quem esperou a trava leria a parcela nova com as baixas
      // antigas (as subconsultas ficam na fotografia do começo do comando) e a multa e os juros sairiam errados.
      await tx.execute(sql`SELECT 1 FROM public.fin_installments WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
        AND id = ${installmentId.toLowerCase()}::uuid FOR UPDATE`);
    }
    const rows = (await tx.execute(sql`
      SELECT i.id, i.document_id, i.number, d.installments_count, i.due_date::text AS due_date, i.amount_cents::text AS amount_cents,
             i.paid_cents::text AS paid_cents, i.discount_cents::text AS discount_cents, i.discount_until::text AS discount_until, i.status,
             i.owner_id, i.expected_bank_account_id, d.direction, d.status AS document_status, d.description, d.document_number,
             d.fine_bp, d.interest_monthly_bp, d.party_id,
             (SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', s.id::text, 'kind', s.kind, 'reversalOf', s.reversal_of::text,
                       'paidOn', s.paid_on::text, 'createdAt', pg_catalog.to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                       'principalCents', s.principal_cents, 'fineCents', s.fine_cents, 'interestCents', s.interest_cents,
                       'ownFineCents', s.own_fine_cents, 'ownInterestCents', s.own_interest_cents, 'chargesRoundingRule', s.charges_rounding_rule)
                       ORDER BY s.paid_on, s.created_at, s.id), '[]'::jsonb)
                FROM public.fin_settlements AS s
               WHERE s.tenant_id = i.tenant_id AND s.company_id = i.company_id AND s.installment_id = i.id) AS settlements,
             ARRAY(SELECT a.cost_center_id::text FROM public.fin_allocations AS a
                    WHERE a.tenant_id = d.tenant_id AND a.company_id = d.company_id AND a.document_id = d.id ORDER BY a.line) AS cost_center_ids,
             p.name AS party_name, p.document_kind, p.document_value, p.email, COALESCE(p.mobile, p.phone) AS phone,
             addr.street, addr.number AS address_number, addr.district, addr.city, addr.state, addr.postal_code,
             ${companyTimeZoneSql(scope)} AS company_timezone
        FROM public.fin_installments AS i
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
        -- F3-FIX7b (7): pessoa anonimizada (LGPD) não é pagador de cobrança nova (fica sem pagador: o boleto pede o cadastro).
        LEFT JOIN public.parties AS p ON p.tenant_id = d.tenant_id AND p.company_id = d.company_id AND p.id = d.party_id AND p.deleted_at IS NULL
                                     AND p.anonymized_at IS NULL
        LEFT JOIN LATERAL (
          SELECT pa.street, pa.number, pa.district, pa.city, pa.state, pa.postal_code
            FROM public.party_addresses AS pa
           WHERE pa.tenant_id = p.tenant_id AND pa.company_id = p.company_id AND pa.party_id = p.id AND pa.deleted_at IS NULL
           ORDER BY (pa.kind = 'cobranca') DESC, pa.position, pa.created_at
           LIMIT 1) AS addr ON true
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ${installmentId.toLowerCase()}::uuid
       LIMIT 1
    `)).rows as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
    const documentKind = text(row.document_kind);
    const documentValue = text(row.document_value);
    const street = text(row.street); const addressNumber = text(row.address_number); const district = text(row.district);
    const city = text(row.city); const uf = text(row.state); const cep = text(row.postal_code);
    const payer: ChargePayer | null = text(row.party_name) === null ? null : {
      name: text(row.party_name)!,
      document: documentValue && (documentKind === 'cpf' || documentKind === 'cnpj') ? { kind: documentKind, value: documentValue.replace(/\D/gu, '') } : null,
      email: text(row.email),
      phone: text(row.phone),
      address: street && addressNumber && district && city && uf && cep ? { street, number: addressNumber, district, city, uf, cep } : null,
    };
    return {
      installmentId: String(row.id), documentId: String(row.document_id), number: Number(row.number), installmentsCount: Number(row.installments_count),
      dueDate: String(row.due_date), amountCents: num(row.amount_cents as string), paidCents: num(row.paid_cents as string),
      discountCents: num(row.discount_cents as string), discountUntil: (row.discount_until as string | null) ?? null, status: row.status as InstallmentStatus,
      ownerId: String(row.owner_id), expectedBankAccountId: (row.expected_bank_account_id as string | null) ?? null, direction: row.direction as FinanceDirection,
      documentStatus: row.document_status as ChargeInstallmentContext['documentStatus'], description: String(row.description),
      documentNumber: (row.document_number as string | null) ?? null, fineBp: Number(row.fine_bp), interestMonthlyBp: Number(row.interest_monthly_bp),
      costCenterIds: (row.cost_center_ids as Array<string | null>) ?? [], payer,
      settlements: ((row.settlements as ImputationSettlement[] | null) ?? []).map((item) => ({ ...item,
        principalCents: Number(item.principalCents), fineCents: Number(item.fineCents), interestCents: Number(item.interestCents),
        ownFineCents: item.ownFineCents === null || item.ownFineCents === undefined ? null : Number(item.ownFineCents),
        ownInterestCents: item.ownInterestCents === null || item.ownInterestCents === undefined ? null : Number(item.ownInterestCents),
        chargesRoundingRule: item.chargesRoundingRule ?? null })),
      timeZone: checkedTimeZone(row.company_timezone),
    };
  }

  async insert(tx: DatabaseTransaction, scope: FinanceScope, row: NewCharge): Promise<InsertOutcome> {
    try {
      // SAVEPOINT: a recusa do único não estraga a transação de quem chama.
      await tx.transaction(async (inner) => {
        await inner.execute(sql`
          INSERT INTO public.fin_charges (id, tenant_id, company_id, installment_id, kind, provider, simulated, amount_cents, due_date, expires_at,
                                          description, terms, max_installments, payer, public_token_hash, replaces_charge_id, idempotency_key, created_by)
          VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.installmentId}::uuid, ${row.kind}, ${row.provider}, ${row.simulated},
                  ${row.amountCents}, ${row.dueDate}::date, ${row.expiresAt}::timestamptz, ${row.description}, ${JSON.stringify(row.terms)}::jsonb,
                  ${row.maxInstallments}, ${JSON.stringify(row.payer)}::jsonb, ${row.publicTokenHash}, ${row.replacesChargeId}::uuid,
                  ${row.idempotencyKey}, ${row.createdBy})
        `);
      });
      return 'inserted';
    } catch (error) {
      const failure = pgError(error);
      if (failure?.code === '23505') {
        if (failure.constraint === 'fin_charges_one_live_per_installment') return 'live_conflict';
        if (failure.constraint === 'fin_charges_one_open_attempt_per_installment') return 'uncertain_conflict';
        return 'duplicate';
      }
      throw error;
    }
  }

  private async one(tx: DatabaseTransaction, where: SQL): Promise<ChargeRecord | null> {
    const rows = (await tx.execute(sql`SELECT ${CHARGE_COLUMNS} FROM public.fin_charges AS c WHERE ${where} LIMIT 1`)).rows as ChargeDbRow[];
    return rows[0] ? toCharge(rows[0]) : null;
  }

  private scoped(scope: FinanceScope): SQL {
    return sql`c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}`;
  }

  async findById(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<ChargeRecord | null> {
    if (!isChargeUuid(id)) return null;
    return this.one(tx, sql`${this.scoped(scope)} AND c.id = ${id.toLowerCase()}::uuid`);
  }

  async findByIdempotency(tx: DatabaseTransaction, scope: FinanceScope, createdBy: string, key: string): Promise<ChargeRecord | null> {
    return this.one(tx, sql`${this.scoped(scope)} AND c.created_by = ${createdBy} AND c.idempotency_key = ${key}`);
  }

  async liveForInstallment(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string): Promise<ChargeRecord | null> {
    if (!isChargeUuid(installmentId)) return null;
    return this.one(tx, sql`${this.scoped(scope)} AND c.installment_id = ${installmentId.toLowerCase()}::uuid AND c.status IN ('criando', 'ativa')`);
  }

  async stalledCreations(tx: DatabaseTransaction, scope: FinanceScope, kind: ChargeKind, staleBefore: string, limit: number): Promise<ChargeRecord[]> {
    const rows = (await tx.execute(sql`SELECT ${CHARGE_COLUMNS} FROM public.fin_charges AS c
      WHERE ${this.scoped(scope)} AND c.status = 'criando' AND c.kind = ${kind} AND COALESCE(c.attempted_at, c.created_at) < ${staleBefore}::timestamptz
      ORDER BY COALESCE(c.attempted_at, c.created_at), c.id LIMIT ${limit}`)).rows as ChargeDbRow[];
    return rows.map(toCharge);
  }

  async uncertainForInstallment(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string): Promise<ChargeRecord[]> {
    if (!isChargeUuid(installmentId)) return [];
    const rows = (await tx.execute(sql`SELECT ${CHARGE_COLUMNS} FROM public.fin_charges AS c
      WHERE ${this.scoped(scope)} AND c.installment_id = ${installmentId.toLowerCase()}::uuid AND c.status = 'falhou' AND c.outcome_uncertain
      ORDER BY c.created_at`)).rows as ChargeDbRow[];
    return rows.map(toCharge);
  }

  async update(tx: DatabaseTransaction, scope: FinanceScope, id: string, expectedStatus: ChargeStatus, patch: ChargePatch, guard?: ChargeUpdateGuard): Promise<ChargeRecord | null> {
    if (!isChargeUuid(id)) return null;
    const sets: SQL[] = [sql`updated_by = ${patch.updatedBy}`];
    for (const [field, column] of Object.entries(PATCH_COLUMNS) as Array<[keyof typeof PATCH_COLUMNS, string]>) {
      if (patch[field] !== undefined) sets.push(sql`${sql.raw(column)} = ${patch[field]}`);
    }
    // Compare-and-set ao milissegundo (o lido passou por Date/ISO): duas requisições com o mesmo valor lido → uma só grava.
    const cas = guard === undefined ? sql``
      : 'sendingAt' in guard
        ? sql` AND pg_catalog.date_trunc('milliseconds', c.sending_at) = ${guard.sendingAt}::timestamptz`
        : guard.attemptedAt === null
          ? sql` AND c.attempted_at IS NULL`
          : sql` AND pg_catalog.date_trunc('milliseconds', c.attempted_at) = ${guard.attemptedAt}::timestamptz`;
    const rows = (await tx.execute(sql`
      UPDATE public.fin_charges AS c SET ${sql.join(sets, sql`, `)}
       WHERE ${this.scoped(scope)} AND c.id = ${id.toLowerCase()}::uuid AND c.status = ${expectedStatus}${cas}
       RETURNING ${CHARGE_COLUMNS}
    `)).rows as ChargeDbRow[];
    return rows[0] ? toCharge(rows[0]) : null;
  }

  async claimUncertain(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { at: string; staleBefore: string; updatedBy: string }): Promise<ChargeRecord | null> {
    if (!isChargeUuid(id)) return null;
    const rows = (await tx.execute(sql`
      UPDATE public.fin_charges AS c SET sending_at = ${input.at}::timestamptz, updated_by = ${input.updatedBy}
       WHERE ${this.scoped(scope)} AND c.id = ${id.toLowerCase()}::uuid AND c.status = 'falhou' AND c.outcome_uncertain
         AND (c.sending_at IS NULL OR c.sending_at < ${input.staleBefore}::timestamptz)
       RETURNING ${CHARGE_COLUMNS}
    `)).rows as ChargeDbRow[];
    return rows[0] ? toCharge(rows[0]) : null;
  }

  async list(tx: DatabaseTransaction, scope: FinanceScope, filter: ChargeListFilter, visibility: ChargeVisibility): Promise<{ items: ChargeListRow[]; total: number }> {
    const conditions: SQL[] = [this.scoped(scope), ...visibilityConditions(visibility)];
    if (filter.status) conditions.push(sql`c.status = ${filter.status}`);
    if (filter.kind) conditions.push(sql`c.kind = ${filter.kind}`);
    // F3-FUSO: o dia do filtro é o dia da empresa (fuso dela), não o de São Paulo.
    if (filter.from) conditions.push(sql`c.created_at >= (${filter.from}::date)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)}`);
    if (filter.to) conditions.push(sql`c.created_at < ((${filter.to}::date + 1)::timestamp AT TIME ZONE ${companyTimeZoneSql(scope)})`);
    if (filter.partyId) conditions.push(isChargeUuid(filter.partyId) ? sql`d.party_id = ${filter.partyId.toLowerCase()}::uuid` : sql`false`);
    if (filter.installmentId) conditions.push(isChargeUuid(filter.installmentId) ? sql`c.installment_id = ${filter.installmentId.toLowerCase()}::uuid` : sql`false`);
    const where = sql.join(conditions, sql` AND `);
    const from = sql`public.fin_charges AS c
      JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
      JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id`;
    const count = sql`SELECT pg_catalog.count(*)::text AS total FROM ${from} WHERE ${where}`;
    const rows = (await tx.execute(sql`
      SELECT ${CHARGE_COLUMNS}, i.number AS installment_number, d.installments_count, i.document_id, d.party_id, i.owner_id, (${count}) AS total
        FROM ${from} WHERE ${where}
       ORDER BY c.created_at DESC, c.id
       LIMIT ${filter.pageSize} OFFSET ${(filter.page - 1) * filter.pageSize}
    `)).rows as Array<ChargeDbRow & { installment_number: number; installments_count: number; document_id: string; party_id: string | null; owner_id: string; total: string }>;
    // O total vem junto; só a página vazia precisa perguntar.
    const total = rows[0]?.total ?? ((await tx.execute(count)).rows[0] as { total: string }).total;
    return {
      total: Number(total),
      items: rows.map((row) => ({ ...toCharge(row), installmentNumber: row.installment_number, installmentsCount: row.installments_count,
        documentId: row.document_id, partyId: row.party_id, ownerId: row.owner_id })),
    };
  }

  async currentOf(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<Set<string>> {
    const { rows } = await tx.execute(sql`
      SELECT c.id FROM public.fin_charges AS c JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
       WHERE ${this.scoped(scope)} AND c.id = ANY (${`{${ids.join(',')}}`}::uuid[]) AND i.status IN ('aberta', 'parcial')
         AND NOT EXISTS (SELECT 1 FROM public.fin_charges AS n WHERE n.tenant_id = c.tenant_id AND n.company_id = c.company_id AND n.installment_id = c.installment_id AND n.created_at > c.created_at)`);
    return new Set(rows.map((row) => String(row.id)));
  }

  async paidReviews(tx: DatabaseTransaction, scope: FinanceScope, ids: readonly string[]): Promise<Map<string, PaidReview>> {
    if (ids.length === 0) return new Map();
    const { rows } = await tx.execute(sql`
      SELECT f.charge_id::text AS id, pg_catalog.bool_or(f.pending) AS pending FROM (
        SELECT u.charge_id, u.status = 'pendente' AS pending FROM public.fin_unapplied_payments AS u
         WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND u.charge_id = ANY (${uuidArray(ids)}::uuid[]) AND u.reason <> 'estorno_no_provedor'
        UNION ALL
        SELECT r.charge_id, true FROM public.fin_charge_payment_rechecks AS r
         WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.charge_id = ANY (${uuidArray(ids)}::uuid[]) AND r.resolved_at IS NULL AND r.last_provider_status = 'paga'
      ) AS f GROUP BY f.charge_id`);
    return new Map(rows.map((row) => [String(row.id), row.pending ? 'pendente' : 'resolvido']));
  }

  async leftoverCandidates(tx: DatabaseTransaction, scope: FinanceScope, input: { leftoverPrefix: string; installmentId?: string; since?: string; limit: number }): Promise<ChargeRecord[]> {
    if (input.installmentId !== undefined && !isChargeUuid(input.installmentId)) return [];
    const { rows } = await tx.execute(sql`SELECT ${CHARGE_COLUMNS} FROM public.fin_charges AS c
      WHERE ${this.scoped(scope)} AND pg_catalog.starts_with(c.provider, 'parceiro_') AND c.status <> 'criando' AND NOT (c.status = 'falhou' AND c.outcome_uncertain)
        AND ${input.installmentId === undefined ? sql`true` : sql`c.installment_id = ${input.installmentId.toLowerCase()}::uuid`}
        AND c.id IN (
          SELECT s.record_id FROM public.outside_sends AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'cobranca_gerar'
             AND (s.state = 'incerto' OR s.attempts > 1) AND s.created_at >= COALESCE(${input.since ?? null}::timestamptz, '-infinity')
          UNION ALL
          SELECT l.record_id FROM (SELECT DISTINCT ON (o.record_id, o.send_key) o.record_id, o.state FROM public.outside_sends AS o
             WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.kind = 'cobranca_consultar' AND pg_catalog.starts_with(o.send_key, ${input.leftoverPrefix})
             ORDER BY o.record_id, o.send_key, o.created_at DESC, o.id) AS l WHERE l.state <> 'enviado')
      ORDER BY pg_catalog.random() LIMIT ${input.limit}`) as unknown as { rows: ChargeDbRow[] };
    return rows.map(toCharge);
  }

  async idsOfInstallment(tx: DatabaseTransaction, scope: FinanceScope, installmentId: string): Promise<string[]> {
    if (!isChargeUuid(installmentId)) return [];
    const { rows } = await tx.execute(sql`SELECT c.id::text AS id FROM public.fin_charges AS c WHERE ${this.scoped(scope)} AND c.installment_id = ${installmentId.toLowerCase()}::uuid`);
    return rows.map((row) => String(row.id));
  }

  async receivedPayments(tx: DatabaseTransaction, scope: FinanceScope, providerChargeIds: readonly string[]): Promise<Set<string>> {
    if (providerChargeIds.length === 0) return new Set();
    const ids = sql`ARRAY(SELECT pg_catalog.jsonb_array_elements_text(${JSON.stringify(providerChargeIds)}::jsonb))`;
    const { rows } = await tx.execute(sql`
      SELECT c.provider_charge_id AS id FROM public.fin_charges AS c WHERE ${this.scoped(scope)} AND c.status = 'paga' AND c.provider_charge_id = ANY (${ids})
      UNION
      SELECT u.provider_charge_id FROM public.fin_unapplied_payments AS u
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND u.provider_charge_id = ANY (${ids}) AND u.reason <> 'estorno_no_provedor'`);
    return new Set(rows.map((row) => String(row.id)));
  }

  async reviewPaid(tx: DatabaseTransaction, scope: FinanceScope, input: { chargeId: string; provider: string; providerChargeId: string; at: string; actorId: string }): Promise<void> {
    await tx.execute(sql`INSERT INTO public.fin_charge_payment_rechecks
        (tenant_id, company_id, charge_id, provider, provider_charge_id, first_notice_at, next_check_at, last_provider_status, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.chargeId}::uuid, ${input.provider}, ${input.providerChargeId}, ${input.at}::timestamptz, ${input.at}::timestamptz, 'paga', ${input.actorId})
      ON CONFLICT (tenant_id, company_id, charge_id, provider_charge_id) DO UPDATE SET first_notice_at = EXCLUDED.first_notice_at, next_check_at = EXCLUDED.next_check_at, attempts = 0,
        last_provider_status = 'paga', resolved_at = NULL, resolution = NULL, updated_by = ${input.actorId}`);
  }

  async companyName(tx: DatabaseTransaction, scope: FinanceScope): Promise<string> {
    const rows = (await tx.execute(sql`SELECT name FROM public.companies WHERE tenant_id = ${scope.tenantId} AND id::text = ${scope.companyId} LIMIT 1`)).rows as Array<{ name: string }>;
    return rows[0]?.name ?? '';
  }

  async findByTokenHash(tx: DatabaseTransaction, scope: FinanceScope, tokenHash: string): Promise<ChargeRecord | null> {
    if (!HASH.test(tokenHash)) return null;
    return this.one(tx, sql`${this.scoped(scope)} AND c.public_token_hash = ${tokenHash}`);
  }

  async markViewed(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<void> {
    if (!UUID.test(id)) return;
    // Hora do banco (a restrição confere viewed_at >= created_at); só a primeira vez; updated_at fica (guarda da 001805).
    await tx.execute(sql`UPDATE public.fin_charges SET viewed_at = pg_catalog.now()
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND viewed_at IS NULL`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Em memória (app de teste e testes de unidade): mesmas regras do banco que o serviço depende
 * (uma viva por parcela, chave única por empresa e autor, transições e dados gravados uma vez).
 * ---------------------------------------------------------------------------------------------- */

type ScopedContext = ChargeInstallmentContext & { scope: FinanceScope; partyId?: string | null };

const TRANSITIONS: Record<ChargeStatus, readonly ChargeStatus[]> = {
  criando: ['ativa', 'falhou', 'paga', 'cancelada', 'expirada'],
  ativa: ['paga', 'cancelada', 'expirada'],
  paga: [], cancelada: [], expirada: [], falhou: [],
};
const WRITE_ONCE = ['providerChargeId', 'txid', 'pixCopiaECola', 'linhaDigitavel', 'barcode', 'checkoutUrl', 'paidAt', 'paidCents', 'cancelledAt'] as const;

export class InMemoryChargesRepository implements ChargesRepository<unknown>, ChargePublicScopeResolver {
  readonly sends: InMemoryOutsideSendsRepository;
  private readonly charges = new Map<string, ChargeRecord & { scope: FinanceScope }>();
  private readonly installments = new Map<string, ScopedContext>();
  private readonly companies = new Map<string, string>();
  private clock: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.clock = options.now ?? (() => new Date());
    this.sends = new InMemoryOutsideSendsRepository(this.clock);
  }

  private key(scope: FinanceScope, id: string): string {
    return `${scope.tenantId}|${scope.companyId}|${id.toLowerCase()}`;
  }

  seedCompany(scope: FinanceScope, name: string): void {
    this.companies.set(`${scope.tenantId}|${scope.companyId}`, name);
  }

  async currentTime(): Promise<Date> {
    return this.clock();
  }

  seedInstallment(scope: FinanceScope, context: ChargeInstallmentContext & { partyId?: string | null }): void {
    this.installments.set(this.key(scope, context.installmentId), { ...structuredClone(context), scope });
  }

  /** Muda a parcela semeada (pago, cancelado…) como o razão faria. */
  patchInstallment(scope: FinanceScope, installmentId: string, patch: Partial<ChargeInstallmentContext>): void {
    const current = this.installments.get(this.key(scope, installmentId));
    if (current) Object.assign(current, patch);
  }

  /** Transação em memória: o que a obra gravou volta atrás se ela lançar (como o ROLLBACK do banco). */
  async atomically<T>(work: () => Promise<T>): Promise<T> {
    const snapshot = new Map([...this.charges].map(([key, value]) => [key, structuredClone(value)]));
    const undoSends = this.sends.snapshot();
    try {
      return await work();
    } catch (error) {
      this.charges.clear();
      for (const [key, value] of snapshot) this.charges.set(key, value);
      undoSends();
      throw error;
    }
  }

  all(): ChargeRecord[] {
    return [...this.charges.values()].map(({ scope: _scope, ...rest }) => structuredClone(rest));
  }

  async resolvePublicScope(tokenHash: string): Promise<FinanceScope | null> {
    if (!HASH.test(tokenHash)) return null;
    for (const charge of this.charges.values()) if (charge.publicTokenHash === tokenHash) return { ...charge.scope };
    return null;
  }

  async installmentContext(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<ChargeInstallmentContext | null> {
    if (!isChargeUuid(installmentId)) return null;
    const found = this.installments.get(this.key(scope, installmentId));
    if (!found) return null;
    const { scope: _scope, partyId: _party, ...context } = structuredClone(found);
    return context;
  }

  async insert(_tx: unknown, scope: FinanceScope, row: NewCharge): Promise<InsertOutcome> {
    const all = [...this.charges.values()].filter((item) => item.scope.tenantId === scope.tenantId && item.scope.companyId === scope.companyId);
    if (this.charges.has(this.key(scope, row.id)) || all.some((item) => item.createdBy === row.createdBy && item.idempotencyKey === row.idempotencyKey)) return 'duplicate';
    if (all.some((item) => item.installmentId === row.installmentId && (item.status === 'criando' || item.status === 'ativa'))) return 'live_conflict';
    if (all.some((item) => item.installmentId === row.installmentId && item.status === 'falhou' && item.outcomeUncertain)) return 'uncertain_conflict';
    if (!this.installments.has(this.key(scope, row.installmentId))) throw Object.assign(new Error('FK fin_charges_installment_fkey'), { code: '23503' });
    const now = this.clock().toISOString();
    this.charges.set(this.key(scope, row.id), {
      ...structuredClone(row), scope: { ...scope }, status: 'criando', providerChargeId: null, txid: null, pixCopiaECola: null, linhaDigitavel: null,
      barcode: null, checkoutUrl: null, paidAt: null, paidCents: null, failureCode: null, failureMessage: null, outcomeUncertain: false, attemptedAt: null,
      sendingAt: null, cancelReason: null, cancelledAt: null, cancelledBy: null, createdAt: now, updatedAt: now, updatedBy: null, viewedAt: null,
    });
    return 'inserted';
  }

  private get(scope: FinanceScope, id: string): ChargeRecord | null {
    const found = this.charges.get(this.key(scope, id));
    if (!found) return null;
    const { scope: _scope, ...rest } = structuredClone(found);
    return rest;
  }

  async findById(_tx: unknown, scope: FinanceScope, id: string): Promise<ChargeRecord | null> {
    return isChargeUuid(id) ? this.get(scope, id) : null;
  }

  private inScope(scope: FinanceScope): Array<ChargeRecord & { scope: FinanceScope }> {
    return [...this.charges.values()].filter((item) => item.scope.tenantId === scope.tenantId && item.scope.companyId === scope.companyId);
  }

  async findByIdempotency(_tx: unknown, scope: FinanceScope, createdBy: string, key: string): Promise<ChargeRecord | null> {
    const found = this.inScope(scope).find((item) => item.createdBy === createdBy && item.idempotencyKey === key);
    return found ? this.get(scope, found.id) : null;
  }

  async liveForInstallment(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<ChargeRecord | null> {
    const found = this.inScope(scope).find((item) => item.installmentId === installmentId && (item.status === 'criando' || item.status === 'ativa'));
    return found ? this.get(scope, found.id) : null;
  }

  async stalledCreations(_tx: unknown, scope: FinanceScope, kind: ChargeKind, staleBefore: string, limit: number): Promise<ChargeRecord[]> {
    const since = (item: ChargeRecord) => item.attemptedAt ?? item.createdAt;
    return this.inScope(scope).filter((item) => item.status === 'criando' && item.kind === kind && since(item) < staleBefore)
      .sort((a, b) => since(a).localeCompare(since(b))).slice(0, limit).map((item) => this.get(scope, item.id)!);
  }

  async uncertainForInstallment(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<ChargeRecord[]> {
    return this.inScope(scope).filter((item) => item.installmentId === installmentId && item.status === 'falhou' && item.outcomeUncertain)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((item) => this.get(scope, item.id)!);
  }

  async update(_tx: unknown, scope: FinanceScope, id: string, expectedStatus: ChargeStatus, patch: ChargePatch, guard?: ChargeUpdateGuard): Promise<ChargeRecord | null> {
    const current = this.charges.get(this.key(scope, id));
    if (!current || current.status !== expectedStatus) return null;
    if (guard !== undefined && ('sendingAt' in guard ? current.sendingAt !== guard.sendingAt : current.attemptedAt !== guard.attemptedAt)) return null;
    if (patch.status !== undefined && patch.status !== current.status && !TRANSITIONS[current.status].includes(patch.status)) {
      throw Object.assign(new Error('CHARGE_STATUS_TRANSITION'), { code: '23514', hint: 'DZ23_CHARGE_STATUS_TRANSITION' });
    }
    for (const field of WRITE_ONCE) {
      if (patch[field] !== undefined && current[field] !== null && patch[field] !== current[field]) {
        throw Object.assign(new Error('CHARGE_PROVIDER_DATA_IMMUTABLE'), { code: '42501', hint: 'DZ23_CHARGE_PROVIDER_DATA_IMMUTABLE' });
      }
    }
    const { updatedBy, ...rest } = patch;
    Object.assign(current, Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)), { updatedBy, updatedAt: this.clock().toISOString() });
    return this.get(scope, id);
  }

  async claimUncertain(_tx: unknown, scope: FinanceScope, id: string, input: { at: string; staleBefore: string; updatedBy: string }): Promise<ChargeRecord | null> {
    const current = this.charges.get(this.key(scope, id));
    if (!current || current.status !== 'falhou' || !current.outcomeUncertain) return null;
    if (current.sendingAt !== null && !(current.sendingAt < input.staleBefore)) return null;
    Object.assign(current, { sendingAt: input.at, updatedBy: input.updatedBy, updatedAt: this.clock().toISOString() });
    return this.get(scope, id);
  }

  async list(_tx: unknown, scope: FinanceScope, filter: ChargeListFilter, visibility: ChargeVisibility): Promise<{ items: ChargeListRow[]; total: number }> {
    const rows = this.inScope(scope).flatMap((charge) => {
      const installment = this.installments.get(this.key(scope, charge.installmentId));
      if (!installment) return [];
      if (visibility.ownerId !== undefined && installment.ownerId !== visibility.ownerId) return [];
      if (visibility.costCenterIds !== 'all') {
        const allowed = visibility.costCenterIds;
        if (installment.costCenterIds.some((id) => id === null || !allowed.includes(id))) return [];
      }
      if (visibility.bankAccountIds !== 'all' && installment.expectedBankAccountId !== null && !visibility.bankAccountIds.includes(installment.expectedBankAccountId)) return [];
      if (filter.status && charge.status !== filter.status) return [];
      if (filter.kind && charge.kind !== filter.kind) return [];
      if (filter.installmentId && charge.installmentId !== filter.installmentId) return [];
      if (filter.partyId && installment.partyId !== filter.partyId) return [];
      const day = charge.createdAt.slice(0, 10);
      if (filter.from && day < filter.from) return [];
      if (filter.to && day > filter.to) return [];
      return [{ ...this.get(scope, charge.id)!, installmentNumber: installment.number, installmentsCount: installment.installmentsCount,
        documentId: installment.documentId, partyId: installment.partyId ?? null, ownerId: installment.ownerId }];
    }).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    return { total: rows.length, items: rows.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize) };
  }

  async currentOf(_tx: unknown, scope: FinanceScope, ids: readonly string[]): Promise<Set<string>> {
    const all = this.inScope(scope);
    return new Set(all.filter((charge) => ids.includes(charge.id) && ['aberta', 'parcial'].includes(this.installments.get(this.key(scope, charge.installmentId))?.status ?? '')
      && !all.some((other) => other.installmentId === charge.installmentId && other.createdAt > charge.createdAt)).map((charge) => charge.id));
  }

  async leftoverCandidates(_tx: unknown, scope: FinanceScope, input: { leftoverPrefix: string; installmentId?: string; since?: string; limit: number }): Promise<ChargeRecord[]> {
    const sends = this.sends.all();
    const all = this.inScope(scope).filter((charge) => charge.provider.startsWith('parceiro_') && charge.status !== 'criando' && !(charge.status === 'falhou' && charge.outcomeUncertain)
      && (input.installmentId === undefined || charge.installmentId === input.installmentId));
    const open = new Set((await this.sends.lastLooks(null, scope, all.map((charge) => charge.id), input.leftoverPrefix)).filter((look) => look.state !== 'enviado').map((look) => look.recordId));
    return all.filter((charge) => open.has(charge.id) || sends.some((send) => send.recordId === charge.id && send.kind === 'cobranca_gerar' && (send.state === 'incerto' || send.attempts > 1)
      && (input.since === undefined || send.createdAt >= input.since))).slice(0, input.limit).map((charge) => this.get(scope, charge.id)!);
  }

  async idsOfInstallment(_tx: unknown, scope: FinanceScope, installmentId: string): Promise<string[]> {
    return this.inScope(scope).filter((charge) => charge.installmentId === installmentId).map((charge) => charge.id);
  }

  /** Testes: os ids do provedor que já estão em "pagamentos sem título". */
  readonly received = new Set<string>();

  async receivedPayments(_tx: unknown, scope: FinanceScope, providerChargeIds: readonly string[]): Promise<Set<string>> {
    const paid = new Set(this.inScope(scope).filter((charge) => charge.status === 'paga').map((charge) => charge.providerChargeId));
    return new Set(providerChargeIds.filter((id) => this.received.has(id) || paid.has(id)));
  }

  /** Testes: o destino do pagamento que o webhook ou a pessoa deu. */
  readonly reviews = new Map<string, PaidReview>();

  async paidReviews(_tx: unknown, _scope: FinanceScope, ids: readonly string[]): Promise<Map<string, PaidReview>> {
    return new Map([...this.reviews].filter(([id]) => ids.includes(id)));
  }

  async reviewPaid(_tx: unknown, _scope: FinanceScope, input: { chargeId: string }): Promise<void> {
    this.reviews.set(input.chargeId, 'pendente');
  }

  async companyName(_tx: unknown, scope: FinanceScope): Promise<string> {
    return this.companies.get(`${scope.tenantId}|${scope.companyId}`) ?? '';
  }

  async findByTokenHash(_tx: unknown, scope: FinanceScope, tokenHash: string): Promise<ChargeRecord | null> {
    const found = this.inScope(scope).find((item) => item.publicTokenHash === tokenHash);
    return found ? this.get(scope, found.id) : null;
  }

  async markViewed(_tx: unknown, scope: FinanceScope, id: string): Promise<void> {
    const found = this.charges.get(this.key(scope, id));
    // Como o banco: uma vez só, e updated_at/updated_by não mudam.
    if (found && found.viewedAt === null) found.viewedAt = this.clock().toISOString();
  }
}
