import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { ESTABLISHMENT_ERROR_CODES, EstablishmentService, establishmentErrorStatus, postgresEstablishmentBackend } from '../establishments/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { semFiltros, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { EstablishmentActorContext, EstablishmentBackend, EstablishmentScope } from '../establishments/index.js';

/**
 * F4-A3: API dos estabelecimentos (matriz e filiais), ADR-0005.
 *
 *   GET   /api/establishments        configurações fiscais: ver      lista da empresa da sessão (matriz primeiro)
 *   GET   /api/establishments/:id    configurações fiscais: ver      outra empresa → 404
 *   POST  /api/establishments        configurações fiscais: editar   idempotente (idempotencyKey 16–128)
 *   PATCH /api/establishments/:id    configurações fiscais: editar   CNPJ trava depois da 1ª nota (409)
 *
 * Ordem (padrão de rota da F2/F3): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` → perfil
 * (403 ACCESS_*) — tudo no `preValidation`, antes de ler o corpo — → zod (400) → serviço numa transação da empresa com a
 * trilha na mesma transação → `successResponse`.
 *
 * Inventário de acesso: fragmento `f4-estabelecimentos`. Junção: `app.ts` chama `registerEstablishmentRoutes(app)`
 * depois de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type EstablishmentPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryEstablishmentBackend()`. */
  backend?: EstablishmentBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
};

type Session = { scope: EstablishmentScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do cadastro voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const TEXT = z.string().max(300);
const idParams = z.object({ id: UUID }).strict();
const address = z.object({
  street: TEXT,
  number: z.string().max(60),
  district: TEXT,
  postalCode: z.string().max(20),
  complement: TEXT.nullable().optional(),
}).strict();
const editable = {
  name: TEXT,
  cnpj: z.string().max(32),
  stateRegistration: z.string().max(40).nullable(),
  stateRegistrationUf: z.string().max(4).nullable(),
  municipalRegistration: z.string().max(60).nullable(),
  cityIbge: z.string().max(10),
  uf: z.string().max(4),
  address,
  timeZone: z.string().max(80),
};
const createBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  name: editable.name,
  cnpj: editable.cnpj,
  isHeadOffice: z.boolean().optional(),
  stateRegistration: editable.stateRegistration.optional(),
  stateRegistrationUf: editable.stateRegistrationUf.optional(),
  municipalRegistration: editable.municipalRegistration.optional(),
  cityIbge: editable.cityIbge,
  uf: editable.uf,
  address: editable.address,
  timeZone: editable.timeZone.optional(),
}).strict();
const updateBody = z.object({
  name: editable.name.optional(),
  cnpj: editable.cnpj.optional(),
  stateRegistration: editable.stateRegistration.optional(),
  stateRegistrationUf: editable.stateRegistrationUf.optional(),
  municipalRegistration: editable.municipalRegistration.optional(),
  cityIbge: editable.cityIbge.optional(),
  uf: editable.uf.optional(),
  address: editable.address.optional(),
  timeZone: editable.timeZone.optional(),
  active: z.boolean().optional(),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * Documentação OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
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
        properties: {
          code: { type: 'string', enum: [...codes] },
          message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => ESTABLISHMENT_ERROR_CODES.filter((code) => establishmentErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR', ...codesWith(400)], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Estabelecimento não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito com o que já está gravado (matriz única, CNPJ repetido ou travado, chave reusada)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do cadastro (CNPJ, raiz da filial, IE da UF, município da UF, CEP, fuso)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };
const write = { 200: ok('Registro gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Registro criado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Fiscal'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  list: { tags, security, summary: 'Lista os estabelecimentos (matriz e filiais) da empresa', description: 'Exige configurações fiscais: ver.', response: read },
  get: { tags, security, params, summary: 'Estabelecimento', description: 'Exige configurações fiscais: ver. `missingFiscalData` lista o que falta para emitir.', response: read },
  create: {
    tags, security, summary: 'Cadastra estabelecimento (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), name, cnpj (alfanumérico aceito), isHeadOffice?, stateRegistration? ("ISENTO" aceito), stateRegistrationUf?, '
      + 'municipalRegistration?, cityIbge (IBGE, 7 dígitos), uf, address { street, number, district, postalCode, complement? }, timeZone? (padrão: o da empresa) }. '
      + 'A primeira unidade é a matriz; uma só matriz; filial com a mesma raiz de CNPJ da matriz. Exige configurações fiscais: editar.',
    response: write,
  },
  update: {
    tags, security, params, summary: 'Altera estabelecimento',
    description: 'CNPJ trava depois da primeira nota do estabelecimento (409 ESTABLISHMENT_CNPJ_LOCKED); matriz não desativa; indicação de matriz não muda. '
      + 'Exige configurações fiscais: editar.',
    response: write,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

/** Barreiras antes do corpo: sessão → empresa → RBAC → perfil. */
const accessFirst = (action: Extract<AccessAction, 'view' | 'edit'>) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireCompanyWideAccess(request, { resource: 'fiscal_setup', action }); // FIX-O9: configuração não tem dono
};

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerEstablishmentRoutes(app: FastifyInstance, dependencies: EstablishmentPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresEstablishmentBackend(app.database) as EstablishmentBackend<unknown>);
  const service = new EstablishmentService(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): EstablishmentActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;

  app.get('/api/establishments', { schema: { ...schemas.list, ...semFiltros() }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ items: await service.list(session.scope) }, request.id);
  });

  app.get('/api/establishments/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse({ establishment: await service.get(session.scope, idOf(request)) }, request.id);
  });

  app.post('/api/establishments', { schema: schemas.create, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = createBody.parse(request.body);
    const result = await service.createWithReplay(contextOf(request, session), exact(body), idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ establishment: result.establishment }, request.id));
  });

  app.patch('/api/establishments/:id', { schema: schemas.update, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = updateBody.parse(request.body ?? {});
    return successResponse({ establishment: await service.update(contextOf(request, session), id, exact(body)) }, request.id);
  });
}

/** Opcional exato: tira as chaves `undefined` (o domínio distingue ausente de `null`). */
function exact<T extends Record<string, unknown>>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };
}
