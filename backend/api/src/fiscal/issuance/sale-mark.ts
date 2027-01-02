/**
 * PEND-226 na emissão: a venda marcada como nota por outro sistema ou dispensada de nota (`alerts/sale-note-marks.ts`) não sai pelo DZ23.
 * Quem confere é o serviço que emite, no preparo e de novo na transação da reserva; por isso vale para tela, lote, API, IA e automático.
 *
 * FILA: marcar e reservar a nota pegam a mesma trava da venda, até o fim da transação de cada um. Quem chega primeiro vale, e o segundo vê o
 * que o primeiro gravou.
 * DESFEITA: a pessoa volta a poder emitir. A emissão automática, não: ninguém espera que um recebimento solte sozinho a nota de uma venda que
 * alguém já tratou à parte, e o caso vira pendência.
 */
import { sql } from 'drizzle-orm';

import { FiscalIssuanceError } from './fiscal-document.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { FiscalActorContext, FiscalOriginKind, FiscalOriginSnapshot, FiscalScope } from './fiscal-document.types.js';

/** A venda do caixa é sempre a do caixa (`posSaleId`), como na marcação. */
export type MarkedSaleRef = { salesDocumentId: string | null; posSaleId: string | null };
export type SaleMarkState = 'valendo' | 'desfeita';

export interface SaleMarkReader<Tx = unknown> {
  /** `null` = a venda nunca foi marcada. */
  of(tx: Tx, scope: FiscalScope, sale: MarkedSaleRef): Promise<SaleMarkState | null>;
}

const isDatabaseTransaction = (tx: unknown): tx is DatabaseTransaction =>
  typeof tx === 'object' && tx !== null && typeof (tx as { execute?: unknown }).execute === 'function';

/** Põe em fila a marcação e a emissão da mesma venda, até o fim da transação. Ler o que o outro gravou só depois daqui. */
export async function lockSaleNote(tx: DatabaseTransaction, scope: FiscalScope, sale: MarkedSaleRef): Promise<void> {
  const key = `dz23:fiscal_sale_note:${scope.tenantId}:${scope.companyId}:${(sale.posSaleId ?? sale.salesDocumentId ?? '').toLowerCase()}`;
  await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`);
}

/** Postgres: a tabela das marcações. Em memória, sem leitor informado: nenhuma (o teste que confere isto informa o dele). */
export const saleMarks: SaleMarkReader = {
  async of(tx, scope, sale) {
    if (!isDatabaseTransaction(tx)) return null;
    await lockSaleNote(tx, scope, sale);
    const row = (await tx.execute(sql`SELECT pg_catalog.count(*)::int AS total, pg_catalog.count(*) FILTER (WHERE m.undone_at IS NULL)::int AS live
      FROM public.fiscal_sale_note_marks AS m WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
        AND (m.sales_document_id = ${sale.salesDocumentId}::uuid OR m.pos_sale_id = ${sale.posSaleId}::uuid)`)).rows[0] as { total: number; live: number };
    return row.live > 0 ? 'valendo' : row.total > 0 ? 'desfeita' : null;
  },
};

/** As origens cuja nota é a nota da venda. Devolução, complementar, transporte e avulsa não são. */
const SALE_ORIGINS: ReadonlySet<FiscalOriginKind> = new Set<FiscalOriginKind>(['venda', 'contrato_ciclo', 'pdv']);

/** Recusa a nota da venda marcada. Na transação que lê a origem. */
export async function assertSaleNotMarked<Tx>(reader: SaleMarkReader<Tx>, tx: Tx, scope: FiscalScope, origin: FiscalOriginSnapshot, actor: Pick<FiscalActorContext, 'actorKind'>): Promise<void> {
  if (!SALE_ORIGINS.has(origin.kind)) return;
  const sale = (origin.payload as { origin?: Partial<MarkedSaleRef> }).origin;
  const salesDocumentId = sale?.salesDocumentId ?? (origin.kind === 'venda' ? origin.id : null);
  const posSaleId = sale?.posSaleId ?? (origin.kind === 'pdv' ? origin.id : null);
  // Ciclo de contrato que ainda não gerou venda: não há o que marcar.
  if (salesDocumentId === null && posSaleId === null) return;
  const state = await reader.of(tx, scope, { salesDocumentId, posSaleId });
  if (state === 'valendo') throw new FiscalIssuanceError('FISCAL_SALE_MARKED');
  if (state === 'desfeita' && actor.actorKind === 'sistema') throw new FiscalIssuanceError('FISCAL_SALE_MARK_UNDONE');
}
