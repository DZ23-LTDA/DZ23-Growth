import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { sumCents } from '../../../shared/src/money.js';
import { saleTaxesKey } from '../finance/ledger-receivables.adapter.js';
import { productionReleaseGates } from '../fiscal/release-gates/index.js';
import { notPosMirror } from '../reports/library/sales-channel.sql.js';

import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { LedgerReceivablesAdapter } from '../finance/ledger-receivables.adapter.js';
import type { SalesDocument } from '../../../shared/src/sales.js';
import type { SalePricePort } from './sale-price.port.js';
import type { SalesStore } from './sales.service.js';
import type { SalesScope } from './sales.types.js';

/**
 * R27-B6 (PEND-146): vendas confirmadas antes de o IPI e o ICMS-ST entrarem na cobrança. A nota delas dá mais do que foi cobrado. Nada muda
 * sozinho: a pessoa vê a prévia, escolhe as vendas e confirma aquela prévia; nasce um título só com a diferença, e a venda, a nota e o título de
 * antes ficam como estão. As que ela não escolher continuam na prévia.
 */
export type UncollectedTaxes = {
  saleId: string; number: number; issueDate: string; customerName: string;
  /** O que a venda cobrou, o que a nota dá e quanto falta. */
  chargedCents: number; noteCents: number; differenceCents: number;
  receivedCents: number; noteIssued: boolean;
};
export type UncollectedTaxesPreview = { items: UncollectedTaxes[]; totals: { sales: number; differenceCents: number }; /** Há mais vendas para ler: peça a página depois desta venda. */ next: string | null; previewHash: string };
export type TaxSupplementInput = { sale: SalesDocument; amountCents: number; dueDate: string; actorId: string };

export interface UncollectedTaxesBackend<Tx = unknown> {
  transaction<T>(scope: SalesScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /** Vendas que podem ter diferença, da mais antiga para a mais nova; `after` = a última já lida. */
  candidates(tx: Tx, scope: SalesScope, page: { after: string | null; limit: number }): Promise<string[]>;
  /** Trava a venda e diz se ela continua confirmada e sem o título da diferença. */
  lockCandidate(tx: Tx, scope: SalesScope, saleId: string): Promise<boolean>;
  sale(scope: SalesScope, saleId: string): Promise<SalesDocument | null>;
  customerName(scope: SalesScope, partyId: string): Promise<string | null>;
  noteIssued(scope: SalesScope, saleId: string): Promise<boolean>;
  receivedCents(scope: SalesScope, saleId: string): Promise<number>;
  charge(tx: Tx, input: TaxSupplementInput): Promise<unknown>;
}

export type UncollectedTaxesContext = { scope: SalesScope; actorId: string; audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void> };

export class UncollectedTaxesChangedError extends Error {
  readonly expose = true;
  readonly statusCode = 409;
  readonly code = 'SALES_UNCOLLECTED_TAXES_CHANGED';

  constructor() {
    super('As vendas mudaram depois da prévia ou nenhuma foi escolhida. Nada foi cobrado: abra a prévia de novo, confira e escolha as vendas.');
    this.name = 'UncollectedTaxesChangedError';
  }
}

/** Vendas lidas por vez: cada uma passa pela conta da nota. */
export const UNCOLLECTED_TAXES_BATCH = 50;

export class UncollectedTaxesService<Tx = unknown> {
  constructor(private readonly backend: UncollectedTaxesBackend<Tx>, private readonly price: Pick<SalePricePort<Tx>, 'price'>) {}

  async preview(scope: SalesScope, after: string | null, limit = UNCOLLECTED_TAXES_BATCH): Promise<UncollectedTaxesPreview> {
    const { items, next } = await this.read(scope, after, limit);
    return { items: items.map(({ row }) => row), totals: { sales: items.length, differenceCents: sumCents(items.map(({ row }) => row.differenceCents)) }, next,
      previewHash: hashOf(scope, after, items.map(({ row }) => row)) };
  }

  /** Cobra a diferença das vendas escolhidas, numa transação. Mudou desde a prévia → 409 e nada é gravado. */
  async charge(context: UncollectedTaxesContext, input: { previewHash: string; after: string | null; saleIds: readonly string[]; dueDate: string }): Promise<{ sales: number; differenceCents: number }> {
    const { scope, actorId } = context;
    const { items } = await this.read(scope, input.after, UNCOLLECTED_TAXES_BATCH);
    const wanted = new Set(input.saleIds.map((saleId) => saleId.toLowerCase()));
    const chosen = items.filter(({ row }) => wanted.has(row.saleId));
    if (chosen.length === 0 || chosen.length !== wanted.size || hashOf(scope, input.after, items.map(({ row }) => row)) !== input.previewHash) throw new UncollectedTaxesChangedError();
    return this.backend.transaction(scope, async (tx) => {
      for (const { row, sale } of chosen) {
        // Outra pessoa pode ter cancelado a venda ou cobrado a diferença depois da leitura.
        if (!(await this.backend.lockCandidate(tx, scope, row.saleId))) throw new UncollectedTaxesChangedError();
        await this.backend.charge(tx, { sale, amountCents: row.differenceCents, dueDate: input.dueDate, actorId });
      }
      const differenceCents = sumCents(chosen.map(({ row }) => row.differenceCents));
      await context.audit({ action: 'sales.uncollected_taxes.charge', resource: 'sales_documents', summary: `Cobrança do IPI e do ICMS-ST de ${chosen.length} venda(s) já confirmada(s)`,
        after: { saleIds: chosen.map(({ row }) => row.saleId), differenceCents, dueDate: input.dueDate }, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return { sales: chosen.length, differenceCents };
    });
  }

  private async read(scope: SalesScope, after: string | null, limit: number): Promise<{ items: Array<{ row: UncollectedTaxes; sale: SalesDocument }>; next: string | null }> {
    const ids = await this.backend.transaction(scope, (tx) => this.backend.candidates(tx, scope, { after, limit }));
    const items: Array<{ row: UncollectedTaxes; sale: SalesDocument }> = [];
    for (const saleId of ids) {
      const sale = await this.backend.sale(scope, saleId);
      if (!sale) continue;
      // IPI e ICMS-ST somam por cima nos dois modos; "inclui" é o que a venda de antes combinou.
      const { taxesOnTopCents } = await this.price.price(scope, sale, 'inclui');
      if (taxesOnTopCents === null || taxesOnTopCents <= 0) continue;
      const chargedCents = sale.totals.totalCents;
      items.push({ sale, row: { saleId, number: sale.number, issueDate: sale.issueDate, customerName: await this.backend.customerName(scope, sale.partyId) ?? 'Cliente removido',
        chargedCents, noteCents: sumCents([chargedCents, taxesOnTopCents]), differenceCents: taxesOnTopCents,
        receivedCents: await this.backend.receivedCents(scope, saleId), noteIssued: await this.backend.noteIssued(scope, saleId) } });
    }
    return { items, next: ids.length === limit ? ids.at(-1)! : null };
  }
}

function hashOf(scope: SalesScope, after: string | null, items: readonly UncollectedTaxes[]): string {
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, after, items.map((item) => [item.saleId, item.chargedCents, item.differenceCents])])).digest('hex');
}

export function postgresUncollectedTaxesBackend(database: DatabaseService, store: SalesStore<DatabaseTransaction>,
  receivables: Pick<LedgerReceivablesAdapter<DatabaseTransaction>, 'createTaxSupplement' | 'statusForSale'>): UncollectedTaxesBackend<DatabaseTransaction> {
  /**
   * Confirmada antes da Reforma, com produto, sem imposto por fora no total e sem o título da diferença. A venda do caixa é cobrada
   * pelo caixa; a que só nasceu de um orçamento dele é de Vendas.
   */
  const eligible = (scope: SalesScope) => sql`s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.kind = 'venda' AND s.status = 'confirmada' AND s.deleted_at IS NULL
    AND NOT s.is_demo AND ${notPosMirror('s')} AND s.taxes_on_top_cents = 0 AND s.issue_date < ${productionReleaseGates.startsOn}::date
    AND NOT EXISTS (SELECT 1 FROM public.fin_documents AS d WHERE d.tenant_id = s.tenant_id AND d.company_id = s.company_id AND d.idempotency_key = ${saleTaxesKey('')} || s.id::text)`;
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    async candidates(tx, scope, page) {
      const result = await tx.execute(sql`SELECT s.id::text AS id FROM public.sales_documents AS s
        WHERE ${eligible(scope)}
          AND EXISTS (SELECT 1 FROM public.sales_document_items AS i JOIN public.catalog_items AS c ON c.tenant_id = i.tenant_id AND c.company_id = i.company_id AND c.id = i.item_id
                       WHERE i.tenant_id = s.tenant_id AND i.company_id = s.company_id AND i.document_id = s.id AND c.type = 'produto')
          AND (${page.after}::uuid IS NULL OR (s.issue_date, s.id) > (SELECT a.issue_date, a.id FROM public.sales_documents AS a
                WHERE a.tenant_id = s.tenant_id AND a.company_id = s.company_id AND a.id = ${page.after}::uuid))
        ORDER BY s.issue_date, s.id LIMIT ${page.limit}`);
      return (result.rows as Array<{ id: string }>).map((row) => row.id);
    },
    async lockCandidate(tx, scope, saleId) {
      // A trava da linha põe em fila o cancelamento da venda, a emissão da nota e outra cobrança igual. A conferência vem num comando à parte:
      // no mesmo, quem esperou a trava decidiria com o que leu antes de esperar.
      await tx.execute(sql`SELECT 1 FROM public.sales_documents
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${saleId}::uuid FOR UPDATE`);
      const result = await tx.execute(sql`SELECT 1 FROM public.sales_documents AS s WHERE ${eligible(scope)} AND s.id = ${saleId}::uuid`);
      return result.rows.length === 1;
    },
    sale: (scope, saleId) => store.repository.get(scope, saleId),
    async customerName(scope, partyId) {
      const result = await database.withTenantScope(scope, (tx) => tx.execute(sql`SELECT name FROM public.parties
        WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${partyId}::uuid AND deleted_at IS NULL`));
      return (result.rows[0] as { name: string } | undefined)?.name ?? null;
    },
    noteIssued: async (scope, saleId) => ((await store.fiscal?.documentsForSale(scope, saleId)) ?? []).some((note) => note.status === 'autorizada'),
    receivedCents: async (scope, saleId) => sumCents((await receivables.statusForSale(scope, saleId)).map((row) => row.paidCents)),
    charge: (tx, input) => receivables.createTaxSupplement(tx, input),
  };
}
