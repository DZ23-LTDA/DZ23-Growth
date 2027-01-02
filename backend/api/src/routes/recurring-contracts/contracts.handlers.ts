import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../../access-control/require-access.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { pageOf, rowWindow } from '../../core/list-page.js';
import { successResponse } from '../../core/responses.js';
import { contractNotFound } from '../../recurring-contracts/contracts.service.js';
import { canApproveSales } from '../../sales/sales-access.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  activateBodySchema,
  companyQuerySchema,
  contractIdParamsSchema,
  createContractBodySchema,
  transitionBodySchema,
  endContractBodySchema,
  listContractsQuerySchema,
  previewQuerySchema,
  updateContractBodySchema,
} from './contracts.schemas.js';
import { assertRecordDecision } from '../../access-control/record-access.js';
import { partyReach } from '../../parties/party-reach.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessDecision, AccessDenialCode, AccessTarget } from '../../access-control/access-policy.js';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { ContractsScope } from '../../recurring-contracts/contracts.repository.js';
import type {
  ContractCreateCommand,
  ContractPatchCommand,
  ContractRecordAction,
  ContractsContext,
  ContractsService,
} from '../../recurring-contracts/contracts.service.js';
import type { RecurringContract } from '../../recurring-contracts/contracts.types.js';

/**
 * F2-D3: tratadores das rotas de contratos recorrentes. Ordem (padrão de rota F2): sessão → empresa
 * da sessão → RBAC (workspace:data:read|write) → perfil (`contracts.<ação>`, no `preValidation`,
 * antes do corpo) → zod → serviço numa transação → auditoria na transação → resposta. "Só os seus":
 * contrato de outro dono responde 404 (não revela que existe); quem vê mas não pode mexer recebe 403.
 */
export type ContractsRouteDependencies = {
  service: ContractsService<unknown>;
  /** Trilha da app; sem ela nenhuma escrita acontece (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): ContractsScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e a ação em `contracts`, antes do corpo (perfil vazio: 403 sempre). */
export function contractsAccessFirst(action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'contracts', action });
  };
}

export function decideContractRecord(actorId: string, access: EffectiveAccess, ownerId: string, action: ContractRecordAction): AccessDecision {
  return decideAccess(actorId, access, { resource: 'contracts', action, record: { ownerId } });
}

export type ContractsListScope =
  | { mode: 'all' }
  | { mode: 'own'; ownerId: string }
  | { mode: 'denied'; code: AccessDenialCode; target: AccessTarget };

/** Lista: `all`, `own` (só concessões "só os seus": filtro pelo dono no repositório) ou `denied` (403). */
export function contractsListScope(actorId: string, access: EffectiveAccess): ContractsListScope {
  if (!decideAccess(actorId, access, { resource: 'contracts', action: 'view' }).allowed) {
    return { mode: 'denied', code: 'ACCESS_ACTION_DENIED', target: { resource: 'contracts', action: 'view' } };
  }
  if (access.isOwner === true) return { mode: 'all' };
  const grants = access.grants.filter((grant) => grant.resource === 'contracts' && grant.actions.includes('view'));
  return grants.some((grant) => grant.ownOnly !== true) ? { mode: 'all' } : { mode: 'own', ownerId: actorId };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function context(request: FastifyRequest, dependencies: ContractsRouteDependencies, scope: ContractsScope, actorId: string, access: EffectiveAccess): ContractsContext {
  const sink = dependencies.audit;
  return {
    scope,
    actorId,
    canApproveDiscount: canApproveSales(actorId, access),
    reachesParty: partyReach(actorId, access, scope),
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    authorize: (ownerId, action) => {
      assertRecordDecision({
        decision: decideContractRecord(actorId, access, ownerId, action),
        target: { resource: 'contracts', action },
        visible: () => action === 'create' || decideContractRecord(actorId, access, ownerId, 'view').allowed,
        notFound: contractNotFound,
      });
    },
  };
}

type Prepared = { scope: ContractsScope; actorId: string; access: EffectiveAccess; contractsContext: ContractsContext };

async function prepare(request: FastifyRequest, dependencies: ContractsRouteDependencies, permission: DataPermission): Promise<Prepared> {
  const scope = sessionScope(request, permission);
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  return { scope, actorId, access, contractsContext: context(request, dependencies, scope, actorId, access) };
}

function idOf(request: FastifyRequest): string {
  companyQuerySchema.parse(queryObject(request));
  return contractIdParamsSchema.parse(request.params).id;
}

/** O contrato gravado, se quem pede pode vê-lo; senão 404 (inexistente e de outro dono respondem igual). */
async function visibleContract(dependencies: ContractsRouteDependencies, scope: ContractsScope, id: string, actorId: string, access: EffectiveAccess): Promise<RecurringContract> {
  const contract = await dependencies.service.get(scope, id);
  if (!contract || !decideContractRecord(actorId, access, contract.ownerId, 'view').allowed) throw contractNotFound();
  return contract;
}

export async function handleListContracts(request: FastifyRequest, dependencies: ContractsRouteDependencies) {
  const { scope, actorId, access } = await prepare(request, dependencies, 'workspace:data:read');
  const query = listContractsQuerySchema.parse(queryObject(request));
  const reach = contractsListScope(actorId, access);
  if (reach.mode === 'denied') throw new AccessDeniedError(reach.code, accessDeniedMessage(reach.code, reach.target));
  const { items, meta } = pageOf(await dependencies.service.list(scope, {
    window: rowWindow(query),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.partyId !== undefined ? { partyId: query.partyId.toLowerCase() } : {}),
    ...(query.q !== undefined && query.q !== '' ? { q: query.q } : {}),
    ...(reach.mode === 'own' ? { ownerIds: [reach.ownerId] } : {}),
  }), query);
  return successResponse({ items }, request.id, meta);
}

export async function handleGetContract(request: FastifyRequest, dependencies: ContractsRouteDependencies) {
  const { scope, actorId, access } = await prepare(request, dependencies, 'workspace:data:read');
  const contract = await visibleContract(dependencies, scope, idOf(request), actorId, access);
  return successResponse(await dependencies.service.detail(scope, contract), request.id);
}

export async function handlePreviewContract(request: FastifyRequest, dependencies: ContractsRouteDependencies) {
  const { scope, actorId, access } = await prepare(request, dependencies, 'workspace:data:read');
  const id = contractIdParamsSchema.parse(request.params).id;
  const query = previewQuerySchema.parse(queryObject(request));
  const contract = await visibleContract(dependencies, scope, id, actorId, access);
  return successResponse(await dependencies.service.previewWithCharge(scope, contract, query.count), request.id);
}

export async function handleCreateContract(request: FastifyRequest, reply: FastifyReply, dependencies: ContractsRouteDependencies) {
  const { contractsContext } = await prepare(request, dependencies, 'workspace:data:write');
  companyQuerySchema.parse(queryObject(request));
  const body = createContractBodySchema.parse(request.body);
  const command = exact({ ...body, items: body.items.map(exact), billing: exact(body.billing) }) as ContractCreateCommand;
  const created = await dependencies.service.create(contractsContext, command);
  return reply.status(201).send(successResponse(created, request.id));
}

export async function handleUpdateContract(request: FastifyRequest, dependencies: ContractsRouteDependencies) {
  const { scope, actorId, access, contractsContext } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = updateContractBodySchema.parse(request.body);
  await visibleContract(dependencies, scope, id, actorId, access);
  const command = exact({
    ...body,
    ...(body.items !== undefined ? { items: body.items.map(exact) } : {}),
    ...(body.billing !== undefined ? { billing: exact(body.billing) } : {}),
  }) as ContractPatchCommand;
  return successResponse(await dependencies.service.update(contractsContext, id, command), request.id);
}

type TransitionAction = 'activate' | 'suspend' | 'resume';

export function transitionHandler(action: TransitionAction) {
  return async (request: FastifyRequest, dependencies: ContractsRouteDependencies) => {
    const { scope, actorId, access, contractsContext } = await prepare(request, dependencies, 'workspace:data:write');
    const id = idOf(request);
    const body = exact((action === 'activate' ? activateBodySchema : transitionBodySchema).parse(request.body ?? {}));
    await visibleContract(dependencies, scope, id, actorId, access);
    return successResponse(await dependencies.service[action](contractsContext, id, body), request.id);
  };
}

export async function handleEndContract(request: FastifyRequest, dependencies: ContractsRouteDependencies) {
  const { scope, actorId, access, contractsContext } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(endContractBodySchema.parse(request.body));
  await visibleContract(dependencies, scope, id, actorId, access);
  return successResponse(await dependencies.service.end(contractsContext, id, body), request.id);
}

/** O zod devolve `campo?: T | undefined`; o domínio usa opcional exato (campo ausente ≠ undefined). */
type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };

function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}
