import { sql } from 'drizzle-orm';

import { INSTALLMENT_STATUSES, businessToday } from '../../../shared/src/finance.js';
import { readPosMirrorMarker } from '../commissions/pos-commission.bridge.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import {
  PostgresLedgerReceivablesStore, installmentStatus as ledgerInstallmentStatus, renegotiationOutcome,
} from '../finance/ledger-receivables.adapter.js';

import type { InstallmentStatus } from '../../../shared/src/finance.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { ReceivableStatus, ReceivablesPort, SaleReceivableStatus, Scope } from '../sales/sales.ports.js';

/**
 * F2-F1: parcelas da venda do PDV para a comissão "por recebimento" (C6).
 *
 * O espelho da venda do PDV (`pos-sales.bridge.ts`) não tem título próprio: os títulos são os que o
 * PDV lançou (`pos_finance_ledger_entries` → `workspace_records.finance`, um por forma de pagamento,
 * na ordem dos pagamentos — a mesma das parcelas do espelho). Sem vínculo da C5 para a venda, esta
 * leitura procura a marca do PDV no documento e devolve a situação daqueles títulos: pago no caixa
 * (dinheiro, Pix, cartão) libera; fiado/crediário só quando o Financeiro der baixa; cancelado não
 * libera. Venda que não veio do PDV: a leitura da C5, sem mudança.
 *
 * Junção (`app.ts`): a C6 (comissões) e a C8 (relatório) leem por este embrulho; as rotas de venda
 * (C4) continuam com o adaptador da C5 sem embrulho.
 *
 * F3-C2: a venda do PDV feita depois da C2 lança no razão (`pos_finance_ledger_entries.fin_installment_id`
 * → `fin_installments`); a situação e o pago vêm da parcela (pago em parte conta o que entrou).
 *
 * F3-C3: as linhas da F2 ganharam a parcela migrada (mesmo id do título antigo); a leitura não junta mais
 * workspace_records. Linha que não migrou (sem parcela) conta como cancelada — não libera comissão; o
 * título antigo está no relatório do que não migrou.
 *
 * F5-D3: lê só as colunas em centavos (`pos_finance_ledger_entries.amount_cents`, `fin_installments.*_cents`), como texto do
 * `bigint` convertido sem `Number` de `numeric` (ADR-0001; a coluna antiga em reais fica só para a L1).
 *
 * FIX-O19B (T-O18-02): "vencida" segue a regra do Financeiro (`installmentStatus` do adaptador do razão): "hoje" no fuso da
 * empresa (`companies.timezone`, lido na mesma transação, com a RLS dela) e vencida só depois do próximo dia útil do vencimento.
 * Fuso ilegível: `BUSINESS_TIME_ZONE_INVALID` sobe (falha fechada, como no adaptador), nunca o dia de Brasília em silêncio.
 * `now` é o relógio injetado (testes); padrão: agora.
 *
 * FIX-O20A (T-O19-01): parcela `renegociada` não vira mais sempre `cancelada`: segue o título novo da renegociação com a regra do
 * Financeiro (`renegotiationOutcome`, a mesma função do adaptador do razão): paga, cancelada, vencida ou aberta. Assim o "Vencido"
 * do resumo do cliente conta o título novo vencido e a comissão por recebimento libera quando ele é quitado. Título novo não achado:
 * continua `cancelada` (não libera).
 */
export function withPosLedgerReceivables(
  real: ReceivablesPort<DatabaseTransaction>,
  database: DatabaseService,
  options: { now?: () => Date } = {},
): ReceivablesPort<DatabaseTransaction> {
  const now = options.now ?? (() => new Date());
  return {
    createForSale: (tx, input) => real.createForSale(tx, input),
    cancelForSale: (tx, input) => real.cancelForSale(tx, input),
    openAmountForParty: (scope, partyId, tx) => real.openAmountForParty(scope, partyId, tx),
    transferOwner: (tx, input) => real.transferOwner(tx, input),
    async statusForSale(scope: Scope, saleId: string, tx?: DatabaseTransaction): Promise<SaleReceivableStatus[]> {
      const linked = await real.statusForSale(scope, saleId, tx);
      if (linked.length > 0) return linked;
      const read = (db: DatabaseTransaction) => posLedgerStatuses(db, scope, saleId, now);
      return tx ? read(tx) : database.withTenantScope(scope, read);
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

async function posLedgerStatuses(db: DatabaseTransaction, scope: Scope, saleId: string, now: () => Date): Promise<SaleReceivableStatus[]> {
  if (!UUID_PATTERN.test(saleId)) return [];
  const docs = await db.execute(sql`
    SELECT internal_notes FROM public.sales_documents
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid AND origin = 'pdv' AND kind = 'venda'
    LIMIT 1
  `);
  const posSaleId = readPosMirrorMarker(docs.rows[0]?.internal_notes as string | null | undefined);
  if (!posSaleId || !UUID_PATTERN.test(posSaleId)) return [];
  const entries = await db.execute(sql`
    SELECT e.payment_index, e.workspace_record_id::text AS record_id, e.amount_cents::text AS amount_cents,
           e.fin_installment_id::text AS installment_id, i.status AS installment_status, i.amount_cents::text AS installment_amount_cents,
           i.paid_cents::text AS installment_paid_cents, i.due_date::text AS installment_due_date
    FROM public.pos_finance_ledger_entries e
    LEFT JOIN public.fin_installments i
      ON i.id = e.fin_installment_id AND i.tenant_id = e.tenant_id AND i.company_id = e.company_id
    WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
      AND e.sale_id = ${posSaleId}::uuid AND e.movement_type = 'pos_sale' AND e.amount_cents > 0
    ORDER BY e.payment_index, e.id
  `);
  if (entries.rows.length === 0) return [];
  const today = businessToday(now(), await readCompanyTimeZone(db, scope));
  const renegotiated = await renegotiationOutcomes(db, scope, entries.rows
    .filter((row) => row.installment_status === 'renegociada' && typeof row.installment_id === 'string')
    .map((row) => String(row.installment_id)), today);
  return entries.rows.map((row, index) => {
    if (typeof row.installment_id === 'string') return ledgerStatus(row, index, today, renegotiated);
    // Linha da F2 que não migrou: sem título no razão, não libera comissão.
    return {
      installment: index + 1,
      receivableId: String(row.record_id),
      status: 'cancelada' as ReceivableStatus,
      amountCents: entryCents(row.amount_cents),
      paidCents: 0,
      dueDate: today,
    };
  });
}

/** `bigint` do Postgres (texto) → centavos inteiros seguros (F5-D3). */
function entryCents(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`POS_LEDGER_CENTS_OUT_OF_RANGE:${String(value)}`);
}

/**
 * F3-C2: parcela do razão → situação da porta (parcial conta o pago; cancelada não libera). FIX-O19B: aberta e parcial passam pela
 * regra do Financeiro (corte de dia útil sobre o dia da empresa). FIX-O20A (T-O19-01): renegociada segue o título novo, com a
 * mesma regra do Financeiro (`renegotiationOutcome` do adaptador do razão); paga pelo título novo conta o valor da parcela como pago
 * (como no adaptador); título novo não achado continua cancelada (não libera, falha fechada).
 */
function ledgerStatus(
  row: Record<string, unknown>, index: number, today: string, renegotiated: ReadonlyMap<string, ReceivableStatus>,
): SaleReceivableStatus {
  const installmentStatus = typeof row.installment_status === 'string' ? row.installment_status : null;
  const amountCents = row.installment_amount_cents === null || row.installment_amount_cents === undefined ? entryCents(row.amount_cents) : entryCents(row.installment_amount_cents);
  const dueDate = typeof row.installment_due_date === 'string' ? row.installment_due_date : today;
  const status: ReceivableStatus = installmentStatus === 'paga'
    ? 'paga'
    : installmentStatus === 'aberta' || installmentStatus === 'parcial'
      ? ledgerInstallmentStatus({ status: installmentStatus, dueDate }, today)
      : installmentStatus === 'renegociada'
        ? renegotiated.get(String(row.installment_id).toLowerCase()) ?? 'cancelada'
        : 'cancelada';
  const recordedPaid = status === 'cancelada' ? 0 : entryCents(row.installment_paid_cents ?? '0');
  const paidCents = installmentStatus === 'renegociada' && status === 'paga' ? Math.max(recordedPaid, amountCents) : recordedPaid;
  return { installment: index + 1, receivableId: String(row.installment_id), status, amountCents, paidCents, dueDate };
}

/**
 * FIX-O20A (T-O19-01): parcelas renegociadas → resultado do título novo. A ligação parcela antiga → título novo é a do Financeiro
 * (`PostgresLedgerReceivablesStore.renegotiatedInto`: `fin_renegotiation_items` + `fin_documents`); as parcelas do título novo são
 * lidas na mesma transação (RLS da empresa) e a regra é `renegotiationOutcome`. Parcela sem título novo achado fica fora do mapa
 * (o chamador a trata como cancelada).
 */
async function renegotiationOutcomes(db: DatabaseTransaction, scope: Scope, installmentIds: readonly string[], today: string): Promise<Map<string, ReceivableStatus>> {
  const outcomes = new Map<string, ReceivableStatus>();
  const ids = installmentIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return outcomes;
  const into = await new PostgresLedgerReceivablesStore().renegotiatedInto(db, scope, ids);
  const documentIds = [...new Set([...into.values()].map((id) => id.toLowerCase()).filter((id) => UUID_PATTERN.test(id)))].sort();
  if (documentIds.length === 0) return outcomes;
  const installments = await db.execute(sql`
    SELECT document_id::text AS document_id, status, due_date::text AS due_date
      FROM public.fin_installments
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
       AND document_id = ANY (pg_catalog.string_to_array(${documentIds.join(',')}, ',')::uuid[])
     ORDER BY document_id, number, id
  `);
  const byDocument = new Map<string, Array<{ status: InstallmentStatus; dueDate: string }>>();
  for (const raw of installments.rows) {
    const documentId = String(raw.document_id).toLowerCase();
    byDocument.set(documentId, [...(byDocument.get(documentId) ?? []), { status: knownInstallmentStatus(raw.status), dueDate: String(raw.due_date) }]);
  }
  for (const [installmentId, documentId] of into) {
    outcomes.set(installmentId.toLowerCase(), renegotiationOutcome(byDocument.get(documentId.toLowerCase()) ?? [], today));
  }
  return outcomes;
}

/** Situação da parcela como o razão grava (`CHECK` da tabela); outra coisa é dado corrompido: falha fechada. */
function knownInstallmentStatus(value: unknown): InstallmentStatus {
  const known = INSTALLMENT_STATUSES.find((status) => status === value);
  if (known === undefined) throw new Error(`POS_LEDGER_INSTALLMENT_STATUS_INVALID:${String(value)}`);
  return known;
}
