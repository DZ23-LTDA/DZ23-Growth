/**
 * PEND-226: a venda que não vai ter nota pelo DZ23 — a nota saiu por outro sistema ou a venda é dispensada de nota. A marcação tira a
 * venda dos dois avisos de venda sem nota; não emite, não cancela e não muda a venda nem imposto nenhum.
 *
 * Uma marcação valendo por venda. Desfazer pede motivo e vale uma vez; a linha fica como histórico (o banco não deixa apagar nem mudar o
 * resto). A venda do caixa é marcada pela venda do caixa, tenha ou não chegado em Vendas: a mesma venda nunca ganha duas marcações.
 * FILA: marcar e emitir a nota da mesma venda entram em fila (`issuance/sale-mark.ts`). Quem marcou depois de a nota sair recebe as notas que a venda
 * já tem aqui (`notesHere`): podem ser da outra parte da venda, ou uma segunda nota que precisa ser cancelada, e só a pessoa sabe.
 * AVISO DO RECEBIMENTO (PEND-393): marcar fecha os avisos abertos de "nota não emitida" da venda, e enquanto a marca vale nenhum novo é criado.
 * QUEM: Notas fiscais: aprovar, permissão que nenhuma outra ação usa. Quem não é dono só alcança as unidades dele.
 */
import { sql } from 'drizzle-orm';

import { posMirrorSaleId } from '../../pos/pos-mirror-id.js';
import { postgresSaleFiscalView } from '../../sales/sales-fiscal-view.js';
import { lockSaleNote } from '../issuance/sale-mark.js';
import { unitCondition } from '../../reports/indicators/operational-summary.reader.js';
import { POS_SALE_JOIN, posSaleLabel, withSaleUnits } from './pos-sale-link.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

export const SALE_NOTE_MARK_KINDS = ['outro_sistema', 'dispensada'] as const;
export type SaleNoteMarkKind = (typeof SALE_NOTE_MARK_KINDS)[number];
export const SALE_NOTE_MARK_SOURCES = ['vendas', 'caixa'] as const;
export const SALE_NOTE_MARK_REASON = { min: 5, max: 500 } as const;

export type SaleNoteMarkTarget = { source: (typeof SALE_NOTE_MARK_SOURCES)[number]; saleId: string };
/** A venda achada: a do caixa sempre pela venda do caixa. */
export type MarkableSale = { salesDocumentId: string | null; posSaleId: string | null; label: string };
export type NewSaleNoteMark = { kind: SaleNoteMarkKind; reason: string; documentNumber: string | null; accessKey: string | null; createdBy: string; createdAt: string };
export type SaleNoteMark = NewSaleNoteMark & {
  id: string; salesDocumentId: string | null; posSaleId: string | null; undoneBy: string | null; undoneAt: string | null; undoneReason: string | null;
};
/** Nota viva que a venda já tem no DZ23. */
export type SaleNoteHere = { id: string; type: string; number: string | null; status: string };
/** O que o aviso mostra da marcação que está valendo. */
export type SaleNoteMarkSummary = NewSaleNoteMark & { id: string };

export type SaleNoteMarkErrorCode = 'SALE_NOTE_MARK_SALE_NOT_FOUND' | 'SALE_NOTE_MARK_ALREADY_MARKED' | 'SALE_NOTE_MARK_NOT_FOUND' | 'SALE_NOTE_MARK_ALREADY_UNDONE';
const MESSAGES: Readonly<Record<SaleNoteMarkErrorCode, readonly [404 | 409, string]>> = {
  SALE_NOTE_MARK_SALE_NOT_FOUND: [404, 'Venda confirmada não encontrada. Ela pode ter sido cancelada ou ser de outra unidade.'],
  SALE_NOTE_MARK_ALREADY_MARKED: [409, 'Esta venda já está marcada. Atualize a lista; para mudar, desfaça a marcação e marque de novo.'],
  SALE_NOTE_MARK_NOT_FOUND: [404, 'Marcação não encontrada.'],
  SALE_NOTE_MARK_ALREADY_UNDONE: [409, 'Esta marcação já foi desfeita. Atualize a lista.'],
};
export class SaleNoteMarkError extends Error {
  readonly statusCode: 404 | 409;
  readonly expose = true;

  constructor(readonly code: SaleNoteMarkErrorCode) {
    super(MESSAGES[code][1]);
    this.name = 'SaleNoteMarkError';
    this.statusCode = MESSAGES[code][0];
  }
}

export interface SaleNoteMarkStore<Tx> {
  /** `businessUnitIds`: as unidades de quem pede; `null` = todas (dono). */
  transaction<T>(scope: FiscalScope, businessUnitIds: readonly string[] | null, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Só a confirmada; `cancelled`: também a cancelada, para ler o histórico dela. */
  findSale(tx: Tx, scope: FiscalScope, businessUnitIds: readonly string[] | null, target: SaleNoteMarkTarget, options?: { cancelled?: boolean }): Promise<MarkableSale | null>;
  /** `null` = a venda já tem marcação valendo. Espera a emissão que estiver reservando a nota desta venda. */
  insert(tx: Tx, scope: FiscalScope, sale: MarkableSale, mark: NewSaleNoteMark): Promise<SaleNoteMark | null>;
  /** As notas vivas da venda, lidas depois de `insert`. */
  notesHere?(tx: Tx, scope: FiscalScope, sale: MarkableSale): Promise<SaleNoteHere[]>;
  /** PEND-393: fecha os avisos abertos de "nota não emitida" desta venda, com quem marcou e o motivo. Devolve os fechados. Depois de `insert`. */
  closePendings?(tx: Tx, scope: FiscalScope, sale: MarkableSale, by: { resolution: string; resolvedBy: string }): Promise<string[]>;
  /** `null` também quando a venda é de outra unidade. */
  find(tx: Tx, scope: FiscalScope, id: string, businessUnitIds: readonly string[] | null): Promise<SaleNoteMark | null>;
  /** `null` = já desfeita. */
  undo(tx: Tx, scope: FiscalScope, id: string, undo: { undoneBy: string; undoneAt: string; undoneReason: string }): Promise<SaleNoteMark | null>;
  /** Da mais nova para a mais velha. */
  list(tx: Tx, scope: FiscalScope, sale: MarkableSale): Promise<SaleNoteMark[]>;
}

export type SaleNoteMarkContext<Tx> = {
  scope: FiscalScope; actorId: string; businessUnitIds: readonly string[] | null;
  audit(event: { action: string; resource: 'fiscal_sale_note_marks'; recordId: string; summary: string; before?: Record<string, unknown>; after?: Record<string, unknown> }, tx: Tx): Promise<void>;
};
export type SaleNoteMarkInput = SaleNoteMarkTarget & { kind: SaleNoteMarkKind; reason: string; documentNumber?: string | undefined; accessKey?: string | undefined };

const KIND_TEXT: Readonly<Record<SaleNoteMarkKind, string>> = { outro_sistema: 'nota emitida por outro sistema', dispensada: 'dispensada de nota' };

export class SaleNoteMarkService<Tx> {
  constructor(private readonly store: SaleNoteMarkStore<Tx>, private readonly clock: { now(): Date }) {}

  mark(ctx: SaleNoteMarkContext<Tx>, input: SaleNoteMarkInput): Promise<SaleNoteMark & { notesHere: SaleNoteHere[] }> {
    return this.store.transaction(ctx.scope, ctx.businessUnitIds, async (tx) => {
      const sale = await this.saleOf(tx, ctx, input);
      const mark = await this.store.insert(tx, ctx.scope, sale, {
        kind: input.kind, reason: input.reason, documentNumber: input.documentNumber ?? null, accessKey: input.accessKey ?? null, createdBy: ctx.actorId, createdAt: this.clock.now().toISOString(),
      });
      if (!mark) throw new SaleNoteMarkError('SALE_NOTE_MARK_ALREADY_MARKED');
      const notesHere = (await this.store.notesHere?.(tx, ctx.scope, sale)) ?? [];
      const closed = (await this.store.closePendings?.(tx, ctx.scope, sale, { resolution: `Venda marcada: ${KIND_TEXT[mark.kind]}.`, resolvedBy: ctx.actorId })) ?? [];
      await ctx.audit({
        action: 'fiscal.sale_note_mark.create', resource: 'fiscal_sale_note_marks', recordId: mark.id, summary: `Venda ${sale.label}: ${KIND_TEXT[mark.kind]}.`,
        after: { kind: mark.kind, reason: mark.reason, documentNumber: mark.documentNumber, accessKey: mark.accessKey, salesDocumentId: mark.salesDocumentId, posSaleId: mark.posSaleId,
          ...(notesHere.length > 0 ? { notesHere: notesHere.map((note) => note.id) } : {}), ...(closed.length > 0 ? { closedPendings: closed } : {}) },
      }, tx);
      return { ...mark, notesHere };
    });
  }

  undo(ctx: SaleNoteMarkContext<Tx>, id: string, reason: string): Promise<SaleNoteMark> {
    return this.store.transaction(ctx.scope, ctx.businessUnitIds, async (tx) => {
      const current = await this.store.find(tx, ctx.scope, id, ctx.businessUnitIds);
      if (!current) throw new SaleNoteMarkError('SALE_NOTE_MARK_NOT_FOUND');
      const undone = await this.store.undo(tx, ctx.scope, id, { undoneBy: ctx.actorId, undoneAt: this.clock.now().toISOString(), undoneReason: reason });
      if (!undone) throw new SaleNoteMarkError('SALE_NOTE_MARK_ALREADY_UNDONE');
      await ctx.audit({
        action: 'fiscal.sale_note_mark.undo', resource: 'fiscal_sale_note_marks', recordId: id, summary: 'Marcação de venda sem nota pelo DZ23 desfeita.',
        before: { kind: undone.kind, reason: undone.reason }, after: { undoneReason: undone.undoneReason },
      }, tx);
      return undone;
    });
  }

  /** O histórico fica à vista também depois de a venda ser cancelada. */
  history(ctx: Pick<SaleNoteMarkContext<Tx>, 'scope' | 'businessUnitIds'>, target: SaleNoteMarkTarget): Promise<SaleNoteMark[]> {
    return this.store.transaction(ctx.scope, ctx.businessUnitIds, async (tx) => this.store.list(tx, ctx.scope, await this.saleOf(tx, ctx, target, { cancelled: true })));
  }

  private async saleOf(tx: Tx, ctx: Pick<SaleNoteMarkContext<Tx>, 'scope' | 'businessUnitIds'>, target: SaleNoteMarkTarget, options: { cancelled?: boolean } = {}): Promise<MarkableSale> {
    const sale = await this.store.findSale(tx, ctx.scope, ctx.businessUnitIds, target, options);
    if (!sale) throw new SaleNoteMarkError('SALE_NOTE_MARK_SALE_NOT_FOUND');
    return sale;
  }
}

type Row = {
  id: string; sales_document_id: string | null; pos_sale_id: string | null; kind: SaleNoteMarkKind; reason: string; document_number: string | null; access_key: string | null;
  created_by: string; created_at: Date | string; undone_by: string | null; undone_at: Date | string | null; undone_reason: string | null;
};
const instant = (value: Date | string): string => new Date(value).toISOString();
const markOf = (row: Row): SaleNoteMark => ({
  id: row.id, salesDocumentId: row.sales_document_id, posSaleId: row.pos_sale_id, kind: row.kind, reason: row.reason, documentNumber: row.document_number, accessKey: row.access_key,
  createdBy: row.created_by, createdAt: instant(row.created_at), undoneBy: row.undone_by, undoneAt: row.undone_at === null ? null : instant(row.undone_at), undoneReason: row.undone_reason,
});
const COLUMNS = sql.raw('m.id::text AS id, m.sales_document_id::text AS sales_document_id, m.pos_sale_id::text AS pos_sale_id, m.kind, m.reason, m.document_number, m.access_key, m.created_by, m.created_at, m.undone_by, m.undone_at, m.undone_reason');
/** A venda em Vendas: a própria, ou a que a venda do caixa gera lá. */
const saleInSales = (scope: FiscalScope, sale: MarkableSale) => (sale.posSaleId === null ? sale.salesDocumentId : posMirrorSaleId(scope, sale.posSaleId));
const mine = (scope: FiscalScope) => sql`m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}`;

export function postgresSaleNoteMarks(database: DatabaseService): SaleNoteMarkStore<DatabaseTransaction> {
  const one = async (tx: DatabaseTransaction, query: ReturnType<typeof sql>) => {
    const row = (await tx.execute(query)).rows[0] as Row | undefined;
    return row ? markOf(row) : null;
  };
  const notes = postgresSaleFiscalView(database);
  return {
    transaction: (scope, units, work) => withSaleUnits(database, scope, units, work),
    async findSale(tx, scope, units, { source, saleId }, { cancelled = false } = {}) {
      const rows = source === 'caixa'
        ? await tx.execute(sql`SELECT NULL AS sales_id, ps.id::text AS pos_id, ${await posSaleLabel(tx, scope)} AS label FROM public.pos_sales AS ps
            WHERE ps.tenant_id = ${scope.tenantId} AND ps.company_id = ${scope.companyId} AND ps.id = ${saleId}::uuid AND (${cancelled}::boolean OR ps.status <> 'cancelada') AND ps.deleted_at IS NULL`)
        : await tx.execute(sql`SELECT d.id::text AS sales_id, ps.id::text AS pos_id, d.number::text AS label FROM public.sales_documents AS d ${POS_SALE_JOIN}
            LEFT JOIN public.service_orders AS so ON so.tenant_id = d.tenant_id AND so.company_id = d.company_id AND so.id = d.service_order_id
            WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.id = ${saleId}::uuid AND d.kind = 'venda' AND (d.status = 'confirmada' OR (${cancelled}::boolean AND d.status = 'cancelada')) AND d.deleted_at IS NULL
              AND NOT d.is_demo AND (d.origin <> 'pdv' OR mirror.pos_key IS NULL OR (ps.id IS NULL AND ${units === null}::boolean) OR (ps.id IS NOT NULL AND (${cancelled}::boolean OR ps.status <> 'cancelada') AND ps.deleted_at IS NULL)) AND ${unitCondition(sql`so.business_unit_id`, units)}`);
      const row = rows.rows[0] as { sales_id: string | null; pos_id: string | null; label: string } | undefined;
      return row ? { salesDocumentId: row.pos_id === null ? row.sales_id : null, posSaleId: row.pos_id, label: row.label } : null;
    },
    async insert(tx, scope, sale, mark) {
      await lockSaleNote(tx, scope, sale);
      return one(tx, sql`INSERT INTO public.fiscal_sale_note_marks AS m (tenant_id, company_id, sales_document_id, pos_sale_id, kind, reason, document_number, access_key, created_by, created_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${sale.salesDocumentId}::uuid, ${sale.posSaleId}::uuid, ${mark.kind}, ${mark.reason}, ${mark.documentNumber}, ${mark.accessKey}, ${mark.createdBy}, ${mark.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`);
    },
    async notesHere(tx, scope, sale) {
      const saleId = saleInSales(scope, sale);
      const found = saleId === null ? [] : await notes.documentsForSale(scope, saleId, tx);
      return found.filter((note) => note.live).map(({ id, type, number, status }) => ({ id, type, number, status }));
    },
    async closePendings(tx, scope, sale, { resolution, resolvedBy }) {
      const result = await tx.execute(sql`UPDATE public.fiscal_auto_issue_pendings SET status = 'resolvida', resolution = ${resolution}, resolved_by = ${resolvedBy}, resolved_at = pg_catalog.now()
        WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND sales_document_id = ${saleInSales(scope, sale)}::uuid AND kind = 'nao_emitida' AND status = 'aberta'
        RETURNING id::text AS id`);
      return (result.rows as Array<{ id: string }>).map(({ id }) => id);
    },
    find: (tx, scope, id, units) => one(tx, sql`SELECT ${COLUMNS} FROM public.fiscal_sale_note_marks AS m WHERE ${mine(scope)} AND m.id = ${id}::uuid
      AND (m.pos_sale_id IS NULL OR EXISTS (SELECT 1 FROM public.pos_sales AS ps WHERE ps.tenant_id = m.tenant_id AND ps.company_id = m.company_id AND ps.id = m.pos_sale_id))
      AND (m.sales_document_id IS NULL OR EXISTS (SELECT 1 FROM public.sales_documents AS d
            LEFT JOIN public.service_orders AS so ON so.tenant_id = d.tenant_id AND so.company_id = d.company_id AND so.id = d.service_order_id
           WHERE d.tenant_id = m.tenant_id AND d.company_id = m.company_id AND d.id = m.sales_document_id AND ${unitCondition(sql`so.business_unit_id`, units)}))`),
    undo: (tx, scope, id, undo) => one(tx, sql`UPDATE public.fiscal_sale_note_marks AS m SET undone_by = ${undo.undoneBy}, undone_at = ${undo.undoneAt}::timestamptz, undone_reason = ${undo.undoneReason}
      WHERE ${mine(scope)} AND m.id = ${id}::uuid AND m.undone_at IS NULL RETURNING ${COLUMNS}`),
    async list(tx, scope, sale) {
      const target = sale.posSaleId === null ? sql`m.sales_document_id = ${sale.salesDocumentId}::uuid` : sql`m.pos_sale_id = ${sale.posSaleId}::uuid`;
      return ((await tx.execute(sql`SELECT ${COLUMNS} FROM public.fiscal_sale_note_marks AS m WHERE ${mine(scope)} AND ${target} ORDER BY m.created_at DESC, m.id`)).rows as Row[]).map(markOf);
    },
  };
}