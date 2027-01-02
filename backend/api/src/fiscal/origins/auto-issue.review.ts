/**
 * Conferência da emissão automática: todo recebimento (ou venda confirmada) que o cursor `fiscal` já passou, gravado enquanto uma
 * autorização permanente valia, termina com nota ou com pendência. O que não tem nenhuma das duas vira pendência para a pessoa.
 * NUNCA emite: só lê e grava pendência.
 *
 * Anda por cursor próprio (`fiscal-conferencia`), do começo do log até o cursor `fiscal`, dentro do mesmo limite seguro: o histórico
 * é conferido uma vez, em páginas, e depois só o que é novo. Empresa que nunca teve autorização não é conferida.
 *
 * Não vira pendência: gravado antes da autorização ou depois da revogação; outro gatilho; modelo fora do escopo autorizado; baixa
 * estornada; outra origem (PDV, manual, recorrência); evento ou operação que já tem pendência; venda que a pessoa marcou como sem nota
 * pelo DZ23 (PEND-226); grupo de itens com nota viva ou cancelada (cancelar é decisão da pessoa; nota recusada ou que não saiu não conta).
 */

import { AUTO_ISSUE_PENDING_PREFIX, AUTO_ISSUE_REVIEW_CONSUMER, AUTO_ISSUE_REVIEW_PAGE } from './auto-issue.types.js';

import type { FiscalActorContext, FiscalScope } from '../issuance/fiscal-document.types.js';
import type { AutoIssueOrigin, AutoIssuePort } from './auto-issue.consumer.js';
import type { AutoIssueBackend } from './auto-issue.repository.js';
import type { AutoIssueModel, AutoIssueReviewEvent, StandingApprovalRow } from './auto-issue.types.js';
import type { OriginDocumentType, OriginItemGroup } from './origin.types.js';

export const AUTO_ISSUE_REVIEW_REASON = 'AUTO_ISSUE_REVIEW_NO_DOCUMENT';
const GROUP_LABELS: Readonly<Record<OriginItemGroup, string>> = { produto: 'produtos', servico: 'serviços' };

/** O que falta para o evento: `null` = nada a avisar. */
export type AutoIssueReviewFinding = {
  event: AutoIssueReviewEvent; establishmentId: string; approvalId: string; origin: AutoIssueOrigin | null; salesDocumentId: string | null; message: string;
};

const TRIGGER_OF = { 'finance.settlement.created': 'ao_receber', 'finance.document.created': 'ao_confirmar_venda' } as const;
const isGap = (error: unknown): boolean => {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return error instanceof Error && typeof status === 'number' && status >= 400 && status < 500;
};

/** A autorização da matriz que valia quando o evento foi gravado, com o gatilho dele. */
function approvalFor(approvals: readonly StandingApprovalRow[], event: AutoIssueReviewEvent, headOfficeId: string): StandingApprovalRow | null {
  const at = Date.parse(event.recordedAt);
  const trigger = event.type === 'finance.settlement.reversed' ? null : TRIGGER_OF[event.type];
  return approvals.find((approval) => approval.establishmentId.toLowerCase() === headOfficeId && approval.trigger === trigger
    && Date.parse(approval.approvedAt) <= at && (approval.revokedAt === null || at < Date.parse(approval.revokedAt))) ?? null;
}

export class AutoIssueReview<Tx = unknown> {
  constructor(private readonly deps: { backend: AutoIssueBackend<Tx>; port: AutoIssuePort; pageSize?: number }) {}

  /**
   * Uma página. `upToSeq` = até onde os DOIS valem: o cursor `fiscal` e o limite seguro. `record` grava a pendência; o cursor da
   * conferência só anda depois da página inteira (repetir a página não duplica: a pendência é única por evento).
   */
  async run(ctx: FiscalActorContext, input: { cursor: string; upToSeq: string; approvals: readonly StandingApprovalRow[]; record: (finding: AutoIssueReviewFinding) => Promise<void> }): Promise<void> {
    const { backend, port } = this.deps;
    const scope: FiscalScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const first = input.approvals[0];
    if (!first || BigInt(input.upToSeq) <= BigInt(input.cursor)) return;
    const head = await port.headOffice(scope);
    if (!head) return;
    const limit = this.deps.pageSize ?? AUTO_ISSUE_REVIEW_PAGE;
    const events = await backend.transaction(scope, (tx) => backend.repository.listReviewEvents(tx, scope,
      { afterSeq: input.cursor, upToSeq: input.upToSeq, limit, recordedFrom: first.approvedAt }));
    for (const event of events) {
      if (event.settled) continue;
      const approval = approvalFor(input.approvals, event, head.id.toLowerCase());
      if (!approval) continue;
      const found = await this.missing(ctx, scope, event, approval);
      if (found) await input.record({ event, establishmentId: head.id.toLowerCase(), approvalId: approval.id, ...found });
    }
    const reached = events.length < limit ? input.upToSeq : events[events.length - 1]!.seq;
    await backend.transaction(scope, (tx) => backend.repository.advanceCursor(tx, scope, input.cursor, reached, AUTO_ISSUE_REVIEW_CONSUMER));
  }

  private async missing(ctx: FiscalActorContext, scope: FiscalScope, event: AutoIssueReviewEvent, approval: StandingApprovalRow):
    Promise<Pick<AutoIssueReviewFinding, 'origin' | 'salesDocumentId' | 'message'> | null> {
    const { backend, port } = this.deps;
    if (!event.financeDocumentId) return null;
    const finance = await backend.transaction(scope, (tx) => backend.repository.financeDocument(tx, scope, event.financeDocumentId!));
    if (!finance || (finance.origin !== 'venda' && finance.origin !== 'contrato') || !finance.originRef) return null;
    const what = event.type === 'finance.settlement.created' ? 'este recebimento' : 'esta venda';
    const resolved = await port.resolveOrigin(scope, finance);
    if (resolved === null) return null;
    if ('problem' in resolved) return { origin: null, salesDocumentId: null, message: `${AUTO_ISSUE_PENDING_PREFIX}a conferência encontrou ${what} sem nota e ${resolved.problem}` };
    const { origin, salesDocumentId } = resolved;
    if (await backend.transaction(scope, async (tx) => await backend.repository.hasOriginPending(tx, scope, origin)
      || (salesDocumentId !== null && await backend.repository.saleMarkedWithoutNote(tx, scope, salesDocumentId)))) return null;
    const documents = await port.documents(scope, origin);
    let without = '';
    try {
      const groups = (await port.groups(ctx, origin)).filter((entry) => entry.types.some((type) => (approval.models as readonly string[]).includes(type as AutoIssueModel))
        && !documents.some((document) => entry.types.includes(document.type as OriginDocumentType)));
      if (groups.length === 0) return null;
      without = ` (${groups.map((entry) => GROUP_LABELS[entry.group]).join(' e ')})`;
    } catch (error) {
      // A operação não pôde ser lida por falta de dado: com alguma nota, não há o que avisar; sem nenhuma, a pessoa confere.
      if (!isGap(error)) throw error;
      if (documents.length > 0) return null;
    }
    return { origin, salesDocumentId, message: `${AUTO_ISSUE_PENDING_PREFIX}a conferência encontrou ${what} sem nota${without} e sem aviso anterior. Nada foi emitido agora. `
      + 'Confira a operação e, se a nota ainda for devida, emita à mão.' };
  }
}
