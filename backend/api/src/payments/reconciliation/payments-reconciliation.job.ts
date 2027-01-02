/**
 * PEND-83: rotina `conferencia-pagamentos` do worker do financeiro. Uma vez por dia de negócio da empresa, a partir das 06:00 locais,
 * confere as três pontas de um recebimento e SÓ LISTA a diferença; não dá baixa, não cancela e não corrige nada.
 *
 *   provedor × banco de dados
 *     provedor_pago_aqui_aberta     o provedor diz paga e a cobrança continua aberta aqui (aviso que nunca chegou)
 *     aqui_paga_provedor_nao        a cobrança está paga aqui e o provedor diz outra coisa
 *     valor_pago_diferente          os dois dizem paga, com valor BRUTO diferente (a tarifa do provedor não entra na conta)
 *     provedor_pago_aqui_encerrada  cancelada, vencida ou com falha aqui, paga no provedor, e o dinheiro não está nos pagamentos sem título
 *     estorno_sem_desfazer_baixa    o provedor devolveu, a pendência do estorno foi encerrada e a baixa continua valendo
 *   banco de dados × razão
 *     paga_sem_razao                cobrança paga cujo valor não virou baixa nem pagamento sem título
 *     razao_valor_diferente         o que virou baixa e pagamento sem título não soma o que foi pago
 *     baixa_desfeita_sem_estorno    a baixa foi desfeita, ninguém a refez na parcela e não há estorno do provedor
 *     razao_sem_pagamento           baixa de cobrança (não estornada) cuja cobrança não está paga
 *   razão × banco (extrato)
 *     razao_sem_extrato             baixa de cobrança ou de lote que o extrato já cobre há dias e ninguém conciliou
 *     saldo_diferente               conta com tudo conciliado cujo saldo do extrato não é o do razão
 *
 * Estorno do provedor (`estorno_no_provedor`) é devolução, nunca recebimento: não entra na soma do razão, para não alarmar todo estorno nem
 * esconder uma cobrança paga sem baixa. Enquanto a pendência dele está aberta, a tela de pagamentos sem título já cobra a pessoa. Limite: a
 * Stripe mantém a sessão "paga" depois do estorno, total ou parcial; ali um estorno cujo aviso se perdeu só aparece pelo extrato.
 *
 * O que já tem rotina própria fica fora: aviso à espera de confirmação ou parado (`cobranca-reconsulta-pagamento` e a lista de avisos parados
 * de Cobranças), cartão (conciliação de cartão) e
 * lote (`batch-recheck`). A leitura do banco é um retrato só (REPEATABLE READ READ ONLY); as perguntas ao provedor vêm depois, sem transação
 * aberta. Diferença → trilha `payments.reconciliation.divergent` (ids e contagens) e falha `PAYMENTS_RECONCILIATION_DIVERGENT`, que acende a
 * saúde das rotinas no mesmo dia. Provedor desligado, sem credencial ou fora do ar → `PAYMENTS_RECONCILIATION_INCOMPLETE`: não conferiu, e diz isso.
 */
import { sql } from 'drizzle-orm';

import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditInForeignTransaction } from '../../audit-trail/index.js';
import { ConfigService } from '../../config/config.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { workerAuditRequest } from '../../scheduler/operations-worker.runtime.js';
import { workerPaymentProviders } from '../webhooks/payment-recheck.job.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/setup/setup.repository.js';
import type { FinanceJob, FinanceJobContext } from '../../scheduler/finance-worker.runtime.js';
import type { ProviderCharge } from '../payment-provider.port.js';
import type { PaymentWebhookProviders } from '../webhooks/payment-webhook.service.js';

export const PAYMENTS_RECONCILIATION_JOB = 'conferencia-pagamentos';
export const PAYMENTS_RECONCILIATION_ACTOR = 'sistema:conferencia-pagamentos';
export const PAYMENTS_RECONCILIATION_DIVERGENT = 'payments.reconciliation.divergent';
/** Quantas cobranças perguntar ao provedor por dia e empresa. Mais que isso: sorteio que muda a cada dia, e todas entram com o tempo. */
export const PAYMENTS_RECONCILIATION_ASK_LIMIT = 200;
const WINDOW_DAYS = 60;
/** Dias de extrato depois da baixa para dizer que ela deveria estar conciliada (compensação e fim de semana). */
const STATEMENT_GRACE_DAYS = 5;
const SAMPLE = 50;

export type PaymentsDivergenceKind =
  | 'provedor_pago_aqui_aberta' | 'aqui_paga_provedor_nao' | 'valor_pago_diferente' | 'provedor_pago_aqui_encerrada' | 'estorno_sem_desfazer_baixa'
  | 'paga_sem_razao' | 'razao_valor_diferente' | 'baixa_desfeita_sem_estorno' | 'razao_sem_pagamento'
  | 'razao_sem_extrato' | 'saldo_diferente';
export type PaymentsDivergence = { kind: PaymentsDivergenceKind; recordId: string; expectedCents: number | null; foundCents: number | null };
export type ChargeToAsk = {
  id: string; provider: string; providerChargeId: string; status: 'ativa' | 'paga' | 'cancelada' | 'expirada' | 'falhou'; amountCents: number; paidCents: number | null;
  /** O estorno do provedor registrado aqui; `null` = nenhum. */
  refund: 'pendente' | 'resolvido' | null;
  /** A baixa da cobrança existe e não foi desfeita. */
  settled: boolean;
  /** O dinheiro está nos pagamentos sem título. */
  unapplied: boolean;
};
export type PaymentsSnapshot = { divergences: PaymentsDivergence[]; counts: Partial<Record<PaymentsDivergenceKind, number>>; charges: ChargeToAsk[] };

export interface PaymentsReconciliationRuntime {
  snapshot(scope: FinanceScope, now: Date, today: string): Promise<PaymentsSnapshot>;
  providers: Pick<PaymentWebhookProviders, 'forCompany'> | null;
  record(scope: FinanceScope, event: AuditEvent): Promise<void>;
}
export type PaymentsReconciliationReport = { asked: number; unanswered: string[]; counts: Partial<Record<PaymentsDivergenceKind, number>>; divergences: PaymentsDivergence[] };

/** A resposta do provedor contra a cobrança gravada. */
export function compareWithProvider(charge: ChargeToAsk, found: Pick<ProviderCharge, 'status' | 'paidCents'>): PaymentsDivergence | null {
  const paidHere = charge.status === 'paga';
  const paidThere = found.status === 'paga';
  if (paidThere && !paidHere) {
    if (charge.status !== 'ativa' && charge.unapplied) return null;
    return { kind: charge.status === 'ativa' ? 'provedor_pago_aqui_aberta' : 'provedor_pago_aqui_encerrada', recordId: charge.id, expectedCents: found.paidCents ?? charge.amountCents, foundCents: null };
  }
  if (paidHere && charge.refund && (paidThere || found.status === 'cancelada')) {
    // "Paga" com estorno: parcial, ou provedor que não muda a situação. O valor que sobrou é com a pessoa, na pendência.
    return !paidThere && charge.refund === 'resolvido' && charge.settled ? { kind: 'estorno_sem_desfazer_baixa', recordId: charge.id, expectedCents: 0, foundCents: charge.paidCents } : null;
  }
  if (paidHere && !paidThere) return { kind: 'aqui_paga_provedor_nao', recordId: charge.id, expectedCents: null, foundCents: charge.paidCents };
  if (paidHere && found.paidCents !== undefined && found.paidCents !== charge.paidCents) {
    return { kind: 'valor_pago_diferente', recordId: charge.id, expectedCents: found.paidCents, foundCents: charge.paidCents };
  }
  return null;
}

export async function reconcilePayments(runtime: PaymentsReconciliationRuntime, ctx: Pick<FinanceJobContext, 'scope' | 'now' | 'today' | 'checkpoint'>): Promise<PaymentsReconciliationReport> {
  const { divergences, counts, charges } = await runtime.snapshot(ctx.scope, ctx.now, ctx.today);
  const report: PaymentsReconciliationReport = { asked: 0, unanswered: [], counts: { ...counts }, divergences: [...divergences] };
  const byProvider = new Map<string, ChargeToAsk[]>();
  for (const charge of charges) byProvider.set(charge.provider, [...byProvider.get(charge.provider) ?? [], charge]);
  for (const [provider, own] of byProvider) {
    // Sem provedor ligado, sem credencial ou sem resposta: não conferida. Nunca "tudo certo".
    const handle = await runtime.providers?.forCompany(ctx.scope, provider).catch(() => null);
    if (!handle) { report.unanswered.push(...own.map(({ id }) => id)); continue; }
    try {
      for (const charge of own) {
        await ctx.checkpoint();
        try {
          const divergence = compareWithProvider(charge, await handle.provider.getCharge(charge.providerChargeId));
          report.asked += 1;
          if (!divergence) continue;
          report.divergences.push(divergence);
          report.counts[divergence.kind] = (report.counts[divergence.kind] ?? 0) + 1;
        } catch {
          report.unanswered.push(charge.id);
        }
      }
    } finally {
      await handle.release().catch(() => undefined);
    }
  }
  if (report.divergences.length > 0) {
    await ctx.checkpoint();
    const total = Object.values(report.counts).reduce((sum, count) => sum + count, 0);
    await runtime.record(ctx.scope, {
      action: PAYMENTS_RECONCILIATION_DIVERGENT, resource: 'charges', recordId: ctx.today, actorKind: 'system', actorId: PAYMENTS_RECONCILIATION_ACTOR, scope: ctx.scope,
      summary: `Conferência dos pagamentos: ${total} diferença(s) entre o provedor, o razão e o extrato. Nada foi corrigido.${unansweredText(report)}`,
      after: { counts: report.counts, unanswered: report.unanswered.length, items: report.divergences },
    } as AuditEvent);
  }
  return report;
}

const unansweredText = (report: PaymentsReconciliationReport) => (report.unanswered.length === 0 ? ''
  : ` ${report.unanswered.length} cobrança(s) não foram conferidas hoje: o provedor está desligado, sem credencial ou não respondeu.`);

export function createPaymentsReconciliationJob(build: (ctx: FinanceJobContext) => PaymentsReconciliationRuntime): FinanceJob {
  return {
    name: PAYMENTS_RECONCILIATION_JOB,
    everyMs: 24 * 60 * 60_000,
    notBeforeHour: 6,
    oncePerBusinessDay: true,
    async run(ctx) {
      const report = await reconcilePayments(build(ctx), ctx);
      // O log leva só códigos e contagens.
      ctx.logger.info({ job: PAYMENTS_RECONCILIATION_JOB, companyId: ctx.scope.companyId, asked: report.asked, unanswered: report.unanswered.length, counts: report.counts }, 'conferência dos pagamentos');
      if (report.divergences.length > 0) {
        throw new FinanceJobDegradedError('PAYMENTS_RECONCILIATION_DIVERGENT',
          `A conferência dos pagamentos achou diferença (${Object.keys(report.counts).join(', ')}). Nada foi corrigido; veja a trilha ${PAYMENTS_RECONCILIATION_DIVERGENT}.${unansweredText(report)}`);
      }
      if (report.unanswered.length > 0) {
        throw new FinanceJobDegradedError('PAYMENTS_RECONCILIATION_INCOMPLETE', unansweredText(report).trim());
      }
      return { processed: report.asked, failed: 0 };
    },
  };
}

type Row = { kind: PaymentsDivergenceKind; record_id: string; expected_cents: string | null; found_cents: string | null; total: string };
const cents = (value: string | null): number | null => {
  if (value === null) return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw Object.assign(new Error('PAYMENTS_RECONCILIATION_VALUE_UNSAFE'), { code: 'PAYMENTS_RECONCILIATION_VALUE_UNSAFE' });
  return number;
};

/**
 * Estorno avisado que ainda não virou registro, ou que o provedor ainda processa: a fila de Cobranças já o mostra e tenta de novo. Até lá o
 * provedor e o DZ23 dizem coisas diferentes de propósito, e a conferência não repete o aviso.
 */
const openRefundNotice = (tenantId: string, companyId: string) => sql`EXISTS (SELECT 1 FROM public.fin_refund_notices AS n
  WHERE n.tenant_id = ${tenantId} AND n.company_id = ${companyId} AND n.charge_id = ch.id AND n.status <> 'registrado')`;

/** As comparações que o banco responde sozinho, e as cobranças a perguntar ao provedor. Roda no retrato, só lê. */
export async function readPaymentsSnapshot(tx: DatabaseTransaction, scope: FinanceScope, now: Date, today: string): Promise<PaymentsSnapshot> {
  const { tenantId: t, companyId: c } = scope;
  const at = now.toISOString();
  const found = (await tx.execute(sql`
    WITH paid AS (
      SELECT ch.id, ch.paid_cents,
             (SELECT pg_catalog.sum(s.total_cents) FROM public.fin_settlements AS s
               WHERE s.tenant_id = ch.tenant_id AND s.company_id = ch.company_id AND s.idempotency_key = 'cobranca:' || ch.id::text AND s.kind = 'baixa') AS settled,
             EXISTS (SELECT 1 FROM public.fin_settlements AS s JOIN public.fin_settlements AS r ON r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.reversal_of = s.id
                      WHERE s.tenant_id = ch.tenant_id AND s.company_id = ch.company_id AND s.idempotency_key = 'cobranca:' || ch.id::text AND s.kind = 'baixa'
                        -- Refeita à mão na mesma parcela: o dinheiro continua no razão.
                        AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS n
                                         WHERE n.tenant_id = s.tenant_id AND n.company_id = s.company_id AND n.installment_id = s.installment_id AND n.kind = 'baixa' AND n.created_at >= r.created_at
                                           AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS x WHERE x.tenant_id = n.tenant_id AND x.company_id = n.company_id AND x.reversal_of = n.id))) AS undone,
             EXISTS (SELECT 1 FROM public.fin_unapplied_payments AS u
                      WHERE u.tenant_id = ch.tenant_id AND u.company_id = ch.company_id AND u.charge_id = ch.id AND u.reason = 'estorno_no_provedor') AS refunded,
             ${openRefundNotice(t, c)} AS refunding,
             (SELECT pg_catalog.sum(u.amount_cents) FROM public.fin_unapplied_payments AS u
               WHERE u.tenant_id = ch.tenant_id AND u.company_id = ch.company_id AND u.charge_id = ch.id AND u.reason <> 'estorno_no_provedor') AS unapplied
        FROM public.fin_charges AS ch
       WHERE ch.tenant_id = ${t} AND ch.company_id = ${c} AND ch.status = 'paga'
         AND ch.updated_at < ${at}::timestamptz - interval '1 hour' AND ch.paid_at > ${at}::timestamptz - pg_catalog.make_interval(days => ${WINDOW_DAYS})
    ), settled AS (
      SELECT s.id, s.idempotency_key, s.source, s.bank_account_id, s.paid_on, s.total_cents
        FROM public.fin_settlements AS s
       WHERE s.tenant_id = ${t} AND s.company_id = ${c} AND s.kind = 'baixa' AND s.source IN ('cobranca', 'lote')
         AND s.paid_on > ${today}::date - ${WINDOW_DAYS}::integer AND s.created_at < ${at}::timestamptz - interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.reversal_of = s.id)
    ), covered AS (
      SELECT a.id, a.opening_date, a.opening_balance_cents,
             (SELECT pg_catalog.max(b.posted_on) FROM public.fin_bank_transactions AS b WHERE b.tenant_id = a.tenant_id AND b.company_id = a.company_id AND b.bank_account_id = a.id) AS until,
             (SELECT pg_catalog.min(b.posted_on) FROM public.fin_bank_transactions AS b WHERE b.tenant_id = a.tenant_id AND b.company_id = a.company_id AND b.bank_account_id = a.id) AS since
        FROM public.fin_bank_accounts AS a WHERE a.tenant_id = ${t} AND a.company_id = ${c} AND a.active
    ), statement AS (
      SELECT DISTINCT ON (i.bank_account_id) i.bank_account_id, i.statement_balance_cents AS cents, i.statement_balance_on AS on_date
        FROM public.fin_statement_imports AS i
       WHERE i.tenant_id = ${t} AND i.company_id = ${c} AND i.statement_balance_cents IS NOT NULL AND i.statement_balance_on < ${today}::date
       ORDER BY i.bank_account_id, i.statement_balance_on DESC, i.created_at DESC
    ), balance AS (
      SELECT a.id, st.cents,
             -- Linha que uma pessoa mandou ignorar está no saldo do banco e não no razão.
             COALESCE((SELECT pg_catalog.sum(b.amount_cents) FROM public.fin_bank_transactions AS b
                        WHERE b.tenant_id = ${t} AND b.company_id = ${c} AND b.bank_account_id = a.id AND b.status = 'ignorada' AND b.posted_on BETWEEN a.opening_date AND st.on_date), 0) AS ignored,
             CASE WHEN a.opening_date <= st.on_date THEN a.opening_balance_cents ELSE 0 END
               + COALESCE((SELECT pg_catalog.sum(e.amount_cents) FROM public.fin_ledger_entries AS e
                            WHERE e.tenant_id = ${t} AND e.company_id = ${c} AND e.bank_account_id = a.id AND e.basis = 'caixa' AND e.entry_date <= st.on_date), 0) AS ledger
        FROM covered AS a JOIN statement AS st ON st.bank_account_id = a.id
       -- Com linha do extrato ainda por conciliar, a diferença é só trabalho por fazer: a tela de conciliação já mostra.
       WHERE NOT EXISTS (SELECT 1 FROM public.fin_bank_transactions AS b
                          WHERE b.tenant_id = ${t} AND b.company_id = ${c} AND b.bank_account_id = a.id AND b.status = 'pendente' AND b.posted_on <= st.on_date)
         -- Baixa de um lado e linha do outro da data do saldo (recebido tarde da noite em outro fuso, compensação): o saldo não é comparável.
         AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_items AS ri
                           JOIN public.fin_reconciliations AS rc ON rc.tenant_id = ri.tenant_id AND rc.company_id = ri.company_id AND rc.id = ri.reconciliation_id
                           JOIN public.fin_bank_transactions AS b ON b.tenant_id = rc.tenant_id AND b.company_id = rc.company_id AND b.id = rc.bank_transaction_id
                           JOIN public.fin_settlements AS s ON s.tenant_id = ri.tenant_id AND s.company_id = ri.company_id AND s.id = ri.settlement_id
                          WHERE ri.tenant_id = ${t} AND ri.company_id = ${c} AND b.bank_account_id = a.id AND (b.posted_on <= st.on_date) <> (s.paid_on <= st.on_date)
                            AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u WHERE u.tenant_id = rc.tenant_id AND u.company_id = rc.company_id AND u.reconciliation_id = rc.id))
         -- Baixa dos últimos dias que ainda pode estar compensando.
         AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS s
                          WHERE s.tenant_id = ${t} AND s.company_id = ${c} AND s.bank_account_id = a.id AND s.paid_on BETWEEN st.on_date - ${STATEMENT_GRACE_DAYS}::integer AND st.on_date
                            AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_items AS ri WHERE ri.tenant_id = ${t} AND ri.company_id = ${c} AND ri.settlement_id = s.id))
    ), divergences(kind, record_id, expected_cents, found_cents) AS (
      SELECT CASE WHEN settled IS NULL AND unapplied IS NULL THEN 'paga_sem_razao' ELSE 'razao_valor_diferente' END, id::text, paid_cents::text, (COALESCE(settled, 0) + COALESCE(unapplied, 0))::text
        FROM paid WHERE COALESCE(settled, 0) + COALESCE(unapplied, 0) <> paid_cents
      UNION ALL
      SELECT 'baixa_desfeita_sem_estorno', id::text, paid_cents::text, COALESCE(unapplied, 0)::text
        FROM paid WHERE undone AND NOT refunded AND NOT refunding AND COALESCE(settled, 0) + COALESCE(unapplied, 0) = paid_cents
      UNION ALL
      SELECT 'razao_sem_pagamento', s.id::text, NULL, s.total_cents::text
        FROM settled AS s
       WHERE s.source = 'cobranca' AND s.idempotency_key LIKE 'cobranca:%'
         AND NOT EXISTS (SELECT 1 FROM public.fin_charges AS ch WHERE ch.tenant_id = ${t} AND ch.company_id = ${c} AND 'cobranca:' || ch.id::text = s.idempotency_key AND ch.status = 'paga')
      UNION ALL
      SELECT 'razao_sem_extrato', s.id::text, s.total_cents::text, NULL
        FROM settled AS s JOIN covered AS a ON a.id = s.bank_account_id AND s.paid_on > a.since AND s.paid_on + ${STATEMENT_GRACE_DAYS}::integer <= a.until
       -- A tarifa do provedor também é baixa com origem na cobrança, mas vem descontada na linha do recebimento: não tem linha só dela.
       WHERE (s.source = 'lote' OR s.idempotency_key LIKE 'cobranca:%')
         -- Há linha à espera de conciliação nesses dias: é trabalho por fazer, e a tela de conciliação já mostra.
         AND NOT EXISTS (SELECT 1 FROM public.fin_bank_transactions AS b
                          WHERE b.tenant_id = ${t} AND b.company_id = ${c} AND b.bank_account_id = s.bank_account_id AND b.status = 'pendente'
                            AND b.posted_on BETWEEN s.paid_on - 1 AND s.paid_on + ${STATEMENT_GRACE_DAYS}::integer)
         AND NOT EXISTS (
         SELECT 1 FROM public.fin_reconciliation_items AS ri
          WHERE ri.tenant_id = ${t} AND ri.company_id = ${c} AND ri.settlement_id = s.id
            AND NOT EXISTS (SELECT 1 FROM public.fin_reconciliation_undos AS u WHERE u.tenant_id = ri.tenant_id AND u.company_id = ri.company_id AND u.reconciliation_id = ri.reconciliation_id))
      UNION ALL
      SELECT 'saldo_diferente', id::text, cents::text, ledger::text FROM balance WHERE cents <> ledger AND cents <> ledger + ignored
    ), numbered AS (
      SELECT d.*, pg_catalog.count(*) OVER (PARTITION BY kind) AS total, pg_catalog.row_number() OVER (PARTITION BY kind ORDER BY record_id) AS position FROM divergences AS d
    )
    SELECT kind, record_id, expected_cents, found_cents, total::text FROM numbered WHERE position <= ${SAMPLE} ORDER BY kind, position`)).rows as Row[];
  const charges = (await tx.execute(sql`
    SELECT ch.id::text AS id, ch.provider, ch.provider_charge_id, ch.status, ch.amount_cents::text AS amount_cents, ch.paid_cents::text AS paid_cents,
           -- Uma cobrança pode ter vários estornos parciais: enquanto um estiver aberto, a pessoa ainda está resolvendo.
           (SELECT CASE WHEN pg_catalog.bool_and(u.status = 'resolvido') THEN 'resolvido' ELSE 'pendente' END FROM public.fin_unapplied_payments AS u
             WHERE u.tenant_id = ch.tenant_id AND u.company_id = ch.company_id AND u.charge_id = ch.id AND u.reason = 'estorno_no_provedor' HAVING pg_catalog.count(*) > 0) AS refund,
           EXISTS (SELECT 1 FROM public.fin_unapplied_payments AS u
                    WHERE u.tenant_id = ch.tenant_id AND u.company_id = ch.company_id AND u.charge_id = ch.id AND u.reason <> 'estorno_no_provedor') AS unapplied,
           EXISTS (SELECT 1 FROM public.fin_settlements AS s
                    WHERE s.tenant_id = ch.tenant_id AND s.company_id = ch.company_id AND s.idempotency_key = 'cobranca:' || ch.id::text AND s.kind = 'baixa'
                      AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS r WHERE r.tenant_id = s.tenant_id AND r.company_id = s.company_id AND r.reversal_of = s.id)) AS settled
      FROM public.fin_charges AS ch
     WHERE ch.tenant_id = ${t} AND ch.company_id = ${c} AND ch.provider_charge_id IS NOT NULL AND ch.status IN ('ativa', 'paga', 'cancelada', 'expirada', 'falhou')
       AND ch.updated_at < ${at}::timestamptz - interval '1 hour' AND COALESCE(ch.paid_at, ch.created_at) > ${at}::timestamptz - pg_catalog.make_interval(days => ${WINDOW_DAYS})
       AND NOT EXISTS (SELECT 1 FROM public.fin_charge_payment_rechecks AS r
                        WHERE r.tenant_id = ch.tenant_id AND r.company_id = ch.company_id AND r.charge_id = ch.id
                          AND (r.resolved_at IS NULL OR (r.resolution = 'prazo_esgotado' AND ch.status = 'ativa')))
       AND NOT (ch.status = 'paga' AND ${openRefundNotice(t, c)})
     ORDER BY pg_catalog.md5(ch.id::text || ${today}::text) LIMIT ${PAYMENTS_RECONCILIATION_ASK_LIMIT}`)).rows as Array<{
    id: string; provider: string; provider_charge_id: string; status: ChargeToAsk['status']; amount_cents: string; paid_cents: string | null;
    refund: ChargeToAsk['refund']; settled: boolean; unapplied: boolean }>;
  return {
    divergences: found.map((row) => ({ kind: row.kind, recordId: row.record_id, expectedCents: cents(row.expected_cents), foundCents: cents(row.found_cents) })),
    counts: Object.fromEntries(found.map((row) => [row.kind, Number(row.total)])),
    charges: charges.map((row) => ({ id: row.id, provider: row.provider, providerChargeId: row.provider_charge_id, status: row.status, amountCents: cents(row.amount_cents)!, paidCents: cents(row.paid_cents),
      refund: row.refund, settled: row.settled, unapplied: row.unapplied })),
  };
}

/** Postgres: um retrato só para todas as comparações, no escopo da empresa; a trilha em transação própria. */
export function defaultPaymentsReconciliationRuntime(ctx: FinanceJobContext): PaymentsReconciliationRuntime {
  const config = ConfigService.fromEnv();
  const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(ctx.database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  const request = workerAuditRequest(`worker:${PAYMENTS_RECONCILIATION_JOB}`);
  return {
    snapshot: (scope, now, today) => ctx.database.getClient().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true), set_config('dz23.business_unit_ids', '', true)`);
      return readPaymentsSnapshot(tx, scope, now, today);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
    providers: workerPaymentProviders(ctx, config),
    record: (scope, event) => ctx.database.withTenantScope(scope, (tx) => recordAuditInForeignTransaction(trail, request, event, tx)),
  };
}

export const paymentsReconciliationFinanceJob: FinanceJob = createPaymentsReconciliationJob(defaultPaymentsReconciliationRuntime);
