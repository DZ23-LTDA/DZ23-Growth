import { z } from 'zod';

import { requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { MAX_QTY_MILLI } from '../../../shared/src/quantity.js';

import type { FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { PurchaseActorContext, PurchaseScope } from './purchases.types.js';

/**
 * F5-C1: peças comuns das rotas de compras (pedidos, alçada e cotações).
 *
 * Ordem (padrão da F4): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:*` → perfil no recurso (403
 * ACCESS_*) — tudo no `preValidation`, antes do corpo e de qualquer leitura — → zod (400) → serviço numa transação da
 * empresa com a trilha presa à requisição, gravada na mesma transação.
 */
export type PurchasePermission = 'workspace:data:read' | 'workspace:data:write';

export function purchaseSession(request: FastifyRequest, permission: PurchasePermission): { scope: PurchaseScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreira antes do corpo: sessão → empresa → RBAC → perfil (a ação no recurso). */
export function purchaseAccessFirst(resource: AccessResource, action: AccessAction) {
  return async (request: FastifyRequest): Promise<void> => {
    purchaseSession(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAccess(request, { resource, action });
  };
}

/**
 * F5-H2: barreira antes do corpo para dado ou ação da EMPRESA INTEIRA, sem dono por registro (regra de alçada, custo de
 * compra e alertas de custo, entrada pela nota recebida): como `purchaseAccessFirst` e, se toda concessão da ação for "só os
 * seus", 403 ACCESS_OWN_ONLY (falha fechada: não há o que filtrar).
 */
export function purchaseCompanyWideAccessFirst(resource: AccessResource, action: AccessAction) {
  return async (request: FastifyRequest): Promise<void> => {
    purchaseSession(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireCompanyWideAccess(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Contexto da requisição para o serviço; o gravador da trilha fica PRESO a ela (quem, IP, id da requisição). */
export async function purchaseContext(request: FastifyRequest, permission: PurchasePermission, sink: AuditSink | undefined): Promise<PurchaseActorContext> {
  const session = purchaseSession(request, permission);
  const access = await effectiveAccess(request);
  const hook = auditHook(request, sink);
  return {
    ...session,
    access,
    businessUnitIds: [...new Set(request.membershipContext?.allowedBusinessUnitIds ?? [])].sort(),
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

export const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.').transform((value) => value.toLowerCase());
export const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
export const IDEMPOTENCY_KEY = z.string().trim().min(16, 'A chave de envio tem de 16 a 128 caracteres.').max(128, 'A chave de envio tem de 16 a 128 caracteres.');
export const CENTS = z.number().int().min(0).max(99_999_999_999_999);
export const QTY_MILLI = z.number().int().positive().max(MAX_QTY_MILLI);
export const REASON = z.string().trim().min(1, 'Informe o motivo.').max(500);
export const idParams = z.object({ id: UUID }).strict();
export const PAGE = {
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
};

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

export function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object',
        required: ['code', 'message'],
        additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

export const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
export const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
/**
 * 403 por tipo de operação (FIX-F5-O1: antes uma só descrição, com códigos que a operação nunca devolve, era copiada em
 * todas). Leitura: só a ação do perfil (registro alheio "só os seus" é 404, não 403). Escrita sem registro (criar): idem.
 * Escrita num registro: também ACCESS_OWN_ONLY. A aprovação acrescenta a alçada.
 */
const ACCESS_403 = ['ACCESS_ACTION_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'] as const;
export const E403_READ = errorEnvelope(403, ACCESS_403, 'O perfil de acesso não permite ver compras nesta empresa (ACCESS_ACTION_DENIED)');
export const E403_CREATE = errorEnvelope(403, ACCESS_403, 'O perfil de acesso não permite criar (ACCESS_ACTION_DENIED)');
export const E403_RECORD = errorEnvelope(403, [...ACCESS_403, 'ACCESS_OWN_ONLY'],
  'O perfil de acesso não permite a ação (ACCESS_ACTION_DENIED) ou permite só nos registros que a pessoa criou (ACCESS_OWN_ONLY)');
export const E403_APPROVE = errorEnvelope(403, [...ACCESS_403, 'ACCESS_OWN_ONLY', 'PURCHASE_SELF_APPROVAL_FORBIDDEN'],
  'O perfil de acesso não permite aprovar (ACCESS_ACTION_DENIED / ACCESS_OWN_ONLY) ou a alçada pede outra pessoa para aprovar (PURCHASE_SELF_APPROVAL_FORBIDDEN)');
export const E403_SETTINGS = errorEnvelope(403, ACCESS_403, 'O perfil de acesso não permite mudar configurações da empresa (ACCESS_ACTION_DENIED em settings.edit)');
export const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
export const security = [{ bearerAuth: [] }];
export const tags = ['Purchases'];
export const idParamsSchema = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
