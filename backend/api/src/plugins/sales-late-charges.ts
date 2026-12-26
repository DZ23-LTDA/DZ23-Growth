import { z } from 'zod';

import { AccessDeniedError, accessDeniedMessage, requireAccess, requireCompanyWideAccess } from '../access-control/require-access.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { LateChargesReader } from '../fiscal/readiness/late-charges.reader.js';

/**
 * R27-B6 (D5): GET /api/sales/late-charges?from=&to=&offset=, só leitura. Soma a empresa inteira: exige relatórios e contas a receber sem "só os
 * seus" e sem restrição de centro de custo ou de conta.
 */
const query = z.object({ from: z.string().date(), to: z.string().date(), offset: z.coerce.number().int().min(0).max(1_000_000).default(0) }).strict()
  .refine((value) => value.from <= value.to, { message: 'A data final não pode ser antes da inicial.', path: ['to'] });

const errorEnvelope = (status: number, codes: readonly string[], description: string) => ({
  description: `${status}: ${description}`, type: 'object', required: ['success', 'error'],
  properties: { success: { type: 'boolean', enum: [false] }, data: { nullable: true }, requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' },
    error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } } },
} as const);
const day = { type: 'string', format: 'date' } as const;
const schema = {
  tags: ['sales'], security: [{ bearerAuth: [] }], summary: 'Juros e multas recebidos em vendas com CBS e IBS (para o contador; só leitura)',
  description: 'Acréscimo sujeito a CBS e IBS, sem nota de débito emitida. Em centavos, pelo dia do recebimento; estorno aparece negativo. count e totalCents são do período inteiro; 100 linhas por vez: com next, peça de novo com offset=next. Exige relatórios: ver e contas a receber: ver, da empresa inteira.',
  querystring: { type: 'object', required: ['from', 'to'], properties: { from: { ...day, description: 'Primeiro dia' }, to: { ...day, description: 'Último dia' }, offset: { type: 'integer', minimum: 0, description: 'next da página anterior' } } },
  response: {
    200: { description: 'items, count, totalCents e next', type: 'object', additionalProperties: true },
    400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Período inválido'), 401: errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão'),
    403: errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'ACCESS_SCOPE_DENIED', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação'),
  },
} as const;

function scopeOf(request: FastifyRequest) {
  requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  return scope;
}
async function wholeCompanyFirst(request: FastifyRequest): Promise<void> {
  scopeOf(request);
  await requireAccess(request, { resource: 'reports', action: 'view' });
  const target = { resource: 'finance_receivables', action: 'view' } as const;
  const access = await requireCompanyWideAccess(request, target);
  if (!access.isOwner && (access.scopes?.costCenterIds !== 'all' || access.scopes.bankAccountIds !== 'all')) throw new AccessDeniedError('ACCESS_SCOPE_DENIED', accessDeniedMessage('ACCESS_SCOPE_DENIED', target));
}

/** Sem banco (app de teste em memória) não há razão para ler. */
export function registerLateChargesRoute(app: FastifyInstance, read: LateChargesReader | null): void {
  app.get('/api/sales/late-charges', { schema, attachValidation: true, preValidation: wholeCompanyFirst }, async (request) => {
    const input = query.parse(request.query ?? {});
    return successResponse(read ? await read(scopeOf(request), input) : { items: [], count: 0, totalCents: 0, next: null }, request.id);
  });
}
