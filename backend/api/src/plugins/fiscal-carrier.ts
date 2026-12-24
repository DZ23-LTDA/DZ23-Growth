import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import {
  CARRIER_SETTINGS_ERROR_CODES,
  CarrierSettingsService,
  carrierSettingsErrorStatus,
  liveOpenNotasRntrc,
  postgresCarrierSettingsStore,
} from '../fiscal/transport/carrier-settings.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { EmitterDeclaration } from '../fiscal/providers/capability-error-code.js';
import type { CarrierScope, CarrierSettingsStore, CarrierSettingsView } from '../fiscal/transport/carrier-settings.js';

/**
 * FIX-O9 (item 10): RNTRC do transportador por estabelecimento (`fiscal/transport/carrier-settings.ts`).
 *
 *   GET /api/fiscal/v2/carrier-settings/:establishmentId   fiscal_setup: ver      { settings }
 *   PUT /api/fiscal/v2/carrier-settings/:establishmentId   fiscal_setup: editar   { rntrc: '12345678' | null } → { settings, changed }
 *
 * Ordem (padrão F2/F3/F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*; "só os seus" → ACCESS_OWN_ONLY, a
 * configuração é da empresa inteira) no `preValidation`, antes do corpo → zod estrito (400) → serviço com a trilha
 * `fiscal_setup.carrier.rntrc` na mesma transação. Inventário: fragmento `f4-transportador`.
 */
export type FiscalCarrierPluginDependencies = {
  /** Padrão: Postgres (`transport_carrier_settings`). App de teste: `inMemoryCarrierSettingsStore()`. */
  store?: CarrierSettingsStore<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, gravar é recusado (503). */
  audit?: AuditSink;
  /** Nome de exibição de quem mudou (nunca e-mail). Padrão: perfis dos usuários. */
  actorNames?: FiscalActorNameResolver;
  /** FIX-O15: o open_notas_br declara o RNTRC no cofre (sim/não)? Padrão: as capacidades do emissor pelo roteador. */
  emitterRntrc?: (scope: CarrierScope, establishmentId: string) => Promise<EmitterDeclaration>;
};

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const params = z.object({ establishmentId: UUID }).strict();
// O formato (8 dígitos) é do serviço (422 com a explicação); aqui só o tipo.
const putBody = z.object({ rntrc: z.string().max(20).nullable() }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => CARRIER_SETTINGS_ERROR_CODES.filter((code) => carrierSettingsErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido fora do formato');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED; ACCESS_OWN_ONLY para "só os seus": a configuração é da empresa inteira)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento não encontrado nesta empresa');
const E422 = errorEnvelope(422, codesWith(422), 'RNTRC fora do formato TRNTRC (8 dígitos)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const paramsSchema = { type: 'object', properties: { establishmentId: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  get: {
    tags, security, params: paramsSchema, summary: 'RNTRC do transportador do estabelecimento',
    description: 'Devolve { settings: { establishmentId, rntrc (8 dígitos ou null), rntrcConfiguredAtEmitter, rntrcEmitterUnavailable, updatedAt, '
      + 'updatedByName } }. A emissão pela Focus usa este RNTRC (sem ele, o da conexão da Focus). rntrcConfiguredAtEmitter = o emissor do CT-e '
      + 'deste estabelecimento (open_notas_br) declara agora, nas capacidades dele, ter o RNTRC no cofre (só sim/não). rntrcEmitterUnavailable = '
      + 'não foi possível perguntar a esse emissor agora (fora do ar ou conexão recusada): a situação não é "não", é "não foi possível confirmar". '
      + 'Exige configurações fiscais: ver.',
    response: { 200: ok('{ settings }'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  put: {
    tags, security, params: paramsSchema, summary: 'Grava (ou limpa) o RNTRC do transportador do estabelecimento',
    description: 'Corpo { rntrc: 8 dígitos (TRNTRC, registro da ANTT) | null }. O mesmo valor de novo não grava (changed: false). Trilha '
      + 'fiscal_setup.carrier.rntrc com antes e depois. Exige configurações fiscais: editar.',
    response: { 200: ok('{ settings, changed }'), 400: E400, 401: E401, 403: E403, 404: E404, 422: E422, 503: E503 },
  },
} as const;

type Session = { scope: CarrierScope; actorId: string };

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const accessFirst = (action: Extract<AccessAction, 'view' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action });
};

export async function registerFiscalCarrierRoutes(app: FastifyInstance, dependencies: FiscalCarrierPluginDependencies = {}): Promise<void> {
  // FIX-O15 (R-F4-31): "o emissor tem o RNTRC no cofre" é o que o open_notas_br declara agora (capacidades, ONB-T29), lido
  // depois da transação; sem o conjunto de emissores montado (app de teste), "não". A coluna rntrc_configured não é lida.
  const emitterRntrc = dependencies.emitterRntrc ?? (app.hasDecorator('fiscalProviders')
    ? (() => {
      const read = liveOpenNotasRntrc(app.fiscalProviders.router, { warn: (payload) => app.log.warn(payload, 'fiscal.capacidades.rntrc_indisponivel') });
      // FIX-O16 (item 3): a tela mostra a situação do emissor do CT-e do estabelecimento (o texto da tela e da rota dizem isso).
      return (scope: CarrierScope, establishmentId: string) => read(scope, establishmentId, 'cte');
    })()
    : undefined);
  const service = new CarrierSettingsService(dependencies.store ?? (postgresCarrierSettingsStore(app.database) as CarrierSettingsStore<unknown>),
    emitterRntrc ? { emitterRntrc } : {});
  const sink = dependencies.audit ?? auditSinkOf(app);
  const actorNames: FiscalActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const withName = async (settings: CarrierSettingsView) => {
    const nameOf = await fiscalActorNames(actorNames, settings.updatedBy ? [{ actorId: settings.updatedBy }] : []);
    const { updatedBy, ...view } = settings;
    return { ...view, updatedByName: updatedBy ? nameOf({ actorId: updatedBy }) : null };
  };

  app.get('/api/fiscal/v2/carrier-settings/:establishmentId', { schema: { ...schemas.get, ...documentParams(params) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { establishmentId } = params.parse(request.params ?? {});
    return successResponse({ settings: await withName(await service.view(session.scope, establishmentId)) }, request.id);
  });

  app.put('/api/fiscal/v2/carrier-settings/:establishmentId', { schema: schemas.put, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { establishmentId } = params.parse(request.params ?? {});
    const body = putBody.parse(request.body ?? {});
    const hook = auditHook(request, sink);
    const result = await service.setRntrc({
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    }, establishmentId, body.rntrc);
    return successResponse({ settings: await withName(result.settings), changed: result.changed }, request.id);
  });
}
