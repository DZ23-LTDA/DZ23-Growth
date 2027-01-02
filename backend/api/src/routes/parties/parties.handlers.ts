import { AccessDeniedError, accessDeniedMessage, requireAnyAccess } from '../../access-control/require-access.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { successResponse } from '../../core/responses.js';
import {
  PartyApiError,
  canonicalRoles,
  nextRoles,
  partyNotFound,
} from '../../parties/index.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  companyQuerySchema,
  createPartyBodySchema,
  listPartiesQuerySchema,
  partyDocumentParamsSchema,
  partyIdParamsSchema,
  partyRolesBodySchema,
  updatePartyBodySchema,
} from './parties.schemas.js';
import {
  decidePartyCreate,
  decidePartyDelete,
  decidePartyEdit,
  decidePartyView,
  maskPartyCpf,
  partyDocumentSearchPolicy,
  partyListScope,
  shouldMaskPartyDocument,
} from './party-access.js';
import { assertPartyDecision } from './party-access.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { PartiesService, Party, PartyRole, PartyScope, PartyWriteContext } from '../../parties/index.js';
import type { PartyAccessDecision, PartyAccessSubject } from './party-access.js';

/**
 * F2-B3: tratadores das rotas de pessoas. Ordem (padrão de rota F2): sessão → empresa da sessão →
 * RBAC (workspace:data:read|write) → perfil de acesso → zod → serviço numa transação → auditoria na
 * transação → resposta. A pré-checagem do perfil (`partiesAccessFirst`) roda no `preValidation`, antes
 * de qualquer leitura do corpo: quem não tem a ação em NENHUM recurso de pessoas recebe 403 sempre.
 * A decisão exata (papéis do corpo ou da pessoa gravada, "só os seus") vem depois, no tratador.
 */
export type PartiesRouteDependencies = {
  service: PartiesService<unknown>;
  /** Trilha da app; sem ela nenhuma escrita acontece (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

const PARTY_RESOURCES = ['customers', 'suppliers'] as const;

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): PartyScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e a ação em ALGUM recurso de pessoas, antes do corpo. */
export function partiesAccessFirst(action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAnyAccess(request, PARTY_RESOURCES.map((resource) => ({ resource, action })));
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function enforce(decision: PartyAccessDecision): void {
  if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, decision.target));
}

/** Decisão sobre uma pessoa já lida: quem não a vê recebe o 404 de sempre (`record-access.ts`). */
function enforceRecord(actorId: string, access: EffectiveAccess, party: PartyAccessSubject, decision: PartyAccessDecision): void {
  assertPartyDecision(actorId, access, party, decision, partyNotFound);
}

function actorIdOf(request: FastifyRequest): string {
  return requireAuthentication(request).id;
}

/** CPF mascarado para quem não edita a pessoa (LGPD: mínimo necessário). */
function present(actorId: string, access: EffectiveAccess, party: Party): Party | (Omit<Party, 'document'> & { document: { kind: 'cpf'; value: string; masked: true } }) {
  if (!party.document || !shouldMaskPartyDocument(actorId, access, party)) return party;
  return { ...party, document: { kind: 'cpf', value: maskPartyCpf(party.document.value), masked: true } };
}

function writeContext(request: FastifyRequest, dependencies: PartiesRouteDependencies, scope: PartyScope, actorId: string, access: EffectiveAccess): PartyWriteContext {
  const sink = dependencies.audit;
  return {
    scope,
    actorId,
    canSee: (party) => decidePartyView(actorId, access, party).allowed,
    canSeeDocument: (party) => !shouldMaskPartyDocument(actorId, access, party),
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
  };
}

/** A pessoa gravada, que quem pede pode ver; senão 404 (inexistente e fora do alcance respondem igual). */
async function visibleParty(dependencies: PartiesRouteDependencies, scope: PartyScope, id: string, actorId: string, access: EffectiveAccess): Promise<Party> {
  const party = await dependencies.service.get(scope, id);
  if (!party) throw partyNotFound();
  enforceRecord(actorId, access, party, decidePartyView(actorId, access, party));
  return party;
}

export async function handleListParties(request: FastifyRequest, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:read');
  const actorId = actorIdOf(request);
  const query = listPartiesQuerySchema.parse(queryObject(request));
  const access = await effectiveAccess(request);
  const reach = partyListScope(actorId, access, query.role);
  if (reach.mode === 'denied') throw new AccessDeniedError(reach.code, accessDeniedMessage(reach.code, reach.target));
  const result = await dependencies.service.list(scope, {
    roles: [query.role],
    ...(query.q !== undefined ? { search: query.q } : {}),
    ...(query.tag !== undefined ? { tag: query.tag } : {}),
    ...(query.active !== undefined ? { active: query.active } : {}),
    ...(reach.mode === 'own' ? { ownerId: reach.ownerId } : {}),
    // F2-FIX2 (LGPD): o CPF só casa na busca onde quem pesquisa o vê inteiro (a máscara não vira oráculo).
    ...(access.isOwner === true ? {} : { documentSearch: partyDocumentSearchPolicy(actorId, access) }),
    page: query.page,
    pageSize: query.pageSize,
  });
  return successResponse({
    items: result.items.map((party) => present(actorId, access, party)),
    total: result.total,
    page: query.page,
    pageSize: query.pageSize,
  }, request.id);
}

export async function handleGetParty(request: FastifyRequest, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:read');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  const access = await effectiveAccess(request);
  const party = await visibleParty(dependencies, scope, id, actorId, access);
  return successResponse(present(actorId, access, party), request.id);
}

export async function handleFindPartyByDocument(request: FastifyRequest, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:read');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { document } = partyDocumentParamsSchema.parse(request.params);
  const access = await effectiveAccess(request);
  const found = await dependencies.service.findByDocument(scope, document);
  if (found === 'invalid') {
    throw new PartyApiError(400, 'PARTY_DOCUMENT_INVALID', 'CPF ou CNPJ inválido. Confira os números (o dígito verificador não bate).');
  }
  // Quem não pode ver o cadastro recebe o mesmo 404 do inexistente (não revela que existe).
  if (!found || !decidePartyView(actorId, access, found).allowed) throw partyNotFound();
  // F2-FIX2 (LGPD): quem vê o CPF desta pessoa mascarado também não o confirma por aqui (mesmo 404).
  if (shouldMaskPartyDocument(actorId, access, found)) throw partyNotFound();
  return successResponse({ id: found.id, name: found.name, roles: found.roles }, request.id);
}

export async function handleCreateParty(request: FastifyRequest, reply: FastifyReply, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { idempotencyKey, ...command } = createPartyBodySchema.parse(request.body);
  const roles = canonicalRoles(command.roles);
  const access = await effectiveAccess(request);
  enforce(decidePartyCreate(actorId, access, roles));
  const { party } = await dependencies.service.create(writeContext(request, dependencies, scope, actorId, access), idempotencyKey, exact({ ...command, roles }));
  return reply.status(201).send(successResponse(present(actorId, access, party), request.id));
}

export async function handleUpdateParty(request: FastifyRequest, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  const command = updatePartyBodySchema.parse(request.body);
  const access = await effectiveAccess(request);
  const current = await visibleParty(dependencies, scope, id, actorId, access);
  const roles = command.roles === undefined ? undefined : canonicalRoles(command.roles);
  const authorize = (state: Party) => enforceRecord(actorId, access, state, decidePartyEdit(actorId, access, state, gained(state.roles, roles)));
  authorize(current);
  const updated = await dependencies.service.update(
    writeContext(request, dependencies, scope, actorId, access),
    id,
    exact(roles === undefined ? command : { ...command, roles }),
    current,
    authorize,
  );
  return successResponse(present(actorId, access, updated), request.id);
}

export async function handleChangePartyRoles(request: FastifyRequest, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  const command = exact(partyRolesBodySchema.parse(request.body));
  const access = await effectiveAccess(request);
  const current = await visibleParty(dependencies, scope, id, actorId, access);
  const target = nextRoles(current.roles, command);
  const authorize = (state: Party) => enforceRecord(actorId, access, state, decidePartyEdit(actorId, access, state, gained(state.roles, nextRoles(state.roles, command))));
  enforceRecord(actorId, access, current, decidePartyEdit(actorId, access, current, gained(current.roles, target)));
  const updated = await dependencies.service.changeRoles(writeContext(request, dependencies, scope, actorId, access), id, current, command, authorize);
  return successResponse(present(actorId, access, updated), request.id);
}

export async function handleDeleteParty(request: FastifyRequest, reply: FastifyReply, dependencies: PartiesRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  const actorId = actorIdOf(request);
  companyQuerySchema.parse(queryObject(request));
  const { id } = partyIdParamsSchema.parse(request.params);
  const access = await effectiveAccess(request);
  const current = await visibleParty(dependencies, scope, id, actorId, access);
  const authorize = (state: Party) => enforceRecord(actorId, access, state, decidePartyDelete(actorId, access, state));
  authorize(current);
  await dependencies.service.remove(writeContext(request, dependencies, scope, actorId, access), current, authorize);
  return reply.status(204).send();
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * F2-FIX7: quem vê o HISTÓRICO de uma pessoa (`GET /api/audit/records/parties/:id`). As mesmas
 * barreiras de `GET /api/parties/:id`: sessão, empresa da sessão, `workspace:data:read`, `view` em
 * algum recurso de pessoas (senão 403) e `decidePartyView` na pessoa gravada (papéis + dono para
 * "só os seus"; sem ver → 403). Pessoa excluída (ou que nunca existiu) não tem papel nem dono para
 * conferir: só quem vê TODOS os clientes e TODOS os fornecedores recebe o histórico; o resto, 404.
 * Pessoa anonimizada continua com histórico (só leitura).
 */
export async function authorizePartyHistory(request: FastifyRequest, dependencies: PartiesRouteDependencies, rawId: string): Promise<PartyScope & { resource: 'parties'; id: string }> {
  const scope = sessionScope(request, 'workspace:data:read');
  await requireAnyAccess(request, PARTY_RESOURCES.map((resource) => ({ resource, action: 'view' as const })));
  const actorId = actorIdOf(request);
  const access = await effectiveAccess(request);
  const id = rawId.trim().toLowerCase();
  if (!UUID_PATTERN.test(id)) throw partyNotFound();
  const party = await dependencies.service.get(scope, id);
  if (party) {
    enforceRecord(actorId, access, party, decidePartyView(actorId, access, party));
    return { ...scope, resource: 'parties', id };
  }
  const seesEveryone = (['customer', 'supplier'] as const).every((role) => partyListScope(actorId, access, role).mode === 'all');
  if (!seesEveryone) throw partyNotFound();
  return { ...scope, resource: 'parties', id };
}

/** O zod devolve `campo?: T | undefined`; o domínio usa opcional exato (campo ausente ≠ undefined). */
type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };

function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}

/** Papéis que a pessoa ganha (os que já tem não contam de novo). */
function gained(current: readonly PartyRole[], next: readonly PartyRole[] | undefined): PartyRole[] {
  if (!next) return [];
  return next.filter((role) => !current.includes(role));
}
