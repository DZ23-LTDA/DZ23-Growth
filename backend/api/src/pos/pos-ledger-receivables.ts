import { sql } from 'drizzle-orm';

import { toCents } from '../../../shared/src/money.js';
import { readPosMirrorMarker } from '../commissions/pos-commission.bridge.js';
import { receivableStatusOf } from '../finance/sales-receivables.adapter.js';
import { todayInBrazil } from '../sales/sales.service.js';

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
 * → `fin_installments`); a situação e o pago vêm da parcela (pago em parte conta o que entrou). Linhas da
 * F2 sem parcela continuam lidas do título antigo em workspace_records até a C3 migrar o legado.
 */
export function withPosLedgerReceivables(real: ReceivablesPort<DatabaseTransaction>, database: DatabaseService): ReceivablesPort<DatabaseTransaction> {
  return {
    createForSale: (tx, input) => real.createForSale(tx, input),
    cancelForSale: (tx, input) => real.cancelForSale(tx, input),
    openAmountForParty: (scope, partyId, tx) => real.openAmountForParty(scope, partyId, tx),
    transferOwner: (tx, input) => real.transferOwner(tx, input),
    async statusForSale(scope: Scope, saleId: string, tx?: DatabaseTransaction): Promise<SaleReceivableStatus[]> {
      const linked = await real.statusForSale(scope, saleId, tx);
      if (linked.length > 0) return linked;
      const read = (db: DatabaseTransaction) => posLedgerStatuses(db, scope, saleId);
      return tx ? read(tx) : database.withTenantScope(scope, read);
    },
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

async function posLedgerStatuses(db: DatabaseTransaction, scope: Scope, saleId: string): Promise<SaleReceivableStatus[]> {
  if (!UUID_PATTERN.test(saleId)) return [];
  const docs = await db.execute(sql`
    SELECT internal_notes FROM public.sales_documents
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid AND origin = 'pdv' AND kind = 'venda'
    LIMIT 1
  `);
  const posSaleId = readPosMirrorMarker(docs.rows[0]?.internal_notes as string | null | undefined);
  if (!posSaleId || !UUID_PATTERN.test(posSaleId)) return [];
  const entries = await db.execute(sql`
    SELECT e.payment_index, e.workspace_record_id::text AS record_id, e.amount::text AS amount, r.data, r.deleted_at,
           e.fin_installment_id::text AS installment_id, i.status AS installment_status, i.amount_cents::text AS installment_amount_cents,
           i.paid_cents::text AS installment_paid_cents, i.due_date::text AS installment_due_date
    FROM public.pos_finance_ledger_entries e
    LEFT JOIN public.workspace_records r
      ON r.id = e.workspace_record_id AND r.tenant_id = e.tenant_id AND r.company_id = e.company_id AND r.resource = 'finance'
    LEFT JOIN public.fin_installments i
      ON i.id = e.fin_installment_id AND i.tenant_id = e.tenant_id AND i.company_id = e.company_id
    WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
      AND e.sale_id = ${posSaleId}::uuid AND e.movement_type = 'pos_sale' AND e.amount > 0
    ORDER BY e.payment_index
  `);
  const today = todayInBrazil();
  return entries.rows.map((row, index) => {
    if (typeof row.installment_id === 'string') return ledgerStatus(row, index, today);
    const data = (row.data ?? null) as Record<string, unknown> | null;
    const gone = !data || row.deleted_at !== null;
    const status: ReceivableStatus = gone ? 'cancelada' : receivableStatusOf(data, today);
    const amountCents = toCents(String(row.amount));
    return {
      installment: index + 1,
      receivableId: String(row.record_id),
      status,
      amountCents,
      paidCents: status === 'paga' ? amountCents : 0,
      dueDate: dueDateOf(data) ?? today,
    };
  });
}

/** F3-C2: parcela do razão → situação da porta (parcial conta o pago; renegociada/cancelada não libera). */
function ledgerStatus(row: Record<string, unknown>, index: number, today: string): SaleReceivableStatus {
  const installmentStatus = typeof row.installment_status === 'string' ? row.installment_status : null;
  const amountCents = Number(row.installment_amount_cents ?? toCents(String(row.amount)));
  const dueDate = typeof row.installment_due_date === 'string' ? row.installment_due_date : today;
  const status: ReceivableStatus = installmentStatus === 'paga'
    ? 'paga'
    : installmentStatus === 'aberta' || installmentStatus === 'parcial'
      ? (dueDate < today ? 'vencida' : 'aberta')
      : 'cancelada';
  const paidCents = status === 'cancelada' ? 0 : Number(row.installment_paid_cents ?? 0);
  return { installment: index + 1, receivableId: String(row.installment_id), status, amountCents, paidCents, dueDate };
}

function dueDateOf(data: Record<string, unknown> | null): string | null {
  const raw = typeof data?.dueAt === 'string' ? data.dueAt : null;
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : todayInBrazil(parsed);
}
