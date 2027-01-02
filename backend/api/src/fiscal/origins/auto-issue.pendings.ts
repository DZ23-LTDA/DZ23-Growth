/**
 * F4-H2: pendências da emissão automática — a lista ("Nota não emitida automaticamente: <motivo>"; "estorno: avalie cancelar ou
 * devolver") e a resolução (quem resolveu e o que fez; só de aberta para resolvida, uma vez). Trilha
 * `fiscal.auto_issue.pending_resolve` na mesma transação. Quem pode o quê é da rota (`fiscal` ver / editar).
 */

import { AUTO_ISSUE_WATERMARK_ALERT_MS, AutoIssueError } from './auto-issue.types.js';

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { AutoIssueBackend } from './auto-issue.repository.js';
import type { AutoIssueAuditEvent, AutoIssuePendingRow, AutoIssuePendingStatus } from './auto-issue.types.js';

export type AutoIssuePendingView = Omit<AutoIssuePendingRow, 'dedupeKey' | 'eventSeq'>;

const view = ({ dedupeKey: _key, eventSeq: _seq, ...rest }: AutoIssuePendingRow): AutoIssuePendingView => rest;

export class AutoIssuePendingsService<Tx = unknown> {
  constructor(private readonly backend: AutoIssueBackend<Tx>) {}

  async list(scope: FiscalScope, filter: { status?: AutoIssuePendingStatus; establishmentId?: string; limit?: number }): Promise<AutoIssuePendingView[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = await this.backend.transaction(scope, (tx) => this.backend.repository.listPendings(tx, scope, {
      limit, ...(filter.status ? { status: filter.status } : {}), ...(filter.establishmentId ? { establishmentId: filter.establishmentId } : {}),
    }));
    return rows.map(view);
  }

  /** FIX-O9 (item 8): total com os mesmos filtros da lista (o sino mostra o total, não o tamanho da página). */
  async count(scope: FiscalScope, filter: { status?: AutoIssuePendingStatus; establishmentId?: string }): Promise<number> {
    return this.backend.transaction(scope, (tx) => this.backend.repository.countPendings(tx, scope, {
      ...(filter.status ? { status: filter.status } : {}), ...(filter.establishmentId ? { establishmentId: filter.establishmentId } : {}),
    }));
  }

  /** PEND-287: desde quando a emissão automática está parada (o mesmo prazo do aviso da plataforma); `null` = em dia ou desligada. */
  async delayedSince(scope: FiscalScope, now = new Date()): Promise<string | null> {
    return this.backend.transaction(scope, (tx) => this.backend.repository.delayedSince(tx, scope, new Date(now.getTime() - AUTO_ISSUE_WATERMARK_ALERT_MS)));
  }

  async resolve(ctx: { scope: FiscalScope; actorId: string; audit(event: AutoIssueAuditEvent, tx: unknown): Promise<void> }, id: string, resolution: string):
    Promise<AutoIssuePendingView> {
    return this.backend.transaction(ctx.scope, async (tx) => {
      const current = await this.backend.repository.findPending(tx, ctx.scope, id, { lock: true });
      if (!current) throw new AutoIssueError('AUTO_ISSUE_PENDING_NOT_FOUND');
      if (current.status !== 'aberta') throw new AutoIssueError('AUTO_ISSUE_PENDING_ALREADY_RESOLVED');
      const saved = await this.backend.repository.resolvePending(tx, ctx.scope, current.id, { resolution, resolvedBy: ctx.actorId });
      if (!saved) throw new AutoIssueError('AUTO_ISSUE_PENDING_ALREADY_RESOLVED');
      await ctx.audit({
        action: 'fiscal.auto_issue.pending_resolve', resource: 'fiscal_auto_issue_pendings', recordId: saved.id,
        summary: `Pendência da emissão automática resolvida: ${resolution.slice(0, 200)}`,
        before: { status: 'aberta', reasonCode: current.reasonCode }, after: { status: 'resolvida', resolution },
      }, tx);
      return view(saved);
    });
  }
}
