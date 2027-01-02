import { decideAccess } from './access-policy.js';
import { AccessDeniedError, accessDeniedMessage, workspaceAccessTarget } from './require-access.js';

import type { FastifyRequest } from 'fastify';
import type { AuditRequest, AuditSink } from '../audit-trail/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../workspace-records/workspace-records.types.js';
import type { AccessDecision, AccessDenialCode, AccessTarget } from './access-policy.js';
import type { AccessAction, AccessResource, EffectiveAccess } from './access.types.js';

/**
 * Regra única da resposta sobre UM registro já lido:
 *
 * - pode agir nele → segue;
 * - pode vê-lo, mas não agir → 403 com o motivo (a pessoa já sabe que ele existe);
 * - não pode vê-lo → o MESMO erro 404 que a rota responde para um registro inexistente, com o mesmo texto.
 *
 * O motivo verdadeiro não vai na resposta: fica preso ao erro (`hiddenRecordReason`) e o tratador de erros o grava na trilha
 * interna. Por isso a fábrica `notFound` é da rota: é a mesma que ela usa quando a leitura não acha nada.
 *
 * Quem não tem a ação em registro nenhum continua recebendo 403 antes de qualquer leitura (`requireAccess`, `accessFirst`).
 */
export type HiddenRecordReason = Readonly<{ code: AccessDenialCode | 'BUSINESS_UNIT_DENIED'; resource: AccessResource; action: AccessAction }>;

const hiddenReasons = new WeakMap<object, HiddenRecordReason>();

/** O 404 da rota, com o motivo verdadeiro preso a ele (fora do corpo, do texto e dos campos do erro). */
export function hiddenRecord<E extends Error>(notFound: E, reason: HiddenRecordReason): E {
  hiddenReasons.set(notFound, reason);
  return notFound;
}

export function hiddenRecordReason(error: unknown): HiddenRecordReason | undefined {
  return typeof error === 'object' && error !== null ? hiddenReasons.get(error) : undefined;
}

/** Confere um registro ligado: se ele fica escondido, a resposta é a do registro PEDIDO inexistente, com o mesmo motivo interno. */
export function sameAsMissing(check: () => void, notFound: () => Error): void {
  try {
    check();
  } catch (error) {
    const reason = hiddenRecordReason(error);
    throw reason ? hiddenRecord(notFound(), reason) : error;
  }
}

export type RecordDecision = {
  /** A decisão da ação pedida, já com o registro. */
  decision: AccessDecision;
  target: Pick<AccessTarget, 'resource' | 'action'>;
  /** A pessoa vê este registro? Só é perguntado quando a ação foi negada. */
  visible: () => boolean;
  /** O erro que a rota responde quando o registro não existe. */
  notFound: () => Error;
};

export function assertRecordDecision({ decision, target, visible, notFound }: RecordDecision): void {
  if (decision.allowed) return;
  const reason = { code: decision.code, resource: target.resource, action: target.action };
  if (target.action !== 'view' && visible()) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, target));
  throw hiddenRecord(notFound(), reason);
}

/** O caso comum: um recurso, um registro. */
export function assertRecordAccess(actorId: string, access: EffectiveAccess, target: RecordTarget, notFound: () => Error): void {
  assertRecordDecision({
    decision: decideAccess(actorId, access, target),
    target,
    visible: () => decideAccess(actorId, access, { ...target, action: 'view' }).allowed,
    notFound,
  });
}

export type RecordTarget = AccessTarget & { record: NonNullable<AccessTarget['record']> };

/** `assertRecordAccess` com o perfil da sessão. */
export async function requireRecordAccess(request: FastifyRequest, target: RecordTarget, notFound: () => Error): Promise<void> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  assertRecordAccess(request.actor?.id ?? '', await service.forRequest(request), target, notFound);
}

/** O mesmo para um registro genérico (`workspace_records`): dono, conta bancária e centro de custo saem do próprio registro. */
export async function requireWorkspaceRecordAccess(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  action: AccessAction,
  record: WorkspaceRecordData,
  notFound: () => Error,
): Promise<void> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  const actorId = request.actor?.id ?? '';
  const access = await service.forRequest(request);
  const target = workspaceAccessTarget(resource, record, action);
  assertRecordDecision({
    decision: decideAccess(actorId, access, target),
    target,
    visible: () => decideAccess(actorId, access, workspaceAccessTarget(resource, record, 'view')).allowed,
    notFound,
  });
}

/** Grava na trilha interna por que o registro foi escondido. Falhar aqui não muda a resposta: o erro vai para o log. */
export async function recordHiddenRecordReason(request: FastifyRequest, sink: AuditSink | undefined, reason: HiddenRecordReason): Promise<void> {
  const params = request.params as Record<string, unknown> | undefined;
  const recordId = Object.values(params ?? {}).filter((value): value is string => typeof value === 'string' && value.length <= 200).at(-1);
  try {
    await sink?.record(request as AuditRequest, {
      action: 'access.record_hidden',
      resource: reason.resource,
      ...(recordId ? { recordId } : {}),
      summary: 'Pedido a um registro fora do alcance do perfil; a resposta foi "não encontrado".',
      after: { motivo: reason.code, acao: reason.action },
    });
  } catch (error) {
    request.log.error({ event: 'hidden_record_reason_not_recorded', reason, errorName: error instanceof Error ? error.name : typeof error }, 'motivo do acesso não gravado na trilha');
  }
}
