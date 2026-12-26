import { legalHoldNotice } from './subject-requests.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { LegalHoldReason, PrivacySubjectsStore, SubjectRequest, SubjectScope } from './subject-requests.types.js';

/** O que a conferência usa do armazenamento do titular. */
export type LegalHoldStore<Tx> = Pick<PrivacySubjectsStore<Tx>, 'openLegalHolds' | 'suspensionOf' | 'suspendErase' | 'resumeSuspended'>;

/**
 * R-SEG-19: o apagamento do pedido tem de esperar? Conferido no começo e antes de cada etapa que não tem volta. Processo aberto da
 * pessoa registrado depois da última decisão faz esperar; os que já existiam na decisão, não. Grava a espera e a retomada, com a
 * trilha, só quando mudam.
 */
export async function eraseMustWait<Tx>(store: LegalHoldStore<Tx>, tx: Tx, input: {
  scope: SubjectScope;
  request: Pick<SubjectRequest, 'id' | 'protocol'>;
  partyId: string;
  actorId: string;
  records?: ReadonlyArray<{ source: string; sourceId: string }>;
  audit: (event: AuditEvent) => Promise<void>;
}): Promise<boolean> {
  const { scope, request, partyId } = input;
  const suspension = await store.suspensionOf(tx, scope, request.id);
  const decidedAt = suspension?.decidedAt ?? null;
  const blocking = (await store.openLegalHolds(tx, scope, partyId, input.records)).filter((hold) => decidedAt === null || hold.createdAt > decidedAt);
  const waiting = suspension !== null && suspension.resumedAt === null;
  if (blocking.length === 0) {
    if (waiting) {
      await store.resumeSuspended(tx, scope, request.id);
      await input.audit({ action: 'privacy.subject.hold_ended', resource: 'privacy_requests', recordId: request.id, summary: `Apagamento do pedido ${request.protocol} retomado: nenhum processo o segura mais`, scope });
    }
    return false;
  }
  const reasons = [...new Set(blocking.map((hold) => hold.reason))].sort();
  if (!waiting || reasons.join() !== suspension.reasons.join()) await store.suspendErase(tx, scope, { requestId: request.id, partyId, reasons, actorId: input.actorId });
  if (!waiting) {
    await input.audit({
      action: 'privacy.subject.hold_started', resource: 'privacy_requests', recordId: request.id,
      summary: `Apagamento do pedido ${request.protocol} aguardando: há processo aberto ligado à pessoa`, after: { motivos: reasons }, scope,
    });
  }
  return true;
}

/** A espera como a tela e a API mostram. */
export function legalHoldView(protocol: string, since: string, reasons: LegalHoldReason[]): NonNullable<SubjectRequest['legalHold']> {
  return { since, reasons, notice: legalHoldNotice(protocol) };
}
