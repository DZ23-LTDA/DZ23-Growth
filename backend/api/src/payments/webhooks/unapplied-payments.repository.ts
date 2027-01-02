import { sql } from 'drizzle-orm';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { ChargeKind } from '../payment-provider.port.js';

/**
 * F3-E5: dados dos webhooks de pagamento (migração 20261203001200).
 *
 *   - pagamento sem título (`fin_unapplied_payments`): o dinheiro que chegou e não virou baixa — parcela
 *     já paga, cancelada ou renegociada; o excedente acima do devido; cobrança já encerrada; estorno feito
 *     no provedor. Nasce 'pendente' e só uma pessoa resolve (uma vez). Id determinístico (HKDF) e único
 *     por (empresa, provedor, id do provedor, motivo): o mesmo aviso não cria dois. No estorno conta também o total já estornado.
 *   - aviso de estorno (`fin_refund_notices`, migração 20261229000955): guardado antes de ser registrado; fica 'pendente' até virar pendência.
 *   - estorno de cobrança desconhecida (`provider_unknown_refunds`, migração 20261229000970): sem empresa; só a administração master vê e encerra.
 *   - a cobrança vista pelo webhook (`fin_charges`): achar por id ou pelo id do provedor (ou o
 *     PaymentIntent gravado), marcar 'paga' (compare-and-set na situação) e 'cancelada'/'expirada'.
 *   - cobranças com cancelamento pendente (rotina de retentativa): viva no provedor ('ativa') mas a
 *     parcela já foi cancelada, renegociada ou paga por outro meio, ou reprogramada para depois do
 *     vencimento da cobrança (o cancelamento depois do commit, na B5, pode ter falhado).
 *   - token do caminho do webhook do Pix (`fin_pix_webhook_hooks`): só o SHA-256.
 *
 * Roda na transação de quem chama (já no escopo da empresa: `withTenantScope`); toda leitura filtra pela
 * empresa e o RLS confere de novo. Sem sessão, a empresa vem das funções SECURITY DEFINER
 * `dz23_private.find_charge_owner*` e `find_pix_webhook_owner` (`PaymentWebhookOwners`).
 */
export const UNAPPLIED_REASONS = ['titulo_pago', 'titulo_cancelado', 'titulo_renegociado', 'valor_maior', 'cobranca_encerrada', 'estorno_no_provedor'] as const;
export type UnappliedReason = (typeof UNAPPLIED_REASONS)[number];
export const UNAPPLIED_RESOLUTIONS = ['aplicar_em_outra_parcela', 'devolvido_ao_cliente', 'credito_do_cliente'] as const;
export type UnappliedResolution = (typeof UNAPPLIED_RESOLUTIONS)[number];
export type UnappliedStatus = 'pendente' | 'resolvido';

export interface UnappliedPayment {
  id: string;
  chargeId: string;
  installmentId: string;
  provider: string;
  providerChargeId: string;
  amountCents: number;
  paidAt: string;
  paidOn: string;
  reason: UnappliedReason;
  status: UnappliedStatus;
  resolution: UnappliedResolution | null;
  resolutionInstallmentId: string | null;
  resolutionSettlementId: string | null;
  resolutionNote: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  createdAt: string;
  createdBy: string;
}

export type NewUnappliedPayment = Pick<UnappliedPayment, 'id' | 'chargeId' | 'installmentId' | 'provider' | 'providerChargeId' | 'amountCents' | 'paidAt' | 'paidOn'
  | 'reason' | 'createdBy'> & {
  /** REQ-F3-020: total já estornado depois desta linha; ausente no primeiro estorno do valor todo. */
  refundTotalCents?: number;
};

export type UnappliedResolutionPatch = {
  resolution: UnappliedResolution;
  resolutionInstallmentId: string | null;
  resolutionSettlementId: string | null;
  resolutionNote: string | null;
  resolvedBy: string;
  resolvedAt: string;
};

export type WebhookChargeStatus = 'criando' | 'ativa' | 'paga' | 'cancelada' | 'expirada' | 'falhou';

/** O que o webhook precisa da cobrança. */
export interface WebhookCharge {
  id: string;
  installmentId: string;
  kind: ChargeKind;
  provider: string;
  status: WebhookChargeStatus;
  amountCents: number;
  providerChargeId: string | null;
  providerPaymentRef: string | null;
  paidAt: string | null;
  paidCents: number | null;
}

export type ChargeLookup = { chargeId: string } | { provider: string; providerRef: string };

/**
 * Cobrança viva no provedor cuja parcela já não deveria ser cobrada (cancelamento pendente): a 'ativa' e, desde a
 * F3-FIX3, a tentativa INCERTA ('falhou' + dúvida: pode existir viva lá). Reprogramação: vencimento novo depois
 * do da cobrança OU qualquer reprogramação registrada (trilha `finance.installment.reschedule`) depois de a
 * cobrança nascer — inclusive para data ANTERIOR, que a comparação de datas não pega (o vencimento da cobrança
 * pode ser legitimamente posterior ao da parcela: próximo dia útil, cobrança de vencida, reemissão).
 */
export interface CancelPendingCharge {
  chargeId: string;
  installmentId: string;
  reason: 'parcela_cancelada' | 'parcela_renegociada' | 'parcela_paga' | 'parcela_reprogramada';
}

/**
 * F3-FIX4 (5.1): reconsulta agendada de uma cobrança cujo aviso "pago" chegou com o provedor ainda dizendo
 * "ativa" (`fin_charge_payment_rechecks`, migração 001750). Uma por cobrança; resolvida quando o provedor confirma
 * (baixa), quando a cobrança encerra ou quando o prazo acaba.
 */
export interface PaymentRecheck {
  chargeId: string;
  provider: string;
  providerChargeId: string;
  firstNoticeAt: string;
  nextCheckAt: string;
  attempts: number;
}

export type PaymentRecheckResolution = 'paga' | 'encerrada' | 'prazo_esgotado';

/**
 * REQ-F3-020: por que a reconsulta não terminou. Gravado em `last_provider_status`; qualquer outro valor ali é o status que o provedor deu
 * (`nao_confirmado`).
 */
export const RECHECK_FAILURE_REASONS = ['sem_resposta', 'sem_conta', 'sem_credencial', 'falha'] as const;
export type RecheckFailureReason = (typeof RECHECK_FAILURE_REASONS)[number];
export type StoppedNoticeReason = RecheckFailureReason | 'nao_confirmado';

export const stoppedNoticeReason = (lastProviderStatus: string | null): StoppedNoticeReason =>
  RECHECK_FAILURE_REASONS.find((reason) => reason === lastProviderStatus) ?? 'nao_confirmado';

/** Aviso de pagamento sem baixa: `parado` = o prazo acabou e só uma pessoa manda tentar; `tentando` = a rotina falhou e volta sozinha. */
export interface StoppedPaymentNotice {
  chargeId: string;
  state: 'parado' | 'tentando';
  reason: StoppedNoticeReason;
  amountCents: number;
  payerName: string | null;
  description: string;
  firstNoticeAt: string;
  attempts: number;
  nextCheckAt: string | null;
}

/** Quantos avisos parados a lista devolve (os mais antigos primeiro). */
export const STOPPED_NOTICES_LIMIT = 200;

export type PaymentRecheckRow = PaymentRecheck & { resolution: PaymentRecheckResolution | null; lastProviderStatus: string | null };

/**
 * REQ-F3-020: por que o estorno avisado ainda não foi registrado. `sem_valor` = o provedor avisou um estorno parcial e ainda não mostra valor além do já
 * registrado; `em_processamento` = o provedor mostra um estorno que ainda não concluiu; `valor_maior_que_o_pago` = o total informado passa do que o
 * cliente pagou, e uma pessoa confere antes de registrar.
 */
export type RefundNoticeReason = 'sem_valor' | 'em_processamento' | 'valor_maior_que_o_pago' | 'sem_resposta' | 'sem_credencial' | 'falha';

export interface RefundNotice {
  id: string;
  chargeId: string;
  provider: string;
  providerChargeId: string;
  eventId: string;
  payloadSha256: string;
  /** Total já estornado da cobrança no provedor; `null` com `totalUnknown` falso = o valor todo. */
  refundTotalCents: number | null;
  totalUnknown: boolean;
  feeRefundedCents: number | null;
  occurredAt: string;
  occurredOn: string;
  receivedAt: string;
  nextAttemptAt: string;
  attempts: number;
  lastReason: RefundNoticeReason | null;
  status: 'pendente' | 'registrado';
  /** Encerrado por uma pessoa sem o valor do provedor: até quando o provedor ainda é perguntado, em `nextAttemptAt`. */
  recheckUntil: string | null;
}

export type NewRefundNotice = Omit<RefundNotice, 'attempts' | 'lastReason' | 'status' | 'recheckUntil'> & { createdBy: string };

/** Estorno avisado e ainda não registrado, como a tela mostra. */
export interface StoppedRefundNotice {
  id: string;
  chargeId: string;
  reason: RefundNoticeReason;
  /** `null` = o provedor não informou o valor deste estorno parcial. */
  amountCents: number | null;
  chargeAmountCents: number;
  payerName: string | null;
  description: string;
  receivedAt: string;
  attempts: number;
}

/** Estorno de uma cobrança que o DZ23 não conhece: não há empresa a quem mostrar. Nenhum dado de pessoa. */
export interface UnknownRefund {
  provider: string;
  providerChargeId: string;
  eventId: string;
  /** `null` = o provedor não disse o valor no aviso. */
  refundTotalCents: number | null;
}

export interface PaymentRecheckPatch {
  nextCheckAt?: string;
  attempts?: number;
  lastProviderStatus?: string | null;
  resolvedAt?: string;
  resolution?: PaymentRecheckResolution;
  actorId: string;
}

export interface UnappliedListFilter {
  status?: UnappliedStatus;
  page: number;
  pageSize: number;
}

export interface PaymentWebhookRepository<Tx = DatabaseTransaction> {
  /** `false` quando o mesmo (provedor, id do provedor, motivo) já estava gravado. */
  insertUnapplied(tx: Tx, scope: FinanceScope, row: NewUnappliedPayment): Promise<boolean>;
  listUnapplied(tx: Tx, scope: FinanceScope, filter: UnappliedListFilter): Promise<{ items: UnappliedPayment[]; total: number }>;
  /** `lock`: `SELECT … FOR UPDATE` (resolver uma vez, mesmo com dois cliques). */
  findUnapplied(tx: Tx, scope: FinanceScope, id: string, lock?: boolean): Promise<UnappliedPayment | null>;
  /** Só de 'pendente'; senão `null`. */
  resolveUnapplied(tx: Tx, scope: FinanceScope, id: string, patch: UnappliedResolutionPatch): Promise<UnappliedPayment | null>;

  findCharge(tx: Tx, scope: FinanceScope, lookup: ChargeLookup): Promise<WebhookCharge | null>;
  /** Compare-and-set: só se ainda estiver em `expected`. */
  markChargePaid(tx: Tx, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa',
    input: { paidAt: string; paidCents: number; paymentRef: string | null; actorId: string }): Promise<boolean>;
  markChargeEnded(tx: Tx, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa', status: 'cancelada' | 'expirada', actorId: string): Promise<boolean>;
  listCancelPending(tx: Tx, scope: FinanceScope, limit: number): Promise<CancelPendingCharge[]>;

  /** F3-FIX4 (5.1): agenda (ou reabre) a reconsulta da cobrança; mantém o horário mais cedo e a 1ª data do aviso. */
  scheduleRecheck(tx: Tx, scope: FinanceScope, input: { chargeId: string; provider: string; providerChargeId: string; at: string; nextCheckAt: string; actorId: string }): Promise<void>;
  /** Reconsultas abertas com horário até `now`, as mais antigas primeiro. */
  listDueRechecks(tx: Tx, scope: FinanceScope, now: string, limit: number): Promise<PaymentRecheck[]>;
  updateRecheck(tx: Tx, scope: FinanceScope, chargeId: string, patch: PaymentRecheckPatch): Promise<void>;

  /** REQ-F3-020: avisos parados ou falhando, só de cobrança ainda viva. */
  listStoppedNotices(tx: Tx, scope: FinanceScope): Promise<StoppedPaymentNotice[]>;
  /** A reconsulta da cobrança, em qualquer estado, travada (`FOR UPDATE`). */
  findRecheck(tx: Tx, scope: FinanceScope, chargeId: string): Promise<PaymentRecheckRow | null>;
  /** Devolve à fila uma reconsulta aberta ou com o prazo esgotado; a data do primeiro aviso não muda. */
  reopenRecheck(tx: Tx, scope: FinanceScope, chargeId: string, input: { nextCheckAt: string; actorId: string }): Promise<void>;

  /** REQ-F3-020: o que já está registrado como estornado da cobrança. `open` = há estorno do valor todo registrado sem o total informado. */
  refundedSoFar(tx: Tx, scope: FinanceScope, chargeId: string): Promise<{ count: number; cents: number; open: boolean }>;
  /** Guarda o aviso; o mesmo evento não entra duas vezes. */
  keepRefundNotice(tx: Tx, scope: FinanceScope, notice: NewRefundNotice): Promise<void>;
  /** Travado (`FOR UPDATE`). */
  findRefundNotice(tx: Tx, scope: FinanceScope, id: string): Promise<RefundNotice | null>;
  /** Os pendentes vencidos e, depois deles, os encerrados por uma pessoa que ainda são perguntados. */
  listDueRefundNotices(tx: Tx, scope: FinanceScope, now: string, limit: number): Promise<string[]>;
  /** Pendentes que já falharam ou passaram da hora, os mais antigos primeiro. */
  listStoppedRefunds(tx: Tx, scope: FinanceScope, now: string): Promise<StoppedRefundNotice[]>;
  postponeRefundNotice(tx: Tx, scope: FinanceScope, id: string, input: { reason: RefundNoticeReason; nextAttemptAt: string; actorId: string }): Promise<void>;
  /** `recheck`: o aviso fecha, e o provedor continua sendo perguntado até `until`. */
  closeRefundNotice(tx: Tx, scope: FinanceScope, id: string, input: { at: string; actorId: string; recheck?: { until: string; nextAt: string } }): Promise<void>;
  /** Próxima pergunta de um aviso encerrado por uma pessoa; `null` = não pergunta mais. */
  scheduleRefundRecheck(tx: Tx, scope: FinanceScope, id: string, input: { nextAt: string | null; actorId: string }): Promise<void>;
  /** O provedor mostrou valor novo depois que uma pessoa encerrou: o aviso volta para a fila. */
  reopenRefundNotice(tx: Tx, scope: FinanceScope, id: string, input: { at: string; actorId: string }): Promise<void>;

  insertPixHook(tx: Tx, scope: FinanceScope, row: { id: string; tokenSha256: string; createdBy: string }): Promise<void>;
  /** Ativa o token novo e revoga o ativo anterior (o PSP já aceitou a URL nova). */
  activatePixHook(tx: Tx, scope: FinanceScope, id: string, actorId: string, at: string): Promise<void>;
  revokePixHook(tx: Tx, scope: FinanceScope, id: string, actorId: string, at: string): Promise<void>;
}

/** A empresa (só tenant/company) sem sessão, pelas funções SECURITY DEFINER da migração 001200. */
export interface PaymentWebhookOwners {
  chargeOwner(provider: string, providerRef: string): Promise<FinanceScope | null>;
  chargeOwnerById(provider: string, chargeId: string): Promise<FinanceScope | null>;
  pixHookOwner(tokenSha256: string): Promise<FinanceScope | null>;
  /** Guarda, uma vez por aviso, o estorno de cobrança desconhecida. */
  keepUnknownRefund(refund: UnknownRefund): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const HASH = /^[0-9a-f]{64}$/u;
const PROVIDER = /^(pix_bcb|stripe|parceiro_[a-z0-9_]{1,40})$/u;
export const isWebhookUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

const iso = (value: Date | string) => (value instanceof Date ? value : new Date(value)).toISOString();
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value));

type UnappliedDbRow = {
  id: string; charge_id: string; installment_id: string; provider: string; provider_charge_id: string; amount_cents: string; paid_at: Date | string;
  paid_on: string; reason: UnappliedReason; status: UnappliedStatus; resolution: UnappliedResolution | null; resolution_installment_id: string | null;
  resolution_settlement_id: string | null; resolution_note: string | null; resolved_by: string | null; resolved_at: Date | string | null;
  created_at: Date | string; created_by: string;
};

const UNAPPLIED_COLUMNS = sql.raw(`u.id, u.charge_id, u.installment_id, u.provider, u.provider_charge_id, u.amount_cents::text AS amount_cents, u.paid_at,
  u.paid_on::text AS paid_on, u.reason, u.status, u.resolution, u.resolution_installment_id, u.resolution_settlement_id, u.resolution_note, u.resolved_by,
  u.resolved_at, u.created_at, u.created_by`);

function toUnapplied(row: UnappliedDbRow): UnappliedPayment {
  return {
    id: row.id, chargeId: row.charge_id, installmentId: row.installment_id, provider: row.provider, providerChargeId: row.provider_charge_id,
    amountCents: Number(row.amount_cents), paidAt: iso(row.paid_at), paidOn: row.paid_on, reason: row.reason, status: row.status, resolution: row.resolution,
    resolutionInstallmentId: row.resolution_installment_id, resolutionSettlementId: row.resolution_settlement_id, resolutionNote: row.resolution_note,
    resolvedBy: row.resolved_by, resolvedAt: isoOrNull(row.resolved_at), createdAt: iso(row.created_at), createdBy: row.created_by,
  };
}

type ChargeDbRow = {
  id: string; installment_id: string; kind: ChargeKind; provider: string; status: WebhookChargeStatus; amount_cents: string; provider_charge_id: string | null;
  provider_payment_ref: string | null; paid_at: Date | string | null; paid_cents: string | null;
};

function toCharge(row: ChargeDbRow): WebhookCharge {
  return {
    id: row.id, installmentId: row.installment_id, kind: row.kind, provider: row.provider, status: row.status, amountCents: Number(row.amount_cents),
    providerChargeId: row.provider_charge_id, providerPaymentRef: row.provider_payment_ref, paidAt: isoOrNull(row.paid_at),
    paidCents: row.paid_cents === null ? null : Number(row.paid_cents),
  };
}

const CHARGE_COLUMNS = sql.raw(`c.id, c.installment_id, c.kind, c.provider, c.status, c.amount_cents::text AS amount_cents, c.provider_charge_id,
  c.provider_payment_ref, c.paid_at, c.paid_cents::text AS paid_cents`);

export class DrizzlePaymentWebhookRepository implements PaymentWebhookRepository<DatabaseTransaction> {
  async insertUnapplied(tx: DatabaseTransaction, scope: FinanceScope, row: NewUnappliedPayment): Promise<boolean> {
    const result = await tx.execute(sql`INSERT INTO public.fin_unapplied_payments
        (id, tenant_id, company_id, charge_id, installment_id, provider, provider_charge_id, amount_cents, paid_at, paid_on, reason, refund_total_cents, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.chargeId}::uuid, ${row.installmentId}::uuid, ${row.provider}, ${row.providerChargeId},
        ${row.amountCents}, ${row.paidAt}::timestamptz, ${row.paidOn}::date, ${row.reason}, ${row.refundTotalCents ?? null}, ${row.createdBy})
      ON CONFLICT DO NOTHING
      RETURNING id`);
    return result.rows.length > 0;
  }

  async listUnapplied(tx: DatabaseTransaction, scope: FinanceScope, filter: UnappliedListFilter): Promise<{ items: UnappliedPayment[]; total: number }> {
    const status = filter.status ?? null;
    const offset = (filter.page - 1) * filter.pageSize;
    const rows = await tx.execute(sql`SELECT ${UNAPPLIED_COLUMNS}, pg_catalog.count(*) OVER () AS total
        FROM public.fin_unapplied_payments AS u
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId}
         AND (${status}::text IS NULL OR u.status = ${status}::text)
       ORDER BY u.created_at DESC, u.id
       LIMIT ${filter.pageSize} OFFSET ${offset}`);
    const items = (rows.rows as Array<UnappliedDbRow & { total: string }>);
    if (items.length > 0 || offset === 0) return { items: items.map(toUnapplied), total: items.length > 0 ? Number(items[0]!.total) : 0 };
    // F3-FIX6: página depois da última — a janela não traz linha, então o total vem de uma contagem própria.
    const counted = await tx.execute(sql`SELECT pg_catalog.count(*)::bigint AS total FROM public.fin_unapplied_payments AS u
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId}
         AND (${status}::text IS NULL OR u.status = ${status}::text)`);
    return { items: [], total: Number((counted.rows[0] as { total?: string | number } | undefined)?.total ?? 0) };
  }

  async findUnapplied(tx: DatabaseTransaction, scope: FinanceScope, id: string, lock = false): Promise<UnappliedPayment | null> {
    if (!isWebhookUuid(id)) return null;
    const rows = await tx.execute(sql`SELECT ${UNAPPLIED_COLUMNS} FROM public.fin_unapplied_payments AS u
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND u.id = ${id}::uuid ${lock ? sql`FOR UPDATE` : sql``}`);
    const row = rows.rows[0] as UnappliedDbRow | undefined;
    return row ? toUnapplied(row) : null;
  }

  async resolveUnapplied(tx: DatabaseTransaction, scope: FinanceScope, id: string, patch: UnappliedResolutionPatch): Promise<UnappliedPayment | null> {
    const rows = await tx.execute(sql`UPDATE public.fin_unapplied_payments AS u
         SET status = 'resolvido', resolution = ${patch.resolution}, resolution_installment_id = ${patch.resolutionInstallmentId}::uuid,
             resolution_settlement_id = ${patch.resolutionSettlementId}::uuid, resolution_note = ${patch.resolutionNote}, resolved_by = ${patch.resolvedBy},
             resolved_at = ${patch.resolvedAt}::timestamptz, updated_by = ${patch.resolvedBy}
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND u.id = ${id}::uuid AND u.status = 'pendente'
       RETURNING ${UNAPPLIED_COLUMNS}`);
    const row = rows.rows[0] as UnappliedDbRow | undefined;
    return row ? toUnapplied(row) : null;
  }

  async findCharge(tx: DatabaseTransaction, scope: FinanceScope, lookup: ChargeLookup): Promise<WebhookCharge | null> {
    let where;
    if ('chargeId' in lookup) {
      if (!isWebhookUuid(lookup.chargeId)) return null;
      where = sql`c.id = ${lookup.chargeId}::uuid`;
    } else {
      where = sql`c.provider = ${lookup.provider} AND (c.provider_charge_id = ${lookup.providerRef} OR c.provider_payment_ref = ${lookup.providerRef})`;
    }
    const rows = await tx.execute(sql`SELECT ${CHARGE_COLUMNS} FROM public.fin_charges AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND ${where}
       ORDER BY c.created_at DESC LIMIT 1`);
    const row = rows.rows[0] as ChargeDbRow | undefined;
    return row ? toCharge(row) : null;
  }

  async markChargePaid(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa',
    input: { paidAt: string; paidCents: number; paymentRef: string | null; actorId: string }): Promise<boolean> {
    const rows = await tx.execute(sql`UPDATE public.fin_charges AS c
         SET status = 'paga', paid_at = ${input.paidAt}::timestamptz, paid_cents = ${input.paidCents},
             provider_payment_ref = COALESCE(c.provider_payment_ref, ${input.paymentRef}::text), updated_by = ${input.actorId}
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${chargeId}::uuid AND c.status = ${expected}
       RETURNING c.id`);
    return rows.rows.length > 0;
  }

  async markChargeEnded(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa', status: 'cancelada' | 'expirada', actorId: string): Promise<boolean> {
    const rows = status === 'cancelada'
      ? await tx.execute(sql`UPDATE public.fin_charges AS c
           SET status = 'cancelada', cancel_reason = 'Cancelada no provedor.', cancelled_at = pg_catalog.now(), cancelled_by = ${actorId}, updated_by = ${actorId}
         WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${chargeId}::uuid AND c.status = ${expected}
         RETURNING c.id`)
      : await tx.execute(sql`UPDATE public.fin_charges AS c SET status = 'expirada', updated_by = ${actorId}
         WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${chargeId}::uuid AND c.status = ${expected}
         RETURNING c.id`);
    return rows.rows.length > 0;
  }

  async listCancelPending(tx: DatabaseTransaction, scope: FinanceScope, limit: number): Promise<CancelPendingCharge[]> {
    const rows = await tx.execute(sql`SELECT c.id AS charge_id, c.installment_id,
          CASE WHEN i.status = 'cancelada' OR d.status = 'cancelado' THEN 'parcela_cancelada'
               WHEN i.status = 'renegociada' OR d.status = 'renegociado' THEN 'parcela_renegociada'
               WHEN i.status = 'paga' THEN 'parcela_paga'
               ELSE 'parcela_reprogramada' END AS reason
        FROM public.fin_charges AS c
        JOIN public.fin_installments AS i ON i.tenant_id = c.tenant_id AND i.company_id = c.company_id AND i.id = c.installment_id
        JOIN public.fin_documents AS d ON d.tenant_id = i.tenant_id AND d.company_id = i.company_id AND d.id = i.document_id
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId}
         AND ((c.status = 'ativa' AND c.provider_charge_id IS NOT NULL) OR (c.status = 'falhou' AND c.outcome_uncertain))
         AND (i.status IN ('cancelada', 'renegociada', 'paga') OR d.status <> 'ativo'
              OR (c.due_date IS NOT NULL AND c.kind IN ('boleto_pix', 'pix') AND i.due_date > c.due_date)
              OR (c.due_date IS NOT NULL AND c.kind IN ('boleto_pix', 'pix') AND EXISTS (
                    SELECT 1 FROM public.audit_trail AS a
                     WHERE a.tenant_id = c.tenant_id AND a.company_id = c.company_id AND a.resource = 'fin_installments'
                       AND a.record_id = c.installment_id::text AND a.action = 'finance.installment.reschedule'
                       AND a.occurred_at >= c.created_at)))
       ORDER BY c.updated_at, c.id
       LIMIT ${limit}`);
    return (rows.rows as Array<{ charge_id: string; installment_id: string; reason: CancelPendingCharge['reason'] }>)
      .map((row) => ({ chargeId: row.charge_id, installmentId: row.installment_id, reason: row.reason }));
  }

  async scheduleRecheck(tx: DatabaseTransaction, scope: FinanceScope, input: { chargeId: string; provider: string; providerChargeId: string; at: string; nextCheckAt: string; actorId: string }): Promise<void> {
    await tx.execute(sql`INSERT INTO public.fin_charge_payment_rechecks
        (tenant_id, company_id, charge_id, provider, provider_charge_id, first_notice_at, next_check_at, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.chargeId}::uuid, ${input.provider}, ${input.providerChargeId}, ${input.at}::timestamptz,
        ${input.nextCheckAt}::timestamptz, ${input.actorId})
      ON CONFLICT (tenant_id, company_id, charge_id) DO UPDATE
        SET next_check_at = CASE WHEN fin_charge_payment_rechecks.resolved_at IS NULL
                                 THEN LEAST(fin_charge_payment_rechecks.next_check_at, EXCLUDED.next_check_at) ELSE EXCLUDED.next_check_at END,
            first_notice_at = CASE WHEN fin_charge_payment_rechecks.resolved_at IS NULL THEN fin_charge_payment_rechecks.first_notice_at ELSE EXCLUDED.first_notice_at END,
            attempts = CASE WHEN fin_charge_payment_rechecks.resolved_at IS NULL THEN fin_charge_payment_rechecks.attempts ELSE 0 END,
            resolved_at = NULL, resolution = NULL, updated_by = ${input.actorId}`);
  }

  async listDueRechecks(tx: DatabaseTransaction, scope: FinanceScope, now: string, limit: number): Promise<PaymentRecheck[]> {
    const rows = await tx.execute(sql`SELECT r.charge_id::text AS charge_id, r.provider, r.provider_charge_id, r.first_notice_at, r.next_check_at, r.attempts
        FROM public.fin_charge_payment_rechecks AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.resolved_at IS NULL AND r.next_check_at <= ${now}::timestamptz
       ORDER BY r.next_check_at, r.charge_id
       LIMIT ${Math.max(1, Math.min(limit, 500))}`);
    return (rows.rows as Array<{ charge_id: string; provider: string; provider_charge_id: string; first_notice_at: Date | string; next_check_at: Date | string; attempts: number | string }>)
      .map((row) => ({ chargeId: row.charge_id, provider: row.provider, providerChargeId: row.provider_charge_id, firstNoticeAt: iso(row.first_notice_at),
        nextCheckAt: iso(row.next_check_at), attempts: Number(row.attempts) }));
  }

  async updateRecheck(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string, patch: PaymentRecheckPatch): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_charge_payment_rechecks AS r
         SET next_check_at = COALESCE(${patch.nextCheckAt ?? null}::timestamptz, r.next_check_at),
             attempts = COALESCE(${patch.attempts ?? null}::integer, r.attempts),
             last_provider_status = CASE WHEN ${patch.lastProviderStatus !== undefined} THEN ${patch.lastProviderStatus ?? null}::text ELSE r.last_provider_status END,
             resolved_at = COALESCE(${patch.resolvedAt ?? null}::timestamptz, r.resolved_at),
             resolution = COALESCE(${patch.resolution ?? null}::text, r.resolution),
             updated_by = ${patch.actorId}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.charge_id = ${chargeId}::uuid AND r.resolved_at IS NULL`);
  }

  async listStoppedNotices(tx: DatabaseTransaction, scope: FinanceScope): Promise<StoppedPaymentNotice[]> {
    const rows = await tx.execute(sql`SELECT r.charge_id::text AS charge_id, r.resolution, r.last_provider_status, r.first_notice_at, r.next_check_at, r.attempts,
          c.amount_cents::text AS amount_cents, c.payer ->> 'name' AS payer_name, c.description
        FROM public.fin_charge_payment_rechecks AS r
        JOIN public.fin_charges AS c ON c.tenant_id = r.tenant_id AND c.company_id = r.company_id AND c.id = r.charge_id
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND c.status IN ('criando', 'ativa')
         AND (r.resolution = 'prazo_esgotado'
              OR (r.resolved_at IS NULL AND r.attempts > 0 AND r.last_provider_status IN (${sql.join(RECHECK_FAILURE_REASONS.map((reason) => sql`${reason}`), sql`, `)})))
       ORDER BY r.first_notice_at, r.charge_id
       LIMIT ${STOPPED_NOTICES_LIMIT}`);
    return (rows.rows as Array<{ charge_id: string; resolution: string | null; last_provider_status: string | null; first_notice_at: Date | string; next_check_at: Date | string;
      attempts: number | string; amount_cents: string; payer_name: string | null; description: string }>).map((row) => ({
      chargeId: row.charge_id, state: row.resolution === null ? 'tentando' : 'parado', reason: stoppedNoticeReason(row.last_provider_status),
      amountCents: Number(row.amount_cents), payerName: row.payer_name, description: row.description, firstNoticeAt: iso(row.first_notice_at), attempts: Number(row.attempts),
      nextCheckAt: row.resolution === null ? iso(row.next_check_at) : null,
    }));
  }

  async findRecheck(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string): Promise<PaymentRecheckRow | null> {
    if (!isWebhookUuid(chargeId)) return null;
    const rows = await tx.execute(sql`SELECT r.charge_id::text AS charge_id, r.provider, r.provider_charge_id, r.first_notice_at, r.next_check_at, r.attempts, r.resolution,
          r.last_provider_status
        FROM public.fin_charge_payment_rechecks AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.charge_id = ${chargeId}::uuid
       FOR UPDATE`);
    const row = rows.rows[0] as { charge_id: string; provider: string; provider_charge_id: string; first_notice_at: Date | string; next_check_at: Date | string;
      attempts: number | string; resolution: PaymentRecheckResolution | null; last_provider_status: string | null } | undefined;
    return row ? { chargeId: row.charge_id, provider: row.provider, providerChargeId: row.provider_charge_id, firstNoticeAt: iso(row.first_notice_at),
      nextCheckAt: iso(row.next_check_at), attempts: Number(row.attempts), resolution: row.resolution, lastProviderStatus: row.last_provider_status } : null;
  }

  async reopenRecheck(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string, input: { nextCheckAt: string; actorId: string }): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_charge_payment_rechecks AS r
         SET next_check_at = ${input.nextCheckAt}::timestamptz, resolved_at = NULL, resolution = NULL, updated_by = ${input.actorId}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.charge_id = ${chargeId}::uuid
         AND (r.resolved_at IS NULL OR r.resolution = 'prazo_esgotado')`);
  }

  async refundedSoFar(tx: DatabaseTransaction, scope: FinanceScope, chargeId: string): Promise<{ count: number; cents: number; open: boolean }> {
    const rows = await tx.execute(sql`SELECT pg_catalog.count(*)::integer AS count, COALESCE(pg_catalog.sum(u.amount_cents), 0)::text AS cents,
          COALESCE(pg_catalog.bool_or(u.refund_total_cents IS NULL), false) AS open
        FROM public.fin_unapplied_payments AS u
       WHERE u.tenant_id = ${scope.tenantId} AND u.company_id = ${scope.companyId} AND u.charge_id = ${chargeId}::uuid AND u.reason = 'estorno_no_provedor'`);
    const row = rows.rows[0] as { count: number; cents: string; open: boolean };
    return { count: Number(row.count), cents: Number(row.cents), open: row.open };
  }

  async keepRefundNotice(tx: DatabaseTransaction, scope: FinanceScope, notice: NewRefundNotice): Promise<void> {
    await tx.execute(sql`INSERT INTO public.fin_refund_notices
        (id, tenant_id, company_id, charge_id, provider, provider_charge_id, event_id, payload_sha256, refund_total_cents, total_unknown, fee_refunded_cents,
         occurred_at, occurred_on, received_at, next_attempt_at, created_by)
      VALUES (${notice.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${notice.chargeId}::uuid, ${notice.provider}, ${notice.providerChargeId}, ${notice.eventId},
        ${notice.payloadSha256}, ${notice.refundTotalCents}, ${notice.totalUnknown}, ${notice.feeRefundedCents}, ${notice.occurredAt}::timestamptz,
        ${notice.occurredOn}::date, ${notice.receivedAt}::timestamptz, ${notice.nextAttemptAt}::timestamptz, ${notice.createdBy})
      ON CONFLICT DO NOTHING`);
  }

  async findRefundNotice(tx: DatabaseTransaction, scope: FinanceScope, id: string): Promise<RefundNotice | null> {
    if (!isWebhookUuid(id)) return null;
    const rows = await tx.execute(sql`SELECT n.id::text AS id, n.charge_id::text AS charge_id, n.provider, n.provider_charge_id, n.event_id, n.payload_sha256,
          n.refund_total_cents::text AS refund_total_cents, n.total_unknown, n.fee_refunded_cents::text AS fee_refunded_cents, n.occurred_at, n.occurred_on::text AS occurred_on,
          n.received_at, n.next_attempt_at, n.attempts, n.last_reason, n.status, n.recheck_until
        FROM public.fin_refund_notices AS n
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${id}::uuid FOR UPDATE`);
    const row = rows.rows[0] as { id: string; charge_id: string; provider: string; provider_charge_id: string; event_id: string; payload_sha256: string;
      refund_total_cents: string | null; total_unknown: boolean; fee_refunded_cents: string | null; occurred_at: Date | string; occurred_on: string; received_at: Date | string;
      next_attempt_at: Date | string; attempts: number | string; last_reason: RefundNoticeReason | null; status: RefundNotice['status'];
      recheck_until: Date | string | null } | undefined;
    return row ? { id: row.id, chargeId: row.charge_id, provider: row.provider, providerChargeId: row.provider_charge_id, eventId: row.event_id, payloadSha256: row.payload_sha256,
      refundTotalCents: row.refund_total_cents === null ? null : Number(row.refund_total_cents), totalUnknown: row.total_unknown,
      feeRefundedCents: row.fee_refunded_cents === null ? null : Number(row.fee_refunded_cents), occurredAt: iso(row.occurred_at), occurredOn: row.occurred_on,
      receivedAt: iso(row.received_at), nextAttemptAt: iso(row.next_attempt_at), attempts: Number(row.attempts), lastReason: row.last_reason, status: row.status,
      recheckUntil: row.recheck_until === null ? null : iso(row.recheck_until) } : null;
  }

  async listDueRefundNotices(tx: DatabaseTransaction, scope: FinanceScope, now: string, limit: number): Promise<string[]> {
    const rows = await tx.execute(sql`SELECT n.id::text AS id FROM public.fin_refund_notices AS n
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND (n.status = 'pendente' OR n.recheck_until IS NOT NULL) AND n.next_attempt_at <= ${now}::timestamptz
       ORDER BY n.status, n.next_attempt_at, n.id LIMIT ${Math.max(1, Math.min(limit, 500))}`);
    return (rows.rows as Array<{ id: string }>).map((row) => row.id);
  }

  async listStoppedRefunds(tx: DatabaseTransaction, scope: FinanceScope, now: string): Promise<StoppedRefundNotice[]> {
    const rows = await tx.execute(sql`SELECT n.id::text AS id, n.charge_id::text AS charge_id, n.last_reason, n.received_at, n.attempts, n.total_unknown,
          COALESCE(n.refund_total_cents, c.paid_cents, c.amount_cents)::text AS amount_cents, c.amount_cents::text AS charge_amount_cents, c.payer ->> 'name' AS payer_name, c.description
        FROM public.fin_refund_notices AS n
        JOIN public.fin_charges AS c ON c.tenant_id = n.tenant_id AND c.company_id = n.company_id AND c.id = n.charge_id
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.status = 'pendente'
         AND (n.attempts > 0 OR n.next_attempt_at <= ${now}::timestamptz)
       ORDER BY n.received_at, n.id
       LIMIT ${STOPPED_NOTICES_LIMIT}`);
    return (rows.rows as Array<{ id: string; charge_id: string; last_reason: RefundNoticeReason | null; received_at: Date | string; attempts: number | string; total_unknown: boolean;
      amount_cents: string; charge_amount_cents: string; payer_name: string | null; description: string }>).map((row) => ({
      id: row.id, chargeId: row.charge_id, reason: row.last_reason ?? 'falha', amountCents: row.total_unknown ? null : Number(row.amount_cents),
      chargeAmountCents: Number(row.charge_amount_cents), payerName: row.payer_name, description: row.description, receivedAt: iso(row.received_at), attempts: Number(row.attempts),
    }));
  }

  async postponeRefundNotice(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { reason: RefundNoticeReason; nextAttemptAt: string; actorId: string }): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_refund_notices AS n
         SET attempts = LEAST(n.attempts + 1, 1000000), last_reason = ${input.reason}, next_attempt_at = ${input.nextAttemptAt}::timestamptz, updated_by = ${input.actorId}
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${id}::uuid AND n.status = 'pendente'`);
  }

  async closeRefundNotice(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { at: string; actorId: string; recheck?: { until: string; nextAt: string } }): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_refund_notices AS n SET status = 'registrado', applied_at = ${input.at}::timestamptz, updated_by = ${input.actorId},
           recheck_until = ${input.recheck?.until ?? null}::timestamptz, next_attempt_at = COALESCE(${input.recheck?.nextAt ?? null}::timestamptz, n.next_attempt_at)
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${id}::uuid AND n.status = 'pendente'`);
  }

  async scheduleRefundRecheck(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { nextAt: string | null; actorId: string }): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_refund_notices AS n SET updated_by = ${input.actorId}, next_attempt_at = COALESCE(${input.nextAt}::timestamptz, n.next_attempt_at),
           recheck_until = CASE WHEN ${input.nextAt}::timestamptz IS NULL THEN NULL ELSE n.recheck_until END
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${id}::uuid AND n.recheck_until IS NOT NULL`);
  }

  async reopenRefundNotice(tx: DatabaseTransaction, scope: FinanceScope, id: string, input: { at: string; actorId: string }): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_refund_notices AS n SET status = 'pendente', applied_at = NULL, recheck_until = NULL, next_attempt_at = ${input.at}::timestamptz,
           updated_by = ${input.actorId}
       WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.id = ${id}::uuid AND n.recheck_until IS NOT NULL`);
  }

  async insertPixHook(tx: DatabaseTransaction, scope: FinanceScope, row: { id: string; tokenSha256: string; createdBy: string }): Promise<void> {
    await tx.execute(sql`INSERT INTO public.fin_pix_webhook_hooks (id, tenant_id, company_id, token_sha256, created_by)
      VALUES (${row.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.tokenSha256}, ${row.createdBy})`);
  }

  async activatePixHook(tx: DatabaseTransaction, scope: FinanceScope, id: string, actorId: string, at: string): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_pix_webhook_hooks AS h SET revoked_at = ${at}::timestamptz, revoked_by = ${actorId}, updated_by = ${actorId}
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.id <> ${id}::uuid AND h.revoked_at IS NULL`);
    await tx.execute(sql`UPDATE public.fin_pix_webhook_hooks AS h SET activated_at = ${at}::timestamptz, updated_by = ${actorId}
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.id = ${id}::uuid AND h.revoked_at IS NULL AND h.activated_at IS NULL`);
  }

  async revokePixHook(tx: DatabaseTransaction, scope: FinanceScope, id: string, actorId: string, at: string): Promise<void> {
    await tx.execute(sql`UPDATE public.fin_pix_webhook_hooks AS h SET revoked_at = ${at}::timestamptz, revoked_by = ${actorId}, updated_by = ${actorId}
       WHERE h.tenant_id = ${scope.tenantId} AND h.company_id = ${scope.companyId} AND h.id = ${id}::uuid AND h.revoked_at IS NULL`);
  }
}

/** Funções SECURITY DEFINER da 001200 (fora de transação de empresa: o webhook ainda não sabe a empresa). */
export class DrizzlePaymentWebhookOwners implements PaymentWebhookOwners {
  constructor(private readonly database: DatabaseService) {}

  private async first(query: ReturnType<typeof sql>): Promise<FinanceScope | null> {
    const result = await this.database.getClient().execute(query);
    const row = result.rows[0] as { tenant_id?: unknown; company_id?: unknown } | undefined;
    return row && typeof row.tenant_id === 'string' && typeof row.company_id === 'string' ? { tenantId: row.tenant_id, companyId: row.company_id } : null;
  }

  async chargeOwner(provider: string, providerRef: string): Promise<FinanceScope | null> {
    if (!PROVIDER.test(provider) || typeof providerRef !== 'string' || providerRef.length === 0 || providerRef.length > 255) return null;
    return this.first(sql`SELECT tenant_id, company_id FROM dz23_private.find_charge_owner(${provider}, ${providerRef})`);
  }

  async chargeOwnerById(provider: string, chargeId: string): Promise<FinanceScope | null> {
    if (!PROVIDER.test(provider) || !isWebhookUuid(chargeId)) return null;
    return this.first(sql`SELECT tenant_id, company_id FROM dz23_private.find_charge_owner_by_id(${provider}, ${chargeId}::uuid)`);
  }

  async pixHookOwner(tokenSha256: string): Promise<FinanceScope | null> {
    if (!HASH.test(tokenSha256)) return null;
    return this.first(sql`SELECT tenant_id, company_id FROM dz23_private.find_pix_webhook_owner(${tokenSha256})`);
  }

  async keepUnknownRefund({ provider, providerChargeId, eventId, refundTotalCents }: UnknownRefund): Promise<void> {
    await this.database.getClient().execute(sql`SELECT dz23_private.keep_unknown_refund(${provider}, ${providerChargeId.slice(0, 255)}, ${eventId}, ${refundTotalCents}::bigint)`);
  }
}

/* ------------------------------------------------------------------------------------------------
 * Em memória (app de teste e testes de serviço): mesmo contrato, com as transições do gatilho.
 * ---------------------------------------------------------------------------------------------- */

type Scoped<T> = T & { scope: FinanceScope };
type MemoryCharge = WebhookCharge & { dueDate: string | null; cancelReason: string | null; updatedBy: string | null; outcomeUncertain: boolean; createdAt: string };
type MemoryHook = { id: string; tokenSha256: string; activatedAt: string | null; revokedAt: string | null; createdBy: string };

const CHARGE_TRANSITIONS: Record<WebhookChargeStatus, readonly WebhookChargeStatus[]> = {
  criando: ['ativa', 'falhou', 'paga', 'cancelada', 'expirada'], ativa: ['paga', 'cancelada', 'expirada'], paga: [], cancelada: [], expirada: [], falhou: [],
};

/**
 * Estado da parcela para a rotina de cancelamento pendente (em memória, quem semeia informa). `rescheduledAt`:
 * última reprogramação (no banco, a trilha `finance.installment.reschedule`).
 */
export type MemoryInstallmentState = { status: 'aberta' | 'parcial' | 'paga' | 'cancelada' | 'renegociada'; dueDate: string; documentStatus: 'ativo' | 'cancelado' | 'renegociado';
  rescheduledAt?: string };

export class InMemoryPaymentWebhookRepository implements PaymentWebhookRepository<unknown>, PaymentWebhookOwners {
  private readonly unapplied = new Map<string, Scoped<UnappliedPayment & { refundTotalCents?: number }>>();
  private readonly charges = new Map<string, Scoped<MemoryCharge>>();
  private readonly hooks = new Map<string, Scoped<MemoryHook>>();
  private readonly installments = new Map<string, MemoryInstallmentState>();
  private readonly rechecks = new Map<string, Scoped<PaymentRecheck & { resolvedAt: string | null; resolution: PaymentRecheckResolution | null; lastProviderStatus: string | null }>>();
  private readonly refundNotices = new Map<string, Scoped<RefundNotice>>();
  readonly unknownRefunds: UnknownRefund[] = [];
  private readonly clock: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.clock = options.now ?? (() => new Date());
  }

  private same(a: FinanceScope, b: FinanceScope): boolean {
    return a.tenantId === b.tenantId && a.companyId === b.companyId;
  }

  /** Semeia uma cobrança (como a E1 a teria gravado). */
  seedCharge(scope: FinanceScope, charge: Partial<WebhookCharge> & Pick<WebhookCharge, 'id' | 'installmentId' | 'provider' | 'amountCents'>
    & { dueDate?: string | null; outcomeUncertain?: boolean; createdAt?: string }): void {
    this.charges.set(charge.id.toLowerCase(), {
      kind: 'boleto_pix', status: 'ativa', providerChargeId: null, providerPaymentRef: null, paidAt: null, paidCents: null, dueDate: null, cancelReason: null,
      updatedBy: null, outcomeUncertain: false, createdAt: this.clock().toISOString(), ...structuredClone(charge), scope: { ...scope },
    } as Scoped<MemoryCharge>);
  }

  /** Estado da parcela para `listCancelPending` (o razão em memória é outro objeto). */
  seedInstallmentState(scope: FinanceScope, installmentId: string, state: MemoryInstallmentState): void {
    this.installments.set(`${scope.tenantId}|${scope.companyId}|${installmentId.toLowerCase()}`, { ...state });
  }

  /** Transação em memória: volta atrás o que a obra gravou se ela lançar (como o ROLLBACK). */
  async atomically<T>(work: () => Promise<T>): Promise<T> {
    const snapshot = {
      unapplied: new Map([...this.unapplied].map(([key, value]) => [key, structuredClone(value)])),
      charges: new Map([...this.charges].map(([key, value]) => [key, structuredClone(value)])),
      hooks: new Map([...this.hooks].map(([key, value]) => [key, structuredClone(value)])),
      rechecks: new Map([...this.rechecks].map(([key, value]) => [key, structuredClone(value)])),
      refundNotices: new Map([...this.refundNotices].map(([key, value]) => [key, structuredClone(value)])),
    };
    try {
      return await work();
    } catch (error) {
      for (const [target, source] of [[this.unapplied, snapshot.unapplied], [this.charges, snapshot.charges], [this.hooks, snapshot.hooks], [this.rechecks, snapshot.rechecks],
        [this.refundNotices, snapshot.refundNotices]] as const) {
        (target as Map<string, unknown>).clear();
        for (const [key, value] of source as Map<string, unknown>) (target as Map<string, unknown>).set(key, value);
      }
      throw error;
    }
  }

  chargeById(id: string): WebhookCharge | null {
    const found = this.charges.get(id.toLowerCase());
    if (!found) return null;
    const { scope: _scope, dueDate: _due, cancelReason: _reason, updatedBy: _by, ...rest } = structuredClone(found);
    return rest;
  }

  allUnapplied(): UnappliedPayment[] {
    return [...this.unapplied.values()].map(({ scope: _scope, refundTotalCents: _total, ...rest }) => structuredClone(rest));
  }

  async insertUnapplied(_tx: unknown, scope: FinanceScope, row: NewUnappliedPayment): Promise<boolean> {
    const duplicate = [...this.unapplied.values()].some((item) => item.id === row.id
      || (this.same(item.scope, scope) && item.provider === row.provider && item.providerChargeId === row.providerChargeId && item.reason === row.reason
        && (item.refundTotalCents ?? 0) === (row.refundTotalCents ?? 0)));
    if (duplicate) return false;
    if (!(UNAPPLIED_REASONS as readonly string[]).includes(row.reason) || !Number.isSafeInteger(row.amountCents) || row.amountCents < 1) {
      throw Object.assign(new Error('fin_unapplied_payments CHECK'), { code: '23514' });
    }
    this.unapplied.set(row.id, { ...structuredClone(row), status: 'pendente', resolution: null, resolutionInstallmentId: null, resolutionSettlementId: null,
      resolutionNote: null, resolvedBy: null, resolvedAt: null, createdAt: this.clock().toISOString(), scope: { ...scope } });
    return true;
  }

  async listUnapplied(_tx: unknown, scope: FinanceScope, filter: UnappliedListFilter): Promise<{ items: UnappliedPayment[]; total: number }> {
    const rows = [...this.unapplied.values()].filter((item) => this.same(item.scope, scope) && (!filter.status || item.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .map(({ scope: _scope, refundTotalCents: _total, ...rest }) => structuredClone(rest));
    return { total: rows.length, items: rows.slice((filter.page - 1) * filter.pageSize, filter.page * filter.pageSize) };
  }

  async findUnapplied(_tx: unknown, scope: FinanceScope, id: string): Promise<UnappliedPayment | null> {
    const found = isWebhookUuid(id) ? this.unapplied.get(id.toLowerCase()) : undefined;
    if (!found || !this.same(found.scope, scope)) return null;
    const { scope: _scope, refundTotalCents: _total, ...rest } = structuredClone(found);
    return rest;
  }

  async resolveUnapplied(_tx: unknown, scope: FinanceScope, id: string, patch: UnappliedResolutionPatch): Promise<UnappliedPayment | null> {
    const found = this.unapplied.get(id.toLowerCase());
    if (!found || !this.same(found.scope, scope) || found.status !== 'pendente') return null;
    Object.assign(found, { status: 'resolvido', ...patch });
    return this.findUnapplied(undefined, scope, id);
  }

  async findCharge(_tx: unknown, scope: FinanceScope, lookup: ChargeLookup): Promise<WebhookCharge | null> {
    const found = [...this.charges.values()].find((item) => this.same(item.scope, scope) && ('chargeId' in lookup
      ? item.id === lookup.chargeId.toLowerCase()
      : item.provider === lookup.provider && (item.providerChargeId === lookup.providerRef || item.providerPaymentRef === lookup.providerRef)));
    return found ? this.chargeById(found.id) : null;
  }

  async markChargePaid(_tx: unknown, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa',
    input: { paidAt: string; paidCents: number; paymentRef: string | null; actorId: string }): Promise<boolean> {
    const found = this.charges.get(chargeId.toLowerCase());
    if (!found || !this.same(found.scope, scope) || found.status !== expected) return false;
    if (!CHARGE_TRANSITIONS[found.status].includes('paga')) throw Object.assign(new Error('CHARGE_STATUS_TRANSITION'), { code: '23514' });
    Object.assign(found, { status: 'paga', paidAt: input.paidAt, paidCents: input.paidCents, providerPaymentRef: found.providerPaymentRef ?? input.paymentRef, updatedBy: input.actorId });
    return true;
  }

  async markChargeEnded(_tx: unknown, scope: FinanceScope, chargeId: string, expected: 'criando' | 'ativa', status: 'cancelada' | 'expirada', actorId: string): Promise<boolean> {
    const found = this.charges.get(chargeId.toLowerCase());
    if (!found || !this.same(found.scope, scope) || found.status !== expected) return false;
    Object.assign(found, { status, updatedBy: actorId, ...(status === 'cancelada' ? { cancelReason: 'Cancelada no provedor.' } : {}) });
    return true;
  }

  async listCancelPending(_tx: unknown, scope: FinanceScope, limit: number): Promise<CancelPendingCharge[]> {
    const result: CancelPendingCharge[] = [];
    for (const charge of this.charges.values()) {
      if (!this.same(charge.scope, scope)) continue;
      const live = charge.status === 'ativa' && charge.providerChargeId !== null;
      const uncertain = charge.status === 'falhou' && charge.outcomeUncertain;
      if (!live && !uncertain) continue;
      const state = this.installments.get(`${scope.tenantId}|${scope.companyId}|${charge.installmentId.toLowerCase()}`);
      if (!state) continue;
      const dated = charge.dueDate !== null && (charge.kind === 'boleto_pix' || charge.kind === 'pix');
      const rescheduled = dated && ((state.dueDate > charge.dueDate!) || (state.rescheduledAt !== undefined && state.rescheduledAt >= charge.createdAt));
      const reason: CancelPendingCharge['reason'] | null = state.status === 'cancelada' || state.documentStatus === 'cancelado' ? 'parcela_cancelada'
        : state.status === 'renegociada' || state.documentStatus === 'renegociado' ? 'parcela_renegociada'
          : state.status === 'paga' ? 'parcela_paga'
            : rescheduled ? 'parcela_reprogramada' : null;
      if (reason) result.push({ chargeId: charge.id, installmentId: charge.installmentId, reason });
    }
    return result.slice(0, limit);
  }

  async scheduleRecheck(_tx: unknown, scope: FinanceScope, input: { chargeId: string; provider: string; providerChargeId: string; at: string; nextCheckAt: string; actorId: string }): Promise<void> {
    const key = `${scope.tenantId}|${scope.companyId}|${input.chargeId.toLowerCase()}`;
    const current = this.rechecks.get(key);
    if (current && current.resolvedAt === null) {
      if (input.nextCheckAt < current.nextCheckAt) current.nextCheckAt = input.nextCheckAt;
      return;
    }
    this.rechecks.set(key, { chargeId: input.chargeId.toLowerCase(), provider: input.provider, providerChargeId: input.providerChargeId, firstNoticeAt: input.at,
      nextCheckAt: input.nextCheckAt, attempts: 0, resolvedAt: null, resolution: null, lastProviderStatus: null, scope: { ...scope } });
  }

  async listDueRechecks(_tx: unknown, scope: FinanceScope, now: string, limit: number): Promise<PaymentRecheck[]> {
    return [...this.rechecks.values()]
      .filter((item) => this.same(item.scope, scope) && item.resolvedAt === null && Date.parse(item.nextCheckAt) <= Date.parse(now))
      .sort((left, right) => Date.parse(left.nextCheckAt) - Date.parse(right.nextCheckAt))
      .slice(0, limit)
      .map(({ chargeId, provider, providerChargeId, firstNoticeAt, nextCheckAt, attempts }) => ({ chargeId, provider, providerChargeId, firstNoticeAt, nextCheckAt, attempts }));
  }

  /** Testes: o estado da reconsulta de uma cobrança (tentativas, resolução, último status), sem o escopo. */
  recheckState(scope: FinanceScope, chargeId: string): { attempts: number; resolution: PaymentRecheckResolution | null; lastProviderStatus: string | null;
    resolvedAt: string | null } | null {
    const found = this.rechecks.get(`${scope.tenantId}|${scope.companyId}|${chargeId.toLowerCase()}`);
    return found ? { attempts: found.attempts, resolution: found.resolution, lastProviderStatus: found.lastProviderStatus, resolvedAt: found.resolvedAt } : null;
  }

  async updateRecheck(_tx: unknown, scope: FinanceScope, chargeId: string, patch: PaymentRecheckPatch): Promise<void> {
    const found = this.rechecks.get(`${scope.tenantId}|${scope.companyId}|${chargeId.toLowerCase()}`);
    if (!found || found.resolvedAt !== null) return;
    if (patch.nextCheckAt !== undefined) found.nextCheckAt = patch.nextCheckAt;
    if (patch.attempts !== undefined) found.attempts = patch.attempts;
    if (patch.lastProviderStatus !== undefined) found.lastProviderStatus = patch.lastProviderStatus;
    if (patch.resolvedAt !== undefined) found.resolvedAt = patch.resolvedAt;
    if (patch.resolution !== undefined) found.resolution = patch.resolution;
  }

  async listStoppedNotices(_tx: unknown, scope: FinanceScope): Promise<StoppedPaymentNotice[]> {
    return [...this.rechecks.values()].flatMap((item): StoppedPaymentNotice[] => {
      const charge = this.charges.get(item.chargeId);
      if (!this.same(item.scope, scope) || !charge || (charge.status !== 'criando' && charge.status !== 'ativa')) return [];
      const reason = stoppedNoticeReason(item.lastProviderStatus);
      const open = item.resolvedAt === null;
      if (open ? item.attempts === 0 || reason === 'nao_confirmado' : item.resolution !== 'prazo_esgotado') return [];
      return [{ chargeId: item.chargeId, state: open ? 'tentando' : 'parado', reason, amountCents: charge.amountCents, payerName: null, description: '',
        firstNoticeAt: item.firstNoticeAt, attempts: item.attempts, nextCheckAt: open ? item.nextCheckAt : null }];
    }).sort((left, right) => Date.parse(left.firstNoticeAt) - Date.parse(right.firstNoticeAt)).slice(0, STOPPED_NOTICES_LIMIT);
  }

  async findRecheck(_tx: unknown, scope: FinanceScope, chargeId: string): Promise<PaymentRecheckRow | null> {
    const found = this.rechecks.get(`${scope.tenantId}|${scope.companyId}|${chargeId.toLowerCase()}`);
    if (!found) return null;
    const { scope: _scope, resolvedAt: _resolvedAt, ...row } = structuredClone(found);
    return row;
  }

  async reopenRecheck(_tx: unknown, scope: FinanceScope, chargeId: string, input: { nextCheckAt: string; actorId: string }): Promise<void> {
    const found = this.rechecks.get(`${scope.tenantId}|${scope.companyId}|${chargeId.toLowerCase()}`);
    if (!found || (found.resolvedAt !== null && found.resolution !== 'prazo_esgotado')) return;
    Object.assign(found, { nextCheckAt: input.nextCheckAt, resolvedAt: null, resolution: null });
  }

  async refundedSoFar(_tx: unknown, scope: FinanceScope, chargeId: string): Promise<{ count: number; cents: number; open: boolean }> {
    const rows = [...this.unapplied.values()].filter((item) => this.same(item.scope, scope) && item.chargeId === chargeId.toLowerCase() && item.reason === 'estorno_no_provedor');
    return { count: rows.length, cents: rows.reduce((sum, item) => sum + item.amountCents, 0), open: rows.some((item) => item.refundTotalCents === undefined) };
  }

  async keepUnknownRefund(refund: UnknownRefund): Promise<void> {
    if (!this.unknownRefunds.some((item) => item.provider === refund.provider && item.eventId === refund.eventId)) this.unknownRefunds.push({ ...refund });
  }

  async keepRefundNotice(_tx: unknown, scope: FinanceScope, notice: NewRefundNotice): Promise<void> {
    if (this.refundNotices.has(notice.id)) return;
    const { createdBy: _by, ...rest } = structuredClone(notice);
    this.refundNotices.set(notice.id, { ...rest, attempts: 0, lastReason: null, status: 'pendente', recheckUntil: null, scope: { ...scope } });
  }

  private watchedRefund(scope: FinanceScope, id: string) {
    const found = this.refundNotices.get(id.toLowerCase());
    return found && this.same(found.scope, scope) && found.recheckUntil !== null ? found : null;
  }

  private openRefund(scope: FinanceScope, id: string) {
    const found = this.refundNotices.get(id.toLowerCase());
    return found && this.same(found.scope, scope) && found.status === 'pendente' ? found : null;
  }

  async findRefundNotice(_tx: unknown, scope: FinanceScope, id: string): Promise<RefundNotice | null> {
    const found = this.refundNotices.get(id.toLowerCase());
    if (!found || !this.same(found.scope, scope)) return null;
    const { scope: _scope, ...rest } = structuredClone(found);
    return rest;
  }

  async listDueRefundNotices(_tx: unknown, scope: FinanceScope, now: string, limit: number): Promise<string[]> {
    return [...this.refundNotices.values()].filter((item) => (this.openRefund(scope, item.id) ?? this.watchedRefund(scope, item.id)) && Date.parse(item.nextAttemptAt) <= Date.parse(now))
      .sort((left, right) => left.status.localeCompare(right.status) || Date.parse(left.nextAttemptAt) - Date.parse(right.nextAttemptAt)).slice(0, limit).map((item) => item.id);
  }

  async listStoppedRefunds(_tx: unknown, scope: FinanceScope, now: string): Promise<StoppedRefundNotice[]> {
    return [...this.refundNotices.values()].filter((item) => this.openRefund(scope, item.id) && (item.attempts > 0 || Date.parse(item.nextAttemptAt) <= Date.parse(now)))
      .sort((left, right) => Date.parse(left.receivedAt) - Date.parse(right.receivedAt)).slice(0, STOPPED_NOTICES_LIMIT).map((item) => {
        const charge = this.charges.get(item.chargeId)!;
        return { id: item.id, chargeId: item.chargeId, reason: item.lastReason ?? 'falha', amountCents: item.totalUnknown ? null : item.refundTotalCents ?? charge.paidCents ?? charge.amountCents,
          chargeAmountCents: charge.amountCents, payerName: null, description: '', receivedAt: item.receivedAt, attempts: item.attempts };
      });
  }

  async postponeRefundNotice(_tx: unknown, scope: FinanceScope, id: string, input: { reason: RefundNoticeReason; nextAttemptAt: string; actorId: string }): Promise<void> {
    const found = this.openRefund(scope, id);
    if (found) Object.assign(found, { attempts: found.attempts + 1, lastReason: input.reason, nextAttemptAt: input.nextAttemptAt });
  }

  async closeRefundNotice(_tx: unknown, scope: FinanceScope, id: string, { recheck }: { at: string; actorId: string; recheck?: { until: string; nextAt: string } }): Promise<void> {
    const found = this.openRefund(scope, id);
    if (found) Object.assign(found, { status: 'registrado', ...(recheck ? { recheckUntil: recheck.until, nextAttemptAt: recheck.nextAt } : {}) });
  }

  async scheduleRefundRecheck(_tx: unknown, scope: FinanceScope, id: string, { nextAt }: { nextAt: string | null; actorId: string }): Promise<void> {
    const found = this.watchedRefund(scope, id);
    if (found) Object.assign(found, nextAt === null ? { recheckUntil: null } : { nextAttemptAt: nextAt });
  }

  async reopenRefundNotice(_tx: unknown, scope: FinanceScope, id: string, { at }: { at: string; actorId: string }): Promise<void> {
    const found = this.watchedRefund(scope, id);
    if (found) Object.assign(found, { status: 'pendente', recheckUntil: null, nextAttemptAt: at });
  }

  async insertPixHook(_tx: unknown, scope: FinanceScope, row: { id: string; tokenSha256: string; createdBy: string }): Promise<void> {
    if ([...this.hooks.values()].some((hook) => hook.tokenSha256 === row.tokenSha256)) throw Object.assign(new Error('fin_pix_webhook_hooks_token_key'), { code: '23505' });
    this.hooks.set(row.id, { ...row, activatedAt: null, revokedAt: null, scope: { ...scope } });
  }

  async activatePixHook(_tx: unknown, scope: FinanceScope, id: string, _actorId: string, at: string): Promise<void> {
    for (const hook of this.hooks.values()) {
      if (this.same(hook.scope, scope) && hook.id !== id && hook.revokedAt === null) hook.revokedAt = at;
    }
    const target = this.hooks.get(id);
    if (target && this.same(target.scope, scope) && target.revokedAt === null && target.activatedAt === null) target.activatedAt = at;
  }

  async revokePixHook(_tx: unknown, scope: FinanceScope, id: string, _actorId: string, at: string): Promise<void> {
    const target = this.hooks.get(id);
    if (target && this.same(target.scope, scope) && target.revokedAt === null) target.revokedAt = at;
  }

  activePixHooks(scope: FinanceScope): Array<{ id: string; activatedAt: string | null }> {
    return [...this.hooks.values()].filter((hook) => this.same(hook.scope, scope) && hook.revokedAt === null).map((hook) => ({ id: hook.id, activatedAt: hook.activatedAt }));
  }

  async chargeOwner(provider: string, providerRef: string): Promise<FinanceScope | null> {
    const all = [...this.charges.values()].filter((item) => item.provider === provider);
    const found = all.find((item) => item.providerChargeId === providerRef) ?? all.find((item) => item.providerPaymentRef === providerRef);
    return found ? { ...found.scope } : null;
  }

  async chargeOwnerById(provider: string, chargeId: string): Promise<FinanceScope | null> {
    const found = isWebhookUuid(chargeId) ? this.charges.get(chargeId.toLowerCase()) : undefined;
    return found && found.provider === provider ? { ...found.scope } : null;
  }

  async pixHookOwner(tokenSha256: string): Promise<FinanceScope | null> {
    const found = [...this.hooks.values()].find((hook) => hook.tokenSha256 === tokenSha256 && hook.revokedAt === null);
    return found ? { ...found.scope } : null;
  }
}
