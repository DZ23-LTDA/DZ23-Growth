import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { dateOfInstant } from '../../accounting-events/fiscal.events.js';
import { postgresEstablishmentTimeZones } from '../../accounting-events/index.js';
import { financialEffectEnvironments } from '../issuance/financial-effects.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { FinanceScope } from '../../finance/ledger/ledger.types.js';
import type { FinanceReturnCancellationService, ReturnCancellationTotals } from '../../finance/returns/return-cancellation.service.js';

/**
 * R27 DIN-1 (PEND-216 e PEND-162): notas de devolução canceladas que ainda pesam no financeiro — as canceladas antes de o cancelamento
 * desfazer o efeito sozinho, e aquelas em que algo só ficou possível depois (o pagamento do crédito foi estornado, a parcela saiu do lote).
 * A pessoa vê a prévia, nota a nota, e confirma aquela prévia. Nunca roda sozinha.
 */
export type CancelledReturnNote = { fiscalDocumentId: string; originalDocumentId: string; number: string | null; series: string | null; documentCents: number;
  /** O dia do cancelamento no fuso do estabelecimento; `null` = a nota não guardou (vale o dia do acerto). */
  cancelledOn: string | null };
export type CancelledReturn = CancelledReturnNote & { totals: ReturnCancellationTotals };
export type CancelledReturnsPreview = { items: CancelledReturn[]; totals: ReturnCancellationTotals; /** Há mais notas além destas: confirme e abra de novo. */ more: boolean; previewHash: string };

export interface CancelledReturnsBackend<Tx = unknown> {
  readonly cancellations: Pick<FinanceReturnCancellationService<Tx>, 'plan' | 'undoReturn' | 'lock'>;
  /**
   * Notas de devolução canceladas, com efeito financeiro no ambiente delas e algo que ainda possa ser desfeito, da mais antiga para a mais nova.
   * Uma página por vez: `after` = a última nota já lida.
   */
  notes(tx: Tx, scope: FinanceScope, page: { after: string | null; limit: number }): Promise<CancelledReturnNote[]>;
  transaction<T>(scope: FinanceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export type CancelledReturnsContext = { scope: FinanceScope; actorId: string; audit(event: AuditEvent, transaction: DatabaseTransaction | undefined): Promise<void> };

export class CancelledReturnsChangedError extends Error {
  readonly expose = true;
  readonly statusCode = 409;
  readonly code = 'FINANCE_CANCELLED_RETURNS_CHANGED';

  constructor() {
    super('Os títulos ou as notas mudaram depois da prévia. Confira a prévia de novo antes de confirmar.');
    this.name = 'CancelledReturnsChangedError';
  }
}

/** Notas por vez: cabe numa transação só, sem segurar os títulos por muito tempo. */
export const CANCELLED_RETURNS_BATCH = 100;

const TOTAL_KEYS = ['reversedCents', 'cancelledCreditCents', 'usedCreditCents', 'blockedCents'] as const;
const emptyTotals = (): ReturnCancellationTotals => ({ reversedCents: 0, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 });
const sumTotals = (rows: readonly ReturnCancellationTotals[]) => rows.reduce((sum, row) => {
  for (const key of TOTAL_KEYS) sum[key] += row[key];
  return sum;
}, emptyTotals());

export class CancelledReturnsService<Tx = unknown> {
  constructor(private readonly backend: CancelledReturnsBackend<Tx>) {}

  preview(scope: FinanceScope): Promise<CancelledReturnsPreview> {
    return this.backend.transaction(scope, (tx) => this.previewIn(tx, scope));
  }

  /** Desfaz o que a prévia mostrou, numa transação. Mudou no meio → 409 e nada é gravado. */
  fix(context: CancelledReturnsContext, previewHash: string): Promise<{ notes: number; totals: ReturnCancellationTotals }> {
    const { scope } = context;
    return this.backend.transaction(scope, async (tx) => {
      const seen = await this.previewIn(tx, scope);
      if (seen.items.length === 0 || seen.previewHash !== previewHash) throw new CancelledReturnsChangedError();
      await this.backend.cancellations.lock(tx, scope, seen.items.map((item) => item.fiscalDocumentId));
      // Confere de novo com os títulos travados: quem estava pagando ou acertando ao mesmo tempo já terminou.
      const { items } = await this.previewIn(tx, scope);
      if (hashOf(scope, items) !== previewHash) throw new CancelledReturnsChangedError();
      const done: ReturnCancellationTotals[] = [];
      for (const item of items) {
        done.push(await this.backend.cancellations.undoReturn(tx, scope, { fiscalDocumentId: item.fiscalDocumentId, originalDocumentId: item.originalDocumentId, cancelledBy: context.actorId,
          ...(item.cancelledOn === null ? {} : { happenedOn: item.cancelledOn }) }));
      }
      const totals = sumTotals(done);
      await context.audit({ action: 'finance.cancelled_returns.fix', resource: 'fin_settlements', summary: `Acerto de ${items.length} nota(s) de devolução cancelada(s)`,
        after: { notes: items.map((item) => item.fiscalDocumentId), ...totals }, scope: { tenantId: scope.tenantId, companyId: scope.companyId } }, this.backend.auditTransaction(tx));
      return { notes: items.length, totals };
    });
  }

  private async previewIn(tx: Tx, scope: FinanceScope): Promise<CancelledReturnsPreview> {
    const items: CancelledReturn[] = [];
    let more = false;
    let after: string | null = null;
    do {
      const page: CancelledReturnNote[] = await this.backend.notes(tx, scope, { after, limit: CANCELLED_RETURNS_BATCH });
      after = page.length === CANCELLED_RETURNS_BATCH ? page.at(-1)!.fiscalDocumentId : null;
      for (const note of page) {
        const totals = await this.backend.cancellations.plan(tx, scope, note.fiscalDocumentId);
        if (TOTAL_KEYS.every((key) => totals[key] === 0)) continue;
        if (items.length === CANCELLED_RETURNS_BATCH) { more = true; break; }
        items.push({ ...note, totals });
      }
    } while (after !== null && !more);
    return { items, totals: sumTotals(items.map((item) => item.totals)), more, previewHash: hashOf(scope, items) };
  }
}

function hashOf(scope: FinanceScope, items: readonly CancelledReturn[]): string {
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.companyId, items.map((item) => [item.fiscalDocumentId, item.cancelledOn, ...TOTAL_KEYS.map((key) => item.totals[key])])])).digest('hex');
}

type NoteRow = { id: string; original_id: string; number: string | null; series: string | null; document_cents: string | number; establishment_id: string; cancelled_at: Date | string | null };

export function postgresCancelledReturnsBackend(database: DatabaseService, cancellations: CancelledReturnsBackend<DatabaseTransaction>['cancellations']): CancelledReturnsBackend<DatabaseTransaction> {
  return {
    cancellations,
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
    async notes(tx, scope, page) {
      const environments = sql.join(financialEffectEnvironments().map((environment) => sql`${environment}`), sql`, `);
      const result = await tx.execute(sql`
        SELECT f.id::text AS id, f.referenced_document_id::text AS original_id, f.number, f.series, f.document_cents, f.establishment_id::text AS establishment_id, f.cancelled_at
          FROM public.fiscal_documents AS f
         WHERE f.tenant_id = ${scope.tenantId}::uuid AND f.company_id = ${scope.companyId}::uuid AND f.model_version = 2 AND f.purpose = 'devolucao'
           AND f.canonical_status = 'cancelada' AND f.referenced_document_id IS NOT NULL AND f.environment IN (${environments})
           AND (EXISTS (SELECT 1 FROM public.fin_documents AS d WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.origin = 'nota_fiscal'
                          AND d.direction = 'pagar' AND d.origin_ref = f.id::text AND d.status <> 'cancelado'
                          AND EXISTS (SELECT 1 FROM public.fin_installments AS i WHERE i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
                            AND (i.status IN ('aberta', 'parcial', 'renegociada')
                              OR EXISTS (SELECT 1 FROM public.fin_settlements AS p WHERE p.tenant_id = i.tenant_id AND p.company_id = i.company_id AND p.installment_id = i.id
                                   AND p.kind = 'baixa' AND p.source NOT IN ('devolucao', 'renegociacao')
                                   AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS v WHERE v.tenant_id = p.tenant_id AND v.company_id = p.company_id AND v.reversal_of = p.id)
                                   AND NOT EXISTS (SELECT 1 FROM public.fin_late_facts AS l WHERE l.tenant_id = p.tenant_id AND l.company_id = p.company_id
                                     AND l.kind = 'credito_usado' AND l.subject_kind = 'baixa' AND l.subject_id = p.id)))))
             OR EXISTS (SELECT 1 FROM public.fin_settlements AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.source = 'devolucao'
                          AND s.source_ref = f.id::text AND s.kind = 'baixa'
                          AND NOT EXISTS (SELECT 1 FROM public.fin_settlements AS u WHERE u.tenant_id = s.tenant_id AND u.company_id = s.company_id AND u.reversal_of = s.id)))
           AND (${page.after}::uuid IS NULL OR (COALESCE(f.cancelled_at, '-infinity'), f.id) > (SELECT COALESCE(a.cancelled_at, '-infinity'), a.id FROM public.fiscal_documents AS a
                 WHERE a.tenant_id = f.tenant_id AND a.company_id = f.company_id AND a.id = ${page.after}::uuid))
         ORDER BY COALESCE(f.cancelled_at, '-infinity'), f.id LIMIT ${page.limit}`);
      const zones = new Map<string, string>();
      const notes: CancelledReturnNote[] = [];
      for (const row of result.rows as NoteRow[]) {
        let cancelledOn: string | null = null;
        if (row.cancelled_at !== null) {
          const zone = zones.get(row.establishment_id) ?? await postgresEstablishmentTimeZones.of(tx, scope, row.establishment_id);
          zones.set(row.establishment_id, zone);
          cancelledOn = dateOfInstant(new Date(row.cancelled_at).toISOString(), zone, 'Registro do cancelamento');
        }
        notes.push({ fiscalDocumentId: row.id, originalDocumentId: row.original_id, number: row.number, series: row.series, documentCents: Number(row.document_cents), cancelledOn });
      }
      return notes;
    },
  };
}
