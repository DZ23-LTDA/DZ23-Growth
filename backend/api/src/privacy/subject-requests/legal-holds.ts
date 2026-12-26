import { legalHoldNotice } from './subject-requests.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { EraseSuspension, HoldSummary, LegalHold, PrivacySubjectsStore, SubjectRequest, SubjectScope } from './subject-requests.types.js';

/** O que a conferência usa do armazenamento do titular. */
export type LegalHoldStore<Tx> = Pick<PrivacySubjectsStore<Tx>, 'openLegalHolds' | 'getLegalHold' | 'suspensionOf' | 'suspendErase' | 'resumeSuspended'>;

/**
 * Os processos que seguram o pedido agora: os abertos da pessoa, os de outra pessoa que o apagamento alcança (`others`) e os que já o seguravam e continuam abertos, menos os citados na
 * decisão de seguir.
 */
export async function holdsInForce<Tx>(store: Pick<LegalHoldStore<Tx>, 'openLegalHolds' | 'getLegalHold'>, tx: Tx, input: {
  scope: SubjectScope;
  partyId: string;
  suspension: EraseSuspension | null;
  others?: readonly string[];
  records?: ReadonlyArray<{ source: string; sourceId: string }>;
}): Promise<LegalHold[]> {
  const open = await store.openLegalHolds(tx, input.scope, input.partyId, input.records);
  for (const other of input.others ?? []) for (const hold of await store.openLegalHolds(tx, input.scope, other)) if (!open.some(({ id }) => id === hold.id)) open.push(hold);
  for (const id of input.suspension?.holdIds ?? []) {
    if (open.some((hold) => hold.id === id)) continue;
    const hold = await store.getLegalHold(tx, input.scope, id);
    if (hold !== null && hold.releasedAt === null) open.push(hold);
  }
  return open.filter((hold) => !input.suspension?.decidedHolds.includes(hold.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * R-SEG-19: o apagamento do pedido tem de esperar? Conferido no começo e antes de cada etapa que não tem volta. Processo aberto da
 * pessoa que não foi citado na decisão de seguir faz esperar. Grava a espera e a retomada, com a trilha, só quando mudam.
 */
export async function eraseMustWait<Tx>(store: LegalHoldStore<Tx>, tx: Tx, input: {
  scope: SubjectScope;
  request: Pick<SubjectRequest, 'id' | 'protocol'>;
  partyId: string;
  others?: readonly string[];
  actorId: string;
  records?: ReadonlyArray<{ source: string; sourceId: string }>;
  audit: (event: AuditEvent) => Promise<void>;
}): Promise<boolean> {
  const { scope, request, partyId } = input;
  const suspension = await store.suspensionOf(tx, scope, request.id);
  const blocking = await holdsInForce(store, tx, { scope, partyId, suspension, others: input.others ?? [], ...(input.records ? { records: input.records } : {}) });
  const waiting = suspension !== null && suspension.resumedAt === null;
  if (blocking.length === 0) {
    if (waiting) {
      await store.resumeSuspended(tx, scope, request.id);
      await input.audit({ action: 'privacy.subject.hold_ended', resource: 'privacy_requests', recordId: request.id, summary: `Apagamento do pedido ${request.protocol} retomado: nenhum processo o segura mais`, scope });
    }
    return false;
  }
  const { reasons, holdIds } = waitingFor(blocking);
  if (!waiting || holdIds.join() !== suspension.holdIds.join()) await store.suspendErase(tx, scope, { requestId: request.id, partyId, reasons, holdIds, actorId: input.actorId });
  if (!waiting) {
    await input.audit({
      action: 'privacy.subject.hold_started', resource: 'privacy_requests', recordId: request.id,
      summary: `Apagamento do pedido ${request.protocol} aguardando: há processo aberto ligado à pessoa`, after: { motivos: reasons }, scope,
    });
  }
  return true;
}

/** Os processos como a espera os grava. */
export function waitingFor(holds: readonly HoldSummary[]): { reasons: LegalHold['reason'][]; holdIds: string[] } {
  return { reasons: [...new Set(holds.map((hold) => hold.reason))].sort(), holdIds: holds.map((hold) => hold.id).sort() };
}

export function holdSummary({ id, reason, reference, createdAt }: HoldSummary): HoldSummary {
  return { id, reason, reference, createdAt };
}

/** A espera como a tela e a API mostram. */
export function legalHoldView(protocol: string, since: string, holds: readonly HoldSummary[]): NonNullable<SubjectRequest['legalHold']> {
  return { since, notice: legalHoldNotice(protocol), reasons: waitingFor(holds).reasons, holds: holds.map(holdSummary) };
}

/** A mesma espera para quem só acompanha os pedidos: sem dizer por qual processo. */
export function withoutHoldDetails<T extends Pick<SubjectRequest, 'legalHold'>>(request: T): T {
  return request.legalHold ? { ...request, legalHold: { since: request.legalHold.since, notice: request.legalHold.notice } } : request;
}
