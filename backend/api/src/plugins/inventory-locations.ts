import { z } from 'zod';

import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  INVENTORY_LOCATION_ERROR_CODES,
  InventoryLocationError,
  InventoryLocationService,
  inventoryLocationErrorStatus,
  postgresInventoryLocationBackend,
} from '../inventory/locations/index.js';
import { inMemoryInventorySettingsBackend, postgresInventorySettingsBackend } from '../inventory/settings/index.js';
import { requirePermission } from '../security/index.js';
import {
  inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed, isInventoryOwnerRequest,
} from './inventory-route-access.js';
import { registerInventorySettingsRoutes } from './inventory-settings.js';
import { semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { InventoryActorContext, InventoryLocationBackend, InventoryScope } from '../inventory/locations/index.js';
import type { InventorySettingsBackend } from '../inventory/settings/index.js';

/**
 * F5-B1: API dos depósitos do estoque (ADR-0007 §2.7).
 *
 *   GET   /api/inventory/v2/locations       estoque: ver      depósitos da empresa e das unidades do usuário
 *   POST  /api/inventory/v2/locations       estoque: editar   idempotente (idempotencyKey 16–128)
 *   PATCH /api/inventory/v2/locations/:id   estoque: editar   nome, ativo e padrão de venda (unidade e código não mudam)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` → perfil
 * (403 ACCESS_*; depósito não tem dono: "só os seus" falha fechado) — tudo no `preValidation`, antes de ler o corpo — →
 * zod (400) → unidade do usuário (RBAC com a unidade: 403 ao criar; o depósito de unidade fora do acesso some da lista e
 * dá 404 ao alterar, igual ao inexistente) → serviço numa transação da empresa com a trilha na mesma transação.
 *
 * Inventário de acesso: fragmento `f5-depositos`. Junção: `app.ts` chama `registerInventoryLocationRoutes(app)` depois
 * de `registerAccessControl` e de `registerAuditTrailRoutes` (usa `app.access` e `app.auditTrail`).
 */
export type InventoryLocationPluginDependencies = {
  /** Padrão: Postgres (`app.database`, dz23_app no escopo da empresa). App de teste: `inMemoryInventoryLocationBackend()`. */
  backend?: InventoryLocationBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /**
   * FIX-O7 (P-e): configurações do estoque (`GET/PUT /api/inventory/v2/settings`, plugin `inventory-settings.ts`), registradas
   * junto com os depósitos (a mesma página de Configurações → Estoque). Padrão: Postgres; quando o app de teste troca o
   * `backend` dos depósitos pelo de memória sem dizer este, também memória (o app de teste não tem banco).
   */
  settingsBackend?: InventorySettingsBackend<unknown>;
};

type Session = { scope: InventoryScope; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400). Regras do cadastro voltam do serviço como 4xx.
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const idParams = z.object({ id: UUID }).strict();
const createBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  businessUnitId: UUID.nullable(),
  name: z.string().max(300),
  code: z.string().max(60),
  isDefaultForSales: z.boolean().optional(),
}).strict();
const updateBody = z.object({
  name: z.string().max(300).optional(),
  active: z.boolean().optional(),
  isDefaultForSales: z.boolean().optional(),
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

type LocationCode = (typeof INVENTORY_LOCATION_ERROR_CODES)[number];
/** Junção F5 onda 2 (baixo da B1): cada operação documenta SÓ os códigos que ela devolve (antes os de criar e alterar eram iguais). */
const only = (status: number, codes: readonly LocationCode[]): LocationCode[] => {
  for (const code of codes) {
    if (!INVENTORY_LOCATION_ERROR_CODES.includes(code) || inventoryLocationErrorStatus(code) !== status) throw new Error(`código ${code} não é ${status}`);
  }
  return [...codes];
};
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E400_PATCH = errorEnvelope(400, ['VALIDATION_ERROR', ...only(400, ['INVENTORY_LOCATION_PATCH_EMPTY'])], 'Pedido inválido (campo fora do formato, campo desconhecido ou nada para alterar)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E404_UPDATE = errorEnvelope(404, only(404, ['INVENTORY_LOCATION_NOT_FOUND']), 'Depósito não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409_CREATE = errorEnvelope(409, only(409, ['INVENTORY_LOCATION_CODE_DUPLICATE', 'INVENTORY_LOCATION_DEFAULT_EXISTS', 'INVENTORY_LOCATION_IDEMPOTENCY_CONFLICT',
  'INVENTORY_LOCATION_CONCURRENT_UPDATE']), 'Conflito com o que já está gravado (código repetido, padrão de venda da unidade, chave reusada com outro corpo, gravação simultânea)');
const E409_UPDATE = errorEnvelope(409, only(409, ['INVENTORY_LOCATION_DEFAULT_EXISTS', 'INVENTORY_LOCATION_DEFAULT_INACTIVE', 'INVENTORY_LOCATION_HAS_STOCK',
  'INVENTORY_LOCATION_UNIT_LOCKED', 'INVENTORY_LOCATION_KEY_IMMUTABLE', 'INVENTORY_LOCATION_CONCURRENT_UPDATE']),
'Conflito com o que já está gravado (padrão de venda, depósito com saldo, unidade ou código que não mudam, gravação simultânea)');
const E422_CREATE = errorEnvelope(422, only(422, ['INVENTORY_LOCATION_INVALID', 'INVENTORY_LOCATION_BUSINESS_UNIT_NOT_FOUND']), 'Regra do cadastro (nome, código, unidade da empresa)');
const E422_UPDATE = errorEnvelope(422, only(422, ['INVENTORY_LOCATION_INVALID']), 'Regra do cadastro (nome)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');

const read = { 200: ok('Depósitos'), 400: E400, 401: E401, 403: E403 };
const create = { 200: ok('O mesmo depósito de antes, com a mesma chave'), 201: ok('Depósito criado'), 400: E400, 401: E401, 403: E403, 409: E409_CREATE, 422: E422_CREATE, 503: E503 };
const update = { 200: ok('Depósito alterado'), 400: E400_PATCH, 401: E401, 403: E403, 404: E404_UPDATE, 409: E409_UPDATE, 422: E422_UPDATE, 503: E503 };
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;

const schemas = {
  list: {
    tags, security, summary: 'Lista os depósitos da empresa',
    description: 'Exige estoque: ver. Sem unidade primeiro, depois por unidade, código e id; só os depósitos da empresa e das unidades do usuário.',
    response: read,
  },
  create: {
    tags, security, summary: 'Cadastra depósito (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), businessUnitId (UUID da unidade ou null para depósito da empresa), name, code (A–Z, 0–9, "-", "_"; até 40), '
      + 'isDefaultForSales? }. Um padrão de venda por unidade (inclusive sem unidade). Exige estoque: editar e acesso à unidade.',
    response: create,
  },
  update: {
    tags, security, params, summary: 'Altera depósito',
    description: 'Corpo { name?, active?, isDefaultForSales? }. A unidade e o código não mudam; depósito com saldo não desativa (409); o padrão de venda fica '
      + 'sempre ativo. Exige estoque: editar.',
    response: update,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

// FIX-F5-O3b (B4): sessão (`sessionOf`), barreiras antes do corpo (`accessFirst`; depósito não tem dono: "só os seus" falha
// fechado), marca do DONO (vê todas as unidades, FIX-F5-O3 M5) e filtro de unidade (`unitAllowed`) vêm do helper
// compartilhado dos plugins de estoque (`inventory-route-access.ts`).

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryLocationRoutes(app: FastifyInstance, dependencies: InventoryLocationPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresInventoryLocationBackend(app.database) as InventoryLocationBackend<unknown>);
  const service = new InventoryLocationService(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): InventoryActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  app.get('/api/inventory/v2/locations', { schema: { ...schemas.list, ...semFiltros() }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const items = (await service.list(session.scope)).filter((location) => unitAllowed(request, session, 'workspace:data:read', location.businessUnitId));
    return successResponse({ items }, request.id);
  });

  app.post('/api/inventory/v2/locations', { schema: schemas.create, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = createBody.parse(request.body);
    if (body.businessUnitId !== null && !isInventoryOwnerRequest(request)) {
      // Unidade fora do acesso do usuário: 403 do RBAC (o pedido já passou pelo perfil). O dono cria em qualquer unidade.
      requirePermission(request, 'workspace:data:write', { ...session.scope, businessUnitId: body.businessUnitId, scope: 'company' });
    }
    const result = await service.createWithReplay(contextOf(request, session), {
      businessUnitId: body.businessUnitId, name: body.name, code: body.code, ...(body.isDefaultForSales === undefined ? {} : { isDefaultForSales: body.isDefaultForSales }),
    }, idempotencyKey);
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ location: result.location }, request.id));
  });

  app.patch('/api/inventory/v2/locations/:id', { schema: schemas.update, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = updateBody.parse(request.body ?? {});
    // Depósito de unidade fora do acesso: 404, a mesma resposta do inexistente (não revela que existe).
    const current = await service.get(session.scope, id);
    if (!unitAllowed(request, session, 'workspace:data:write', current.businessUnitId)) throw new InventoryLocationError('INVENTORY_LOCATION_NOT_FOUND');
    const patch = {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.active === undefined ? {} : { active: body.active }),
      ...(body.isDefaultForSales === undefined ? {} : { isDefaultForSales: body.isDefaultForSales }),
    };
    return successResponse({ location: await service.update(contextOf(request, session), id, patch) }, request.id);
  });

  // FIX-O7 (P-e): configurações do estoque da empresa, na mesma página de Configurações → Estoque.
  const settingsBackend = dependencies.settingsBackend
    ?? (dependencies.backend ? inMemoryInventorySettingsBackend() : postgresInventorySettingsBackend(app.database) as InventorySettingsBackend<unknown>);
  await registerInventorySettingsRoutes(app, { backend: settingsBackend, audit: sink });
}
