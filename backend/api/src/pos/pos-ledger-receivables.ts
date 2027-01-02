import { sql } from 'drizzle-orm';

import { businessToday } from '../../../shared/src/finance.js';
import { readPosMirrorMarker } from '../commissions/pos-commission.bridge.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import {
  installmentStatus as ledgerInstallmentStatus, postgresRenegotiationChainReads, renegotiatedPaidCents, resolveRenegotiationChains,
} from '../finance/ledger-receivables.adapter.js';

import { statusForSales } from '../sales/sales.ports.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { RenegotiationChainOutcome } from '../finance/ledger-receivables.adapter.js';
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
 *
 * FIX-O21A: (T-O20-01) a cadeia de renegociação (título novo renegociado de novo) é seguida pela função do Financeiro
 * `resolveRenegotiationChains` (limite 8, ciclo e cadeia quebrada = folha aberta sem vencimento, falha fechada); (T-O20-06 /
 * D-O20-01) o pago da parcela renegociada é o que entrou (pago antes + parte do principal pago nos títulos novos, rateada por
 * `open_cents` e limitada ao aberto antigo); (T-O20-02) o "Vencido" do resumo do cliente passa a vir do razão
 * (`overdueAmountForParty`, repassado do adaptador), e não mais da soma do aberto da parcela antiga.
 *
 * FIX-O22A: (T-O21-01) juros/multa da renegociação nunca contam como recebido, nem em pagamento parcial (regra de
 * `resolveRenegotiationChains`); (T-O21-03) o método repassado passou a ser `receivableTotalsForParty` ("Em aberto" e "Vencido" numa
 * leitura só); (T-O21-04) o pago da parcela renegociada é o da função única do Financeiro (`renegotiatedPaidCents` = mín(valor, pago
 * antes + recebido)), a mesma do adaptador, também quando o fim da cadeia foi cancelado (o status não muda).
 */
export function withPosLedgerReceivables(
  real: ReceivablesPort<DatabaseTransaction>,
  database: DatabaseService,
  options: { now?: () => Date } = {},
): ReceivablesPort<DatabaseTransaction> {
  const now = options.now ?? (() => new Date());
  const receivableTotalsForParty = real.receivableTotalsForParty?.bind(real);
  return {
    createForSale: (tx, input) => real.createForSale(tx, input),
    cancelForSale: (tx, input) => real.cancelForSale(tx, input),
    openAmountForParty: (scope, partyId, tx) => real.openAmountForParty(scope, partyId, tx),
    // FIX-O21A (T-O20-02): o "Vencido" do resumo do cliente vem do razão (todas as origens, como o "Em aberto").
    // FIX-O22A (T-O21-03): os dois numa leitura só (`receivableTotalsForParty`, repassado do adaptador).
    ...(receivableTotalsForParty ? { receivableTotalsForParty } : {}),
    transferOwner: (tx, input) => real.transferOwner(tx, input),
    async statusForSale(scope: Scope, saleId: string, tx?: DatabaseTransaction): Promise<SaleReceivableStatus[]> {
      const linked = await real.statusForSale(scope, saleId, tx);
      if (linked.length > 0) return linked;
      const read = async (db: DatabaseTransaction) => (await posLedgerStatuses(db, scope, [saleId], now)).get(saleId.toLowerCase()) ?? [];
      return tx ? read(tx) : database.withTenantScope(scope, read);
    },
    async statusForSales(scope: Scope, saleIds: readonly string[], tx?: DatabaseTransaction): Promise<Map<string, SaleReceivableStatus[]>> {
      const found = await statusForSales(real, scope, saleIds, tx);
      const missing = saleIds.filter((saleId) => (found.get(saleId) ?? []).length === 0);
      if (missing.length === 0) return found;
      const read = (db: DatabaseTransaction) => posLedgerStatuses(db, scope, missing, now);
      const mirrored = tx ? await read(tx) : await database.withTenantScope(scope, read);
      for (const saleId of missing) found.set(saleId, mirrored.get(saleId.toLowerCase()) ?? []);
      return found;
    },
  };
}

const uuids = (ids: readonly string[]) => sql`pg_catalog.string_to_array(${ids.join(',')}, ',')::uuid[]`;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Por venda do espelho (id em minúsculas), as parcelas do PDV; as vendas pedidas são lidas juntas. */
async function posLedgerStatuses(db: DatabaseTransaction, scope: Scope, saleIds: readonly string[], now: () => Date): Promise<Map<string, SaleReceivableStatus[]>> {
  const found = new Map<string, SaleReceivableStatus[]>();
  const wanted = saleIds.filter((saleId) => UUID_PATTERN.test(saleId)).map((saleId) => saleId.toLowerCase());
  if (wanted.length === 0) return found;
  const docs = await db.execute(sql`
    SELECT id::text AS id, internal_notes FROM public.sales_documents
    WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY (${uuids(wanted)}) AND origin = 'pdv' AND kind = 'venda'
  `);
  const mirrorOf = new Map<string, string>();
  for (const row of docs.rows) {
    const posSaleId = readPosMirrorMarker(row.internal_notes as string | null | undefined);
    if (posSaleId && UUID_PATTERN.test(posSaleId)) mirrorOf.set(posSaleId.toLowerCase(), String(row.id));
  }
  if (mirrorOf.size === 0) return found;
  const entries = await db.execute(sql`
    SELECT e.sale_id::text AS sale_id, e.payment_index, e.workspace_record_id::text AS record_id, e.amount_cents::text AS amount_cents,
           e.fin_installment_id::text AS installment_id, i.status AS installment_status, i.amount_cents::text AS installment_amount_cents,
           i.paid_cents::text AS installment_paid_cents, i.due_date::text AS installment_due_date
    FROM public.pos_finance_ledger_entries e
    LEFT JOIN public.fin_installments i
      ON i.id = e.fin_installment_id AND i.tenant_id = e.tenant_id AND i.company_id = e.company_id
    WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId}
      AND e.sale_id = ANY (${uuids([...mirrorOf.keys()])}) AND e.movement_type = 'pos_sale' AND e.amount_cents > 0
    ORDER BY e.sale_id, e.payment_index, e.id
  `);
  if (entries.rows.length === 0) return found;
  const today = businessToday(now(), await readCompanyTimeZone(db, scope));
  // FIX-O21A (T-O20-01): a mesma função do Financeiro segue a cadeia de renegociação (limite, ciclo, falha fechada), nas leituras
  // do Postgres na MESMA transação (RLS da empresa) e com tenant_id/company_id explícitos.
  const renegotiated = await resolveRenegotiationChains(entries.rows
    .filter((row) => row.installment_status === 'renegociada' && typeof row.installment_id === 'string' && UUID_PATTERN.test(row.installment_id))
    .map((row) => String(row.installment_id)), postgresRenegotiationChainReads(db, scope), today);
  for (const row of entries.rows) {
    const saleId = mirrorOf.get(String(row.sale_id).toLowerCase());
    if (saleId === undefined) continue;
    const list = found.get(saleId) ?? [];
    list.push(typeof row.installment_id === 'string'
      ? ledgerStatus(row, list.length, today, renegotiated)
      // Linha da F2 que não migrou: sem título no razão, não libera comissão.
      : { installment: list.length + 1, receivableId: String(row.record_id), status: 'cancelada' as ReceivableStatus, amountCents: entryCents(row.amount_cents), paidCents: 0, dueDate: today });
    found.set(saleId, list);
  }
  return found;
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
  row: Record<string, unknown>, index: number, today: string, renegotiated: ReadonlyMap<string, RenegotiationChainOutcome>,
): SaleReceivableStatus {
  const installmentStatus = typeof row.installment_status === 'string' ? row.installment_status : null;
  const amountCents = row.installment_amount_cents === null || row.installment_amount_cents === undefined ? entryCents(row.amount_cents) : entryCents(row.installment_amount_cents);
  const dueDate = typeof row.installment_due_date === 'string' ? row.installment_due_date : today;
  const status: ReceivableStatus = installmentStatus === 'paga'
    ? 'paga'
    : installmentStatus === 'aberta' || installmentStatus === 'parcial'
      ? ledgerInstallmentStatus({ status: installmentStatus, dueDate }, today)
      : installmentStatus === 'renegociada'
        ? renegotiated.get(String(row.installment_id).toLowerCase())?.status ?? 'cancelada'
        : 'cancelada';
  // FIX-O21A (T-O20-06 / D-O20-01): renegociada = pago antes + parte do principal pago nos títulos novos (rateio por open_cents,
  // limitada ao aberto antigo); com desconto, a comissão libera só o que entrou.
  // FIX-O22A (T-O21-04): a mesma função do adaptador (`renegotiatedPaidCents`), seja qual for o status: com o fim da cadeia
  // cancelado (ou o título novo não achado) conta o pago antes, que entrou e não foi estornado. Parcela cancelada direta (sem
  // cadeia) continua 0: o razão recusa cancelar parcela com recebimento.
  const paidCents = installmentStatus === 'renegociada'
    ? renegotiatedPaidCents({
      amountCents, paidBeforeCents: entryCents(row.installment_paid_cents ?? '0'),
      receivedCents: renegotiated.get(String(row.installment_id).toLowerCase())?.receivedCents ?? 0,
    })
    : status === 'cancelada' ? 0 : entryCents(row.installment_paid_cents ?? '0');
  return { installment: index + 1, receivableId: String(row.installment_id), status, amountCents, paidCents, dueDate };
}
