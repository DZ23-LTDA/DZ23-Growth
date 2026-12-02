import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import {
  parseWorkspaceRecordResource,
  listAllWorkspaceRecordItems,
  resolveWorkspaceRecordScope,
  sanitizeWorkspaceRecordData,
  validateWorkspaceDomainRecord,
  assertFinanceRecordChange,
  WorkspaceModuleAccessService,
  UNIT_SCOPED_RESOURCES,
  workspaceModuleDependencies,
  workspaceModuleFeatureKeys,
} from '../../workspace-records/index.js';
import { WorkspaceRecordRouteError } from './workspace-records.errors.js';
import { assertWorkspaceResourceNotMoved } from '../../workspace-records/moved-resources.js';
import { projectModuleStates } from '../../workspace-records/module-state-projection.js';
import { AccessDeniedError, filterByAccess, requireAccess, requireAnyAccess, requireWorkspaceAccess, requireWorkspaceActionFirst, workspaceAccessTarget, workspaceListAccess } from '../../access-control/require-access.js';
import { auditHook, auditSinkOf } from '../../audit-trail/audit-writer.js';
import { recordAuditEvent } from '../../audit-trail/workspace-record-audit.js';
import {
  workspaceRecordIdParamsSchema,
  workspaceRecordBulkMutationSchema,
  workspaceRecordListQuerySchema,
  workspaceRecordParamsSchema,
  workspaceRecordWriteQuerySchema,
} from './workspace-records.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  WorkspaceRecordData,
  WorkspaceRecordListResult,
  WorkspaceRecordResource,
  WorkspaceRecordWriteTransaction,
} from '../../workspace-records/index.js';

const workspaceLayoutResource: WorkspaceRecordResource = 'modules';
const workspaceLayoutRecordType = 'workspace_layout';

type WorkspaceLayout = {
  favorites: WorkspaceRecordData[];
  recents: WorkspaceRecordData[];
  preferences: Record<string, unknown>;
};

const emptyWorkspaceLayout: WorkspaceLayout = {
  favorites: [],
  recents: [],
  preferences: {
    showFavorites: true,
    showRecents: true,
    recentsLimit: 8,
    favoritesCollapsed: false,
    recentsCollapsed: false,
  },
};

export async function handleListWorkspaceRecords(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<WorkspaceRecordListResult>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const query = workspaceRecordListQuerySchema.parse(request.query);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  requirePermission(request, 'workspace:data:read', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  await assertResourceModule(app, scope, resource);
  // F1-C3: perfil de acesso por cima do RBAC. Sem view → 403; com visão dependente do registro
  // (ownOnly, conta/centro de custo), a lista e o total saem do filtro, nunca da contagem do banco.
  const listAccess = await workspaceListAccess(request, resource);
  // F1-FIX11: em `modules`, quem não vê configurações lê só o estado de cada módulo; quem pode
  // editá-las sem "ver" recebe tudo (senão regravaria o módulo sem as configurações atuais).
  let fullList = listAccess.mode === 'all';
  if (listAccess.mode === 'denied') {
    if (resource !== 'modules') throw listAccess.error;
    if (!await canWriteSettings(request)) return successResponse(await listModuleStatesForMember(app, scope, query.page, query.pageSize), request.id);
    fullList = true;
  }

  const listInput = {
    ...scope,
    resource,
    ...(query.q ? { q: query.q } : {}),
    ...(UNIT_SCOPED_RESOURCES.has(resource) ? { businessUnitIds: effectiveBusinessUnitIds(request) } : {}),
  };
  let result: WorkspaceRecordListResult;
  if (fullList) {
    result = await app.workspaceRecords.list({ ...listInput, page: query.page, pageSize: query.pageSize });
  } else {
    const visible = await filterByAccess(request, resource, await app.workspaceRecords.listAll(listInput));
    const offset = (query.page - 1) * query.pageSize;
    result = { items: visible.slice(offset, offset + query.pageSize), total: visible.length, page: query.page, pageSize: query.pageSize };
  }
  return successResponse(resource === 'products' ? await projectProductStocks(app, scope, request, result) : result, request.id);
}

/**
 * F1-FIX11: quais módulos a empresa ligou é leitura de todo membro ativo (o menu e as telas se
 * montam com isso). Quem não vê configurações recebe só o estado de cada módulo — id, módulo e
 * ligado/desligado —, sem as configurações do módulo nem o layout. Gravar continua exigindo
 * `settings` (create/edit/delete), e o detalhe `GET /api/modules/:id` também.
 */
async function canWriteSettings(request: FastifyRequest): Promise<boolean> {
  for (const action of ['edit', 'create'] as const) {
    try {
      await requireAccess(request, { resource: 'settings', action });
      return true;
    } catch (error) {
      if (!(error instanceof AccessDeniedError)) throw error;
    }
  }
  return false;
}

async function listModuleStatesForMember(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  page: number,
  pageSize: number,
): Promise<WorkspaceRecordListResult> {
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource: 'modules' });
  const states = projectModuleStates(records);
  const offset = (page - 1) * pageSize;
  return { items: states.slice(offset, offset + pageSize), total: states.length, page, pageSize };
}

export async function handleGetWorkspaceRecord(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<WorkspaceRecordData>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const { id } = workspaceRecordIdParamsSchema.parse({
    ...asObject(request.params),
    resource: resourceOverride ?? asObject(request.params).resource,
  });
  const query = workspaceRecordWriteQuerySchema.parse(request.query);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  requirePermission(request, 'workspace:data:read', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  await assertResourceModule(app, scope, resource);

  const record = await app.workspaceRecords.get({
    ...scope,
    resource,
    id,
  });

  if (!record) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_RECORD_NOT_FOUND',
      'Workspace record was not found.',
    );
  }
  assertUnitScopedRecordAccess(request, resource, record, 'workspace:data:read');
  await requireWorkspaceAccess(request, resource, 'view', record);

  return successResponse(resource === 'products' ? await projectProductStock(app, scope, request, record) : record, request.id);
}

/**
 * F1-D3: quem pode ver o HISTÓRICO de um registro (`GET /api/audit/records/:resource/:recordId`).
 * As mesmas barreiras do detalhe (RBAC `workspace:data:read`, módulo, unidade, e o perfil com
 * `view` NAQUELE registro: dono, conta bancária, centro de custo). Escopo: sempre a empresa da
 * sessão. Registro que não existe mais (excluído) não tem dono nem conta para conferir: só quem vê
 * o recurso inteiro (sem "só os seus", sem escopo e sem restrição de unidade) recebe o histórico;
 * os outros recebem 404, como se o registro nunca tivesse existido.
 */
export async function authorizeWorkspaceRecordHistory(
  request: FastifyRequest,
  app: FastifyInstance,
  rawResource: string,
  rawId: string,
): Promise<{ tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }> {
  requireAuthentication(request);
  const { resource: parsedResource, id } = workspaceRecordIdParamsSchema.parse({ resource: rawResource, id: rawId });
  const resource = parseWorkspaceRecordResource(parsedResource);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  await assertResourceModule(app, scope, resource);

  const record = await app.workspaceRecords.get({ ...scope, resource, id });
  if (record) {
    assertUnitScopedRecordAccess(request, resource, record, 'workspace:data:read');
    await requireWorkspaceAccess(request, resource, 'view', record);
    return { ...scope, resource, id };
  }

  const notFound = () => new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Registro não encontrado.', 404);
  if (UNIT_SCOPED_RESOURCES.has(resource) && effectiveBusinessUnitIds(request).length > 0) throw notFound();
  // `all` = vê todo o recurso: sem "só os seus", sem escopo de conta/centro e as duas direções do financeiro.
  if ((await workspaceListAccess(request, resource)).mode !== 'all') throw notFound();
  return { ...scope, resource, id };
}

export async function handleCreateWorkspaceRecord(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<WorkspaceRecordData>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const actor = requireAuthentication(request);
  const query = workspaceRecordWriteQuerySchema.parse(request.query);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  // F1-FIX12 item 7: sem a ação no recurso, 403 antes de validar corpo, estado ou cobrança.
  await requireWorkspaceActionFirst(request, resource, 'create', request.body);
  let body = validateWorkspaceDomainRecord(resource, withoutServerOnlyKeys(sanitizeWorkspaceRecordData(request.body)), 'create');
  // F2-C5: título com origem `venda` só nasce pela venda (SalesReceivablesAdapter).
  assertFinanceRecordChange(resource, undefined, body);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  await assertUnitScopedProductOpeningStock(app, scope, request, resource, body);

  assertUnitScopedRecordAccess(request, resource, body, 'workspace:data:write');
  requirePermission(request, 'workspace:data:write', { ...scope, scope: 'company' });
  await assertWorkspaceModuleStateTransition(app, scope, resource, body, undefined, {
    actorId: actor.id,
    actorRole: actor.role,
    requestId: request.id,
  });
  await assertResourceModule(app, scope, resource);
  body = normalizeCalendarTiming(resource, body);
  assertUnitScopedRecordAccess(request, resource, body, 'workspace:data:write');
  await assertCalendarAvailability(app, scope, resource, body, undefined, effectiveBusinessUnitIds(request));
  await assertProductIntegrity(app, scope, resource, body);
  await assertFinanceCatalogNameAvailable(app, scope, resource, body);
  await assertSingletonResourceAvailable(app, scope, resource);
  body = await withRecordOwner(request, resource, body, actor.id);
  await requireWorkspaceAccess(request, resource, 'create', body);

  const audit = recordAudit(request, app);
  let record: WorkspaceRecordData;
  try {
    // F1-D3: record.create na mesma transação do cadastro.
    record = await app.workspaceRecords.create({
      ...scope, resource, data: body, actorId: actor.id,
      afterWrite: async (created, transaction) => audit.write([recordAuditEvent('create', resource, created)], transaction),
    });
    await audit.ensure(() => [recordAuditEvent('create', resource, record)]);
  } catch (error) {
    if (resource === 'modules' && body.recordType === 'module_state' && isPostgresCode(error, '23505')) throw new WorkspaceRecordRouteError('WORKSPACE_MODULE_STATE_CONFLICT', 'Este módulo já possui uma configuração nesta empresa.', 409);
    if (resource === 'calendar' && isPostgresCode(error, '23P01')) throw new WorkspaceRecordRouteError('CALENDAR_PROFESSIONAL_CONFLICT', 'Este profissional já possui um atendimento nesse horário.', 409);
    if (resource === 'finance' && isPartyDeleted(error)) throw financePartyDeleted();
    if (resource === 'finance' && isPartyNotFound(error)) throw financePartyNotFound();
    throw error;
  }
  await publishWorkspaceAutomationEvent(app, {
    scope,
    resource,
    operation: 'create',
    record,
    actorId: actor.id,
    requestId: request.id,
  });

  return successResponse(record, request.id);
}

export async function handleUpdateWorkspaceRecord(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<WorkspaceRecordData>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const actor = requireAuthentication(request);
  const { id } = workspaceRecordIdParamsSchema.parse({
    ...asObject(request.params),
    resource: resourceOverride ?? asObject(request.params).resource,
  });
  const query = workspaceRecordWriteQuerySchema.parse(request.query);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  // F1-FIX12 item 7: sem a ação no recurso, 403 antes de validar corpo, procurar o registro (404),
  // conferir a transição (409/422) ou chamar a cobrança.
  await requireWorkspaceActionFirst(request, resource, 'edit', request.body);
  let body = validateWorkspaceDomainRecord(resource, withoutServerOnlyKeys(sanitizeWorkspaceRecordData(request.body)), 'update');
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  if (resource === 'products' && Object.prototype.hasOwnProperty.call(body, 'stock')) {
    throw new WorkspaceRecordRouteError(
      'PRODUCT_STOCK_MOVEMENT_REQUIRED',
      'Altere o saldo pela movimentação de estoque para preservar o histórico.',
      409,
    );
  }

  requirePermission(request, 'workspace:data:write', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  await assertResourceModule(app, scope, resource);
  const previous = await app.workspaceRecords.get({
    ...scope,
    resource,
    id,
  });
  if (!previous) {
    throw new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Workspace record was not found.', 404);
  }
  assertUnitScopedRecordAccess(request, resource, previous, 'workspace:data:write');
  // F1-C3: edit no registro anterior E no resultado (não move para fora do escopo nem do dono).
  await requireWorkspaceAccess(request, resource, 'edit', previous);
  await requireWorkspaceAccess(request, resource, 'edit', { ...previous, ...body });
  // F2-C5/FIX1: título da venda ou da comissão só aceita baixa e novo vencimento (409 *_LOCKED).
  assertFinanceRecordChange(resource, previous, body);
  assertUnitScopedAssignmentImmutable(resource, previous, body);
  await assertWorkspaceModuleStateTransition(app, scope, resource, { ...previous, ...body }, previous, {
    actorId: actor.id,
    actorRole: actor.role,
    requestId: request.id,
  });
  body = normalizeCalendarTiming(resource, body, previous);
  assertUnitScopedRecordAccess(request, resource, body, 'workspace:data:write');
  await assertCalendarAvailability(app, scope, resource, body, id, effectiveBusinessUnitIds(request));
  await assertProductIntegrity(app, scope, resource, body, id);
  await assertFinanceCatalogNameAvailable(app, scope, resource, body, id);

  const audit = recordAudit(request, app);
  let record: WorkspaceRecordData | undefined;
  try {
    // F1-D3: record.update (só os campos alterados) na mesma transação da edição.
    record = await app.workspaceRecords.update({
      ...scope, resource, id, data: body, actorId: actor.id,
      afterWrite: async (updated, current, transaction) => audit.write([recordAuditEvent('update', resource, updated, current)], transaction),
    });
    if (record) await audit.ensure(() => [recordAuditEvent('update', resource, record!, previous)]);
  } catch (error) {
    if (resource === 'modules' && body.recordType === 'module_state' && isPostgresCode(error, '23505')) throw new WorkspaceRecordRouteError('WORKSPACE_MODULE_STATE_CONFLICT', 'Este módulo já possui uma configuração nesta empresa.', 409);
    if (resource === 'calendar' && isPostgresCode(error, '23P01')) throw new WorkspaceRecordRouteError('CALENDAR_PROFESSIONAL_CONFLICT', 'Este profissional já possui um atendimento nesse horário.', 409);
    if (resource === 'finance' && isPartyDeleted(error)) throw financePartyDeleted();
    if (resource === 'finance' && isPartyNotFound(error)) throw financePartyNotFound();
    throw error;
  }

  if (!record) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_RECORD_NOT_FOUND',
      'Workspace record was not found.',
    );
  }

  await publishWorkspaceAutomationEvent(app, {
    scope,
    resource,
    operation: 'update',
    record,
    previous,
    actorId: actor.id,
    requestId: request.id,
  });

  return successResponse(record, request.id);
}

export async function handleDeleteWorkspaceRecord(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<{ deleted: true; id: string }>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const actor = requireAuthentication(request);
  const { id } = workspaceRecordIdParamsSchema.parse({
    ...asObject(request.params),
    resource: resourceOverride ?? asObject(request.params).resource,
  });
  const query = workspaceRecordWriteQuerySchema.parse(request.query);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  requirePermission(request, 'workspace:data:write', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  // F1-FIX12 item 7: sem `delete` no recurso, 403 antes de procurar o registro (nunca 404).
  await requireWorkspaceActionFirst(request, resource, 'delete');
  await assertResourceModule(app, scope, resource);
  const previous = await app.workspaceRecords.get({ ...scope, resource, id });
  if (!previous) {
    throw new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Workspace record was not found.', 404);
  }
  assertUnitScopedRecordAccess(request, resource, previous, 'workspace:data:write');
  await requireWorkspaceAccess(request, resource, 'delete', previous);
  // F2-C5/FIX1: título da venda ou da comissão sai pelo cancelamento dela, nunca por exclusão.
  assertFinanceRecordChange(resource, previous, null);

  const audit = recordAudit(request, app);
  const deleted = await app.workspaceRecords.delete({
    ...scope,
    resource,
    id,
    actorId: actor.id,
    // F1-D3: record.delete na mesma transação da exclusão.
    afterWrite: async (current, transaction) => audit.write([recordAuditEvent('delete', resource, undefined, current)], transaction),
  });
  if (deleted) await audit.ensure(() => [recordAuditEvent('delete', resource, undefined, previous)]);

  if (!deleted) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_RECORD_NOT_FOUND',
      'Workspace record was not found.',
    );
  }

  return successResponse({ deleted: true, id }, request.id);
}

export async function handleBulkTaskMutation(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ operation: 'complete' | 'delete'; requested: number; affected: number }>> {
  const actor = requireAuthentication(request);
  // F1-FIX14 (inventário): sem editar nem excluir tarefas, 403 antes do corpo, do módulo e do banco.
  // A ação exata (concluir = edit, excluir = delete) e o dono de cada tarefa seguem conferidos abaixo.
  await requireAnyAccess(request, [{ resource: 'tasks', action: 'edit' }, { resource: 'tasks', action: 'delete' }]);
  const query = workspaceRecordWriteQuerySchema.parse(request.query);
  const body = workspaceRecordBulkMutationSchema.parse(request.body);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  requirePermission(request, 'workspace:data:write', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });
  await assertResourceModule(app, scope, 'tasks');

  const selected = await Promise.all(body.ids.map((id) => app.workspaceRecords.get({ ...scope, resource: 'tasks', id })));
  if (selected.some((record) => !record)) {
    throw new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Workspace record was not found.', 404);
  }
  for (const record of selected) assertUnitScopedRecordAccess(request, 'tasks', record!, 'workspace:data:write');
  for (const record of selected) await requireWorkspaceAccess(request, 'tasks', body.operation === 'delete' ? 'delete' : 'edit', record!);
  const businessUnitIds = effectiveBusinessUnitIds(request);
  // F1-D3: um evento por tarefa afetada, na mesma transação do lote.
  const audit = recordAudit(request, app);
  const before = new Map(selected.map((record) => [String(record!.id), record!]));
  const bulkEvents = (records: WorkspaceRecordData[]) => records.map((record) => (body.operation === 'delete'
    ? recordAuditEvent('delete', 'tasks', undefined, record)
    : recordAuditEvent('update', 'tasks', record, before.get(String(record.id)))));

  const affected = body.operation === 'delete'
    ? await app.workspaceRecords.deleteMany({
      ...scope, resource: 'tasks', ids: body.ids, actorId: actor.id, businessUnitIds,
      afterWrite: async (records, transaction) => audit.write(bulkEvents(records), transaction),
    })
    : await app.workspaceRecords.updateMany({
      ...scope, resource: 'tasks', ids: body.ids, data: { status: 'Concluída' }, actorId: actor.id, businessUnitIds,
      afterWrite: async (records, transaction) => audit.write(bulkEvents(records), transaction),
    });
  if (affected > 0) {
    await audit.ensure(() => bulkEvents(selected.map((record) => (body.operation === 'delete' ? record! : { ...record!, status: 'Concluída' }))));
  }

  return successResponse({ operation: body.operation, requested: body.ids.length, affected }, request.id);
}

/**
 * F1-C3: o dono do registro novo é quem cria. Quem tem `create` sem restrição (`ownOnly`) pode
 * indicar outro responsável no corpo; quem só mexe nos próprios fica sempre como dono.
 */
async function withRecordOwner(request: FastifyRequest, resource: WorkspaceRecordResource, body: WorkspaceRecordData, actorId: string): Promise<WorkspaceRecordData> {
  if (typeof body.ownerId !== 'string' || body.ownerId === actorId) return { ...body, ownerId: actorId };
  const access = await request.server.access.forRequest(request);
  if (access.isOwner) return body;
  const target = workspaceAccessTarget(resource, body, 'create').resource;
  const unrestricted = access.grants.some((grant) => grant.resource === target && grant.actions.includes('create') && !grant.ownOnly);
  return unrestricted ? body : { ...body, ownerId: actorId };
}

/**
 * F1-D3 (a pedido, regra da F1-F3): `__demo` e `__demoBatchId` só o servidor grava (carga da
 * demonstração). Vindos do cliente, saem do corpo na criação e na edição: registro real nunca vira
 * demonstração e, na edição de um registro de demonstração, as marcas gravadas ficam (a edição
 * mescla o corpo sobre o que está gravado, e o corpo já não traz as chaves).
 */
const SERVER_ONLY_RECORD_KEYS = ['__demo', '__demoBatchId'] as const;

function withoutServerOnlyKeys(data: WorkspaceRecordData): WorkspaceRecordData {
  const copy = { ...data };
  for (const key of SERVER_ONLY_RECORD_KEYS) delete copy[key];
  return copy;
}

/*
 * F1-D3: trilha dos cadastros (evento em `audit-trail/workspace-record-audit.ts`, desde a FIX5
 * compartilhado com a API de desenvolvedor, o PDV e as ações da Sofia). O evento é gravado pelo
 * gancho `afterWrite` do repositório, dentro da transação da escrita. Repositório que não chama o
 * gancho (só existe em testes) grava depois, por `ensure`.
 */
export { recordAuditEvent } from '../../audit-trail/workspace-record-audit.js';

function recordAudit(request: FastifyRequest, app: FastifyInstance) {
  const hook = auditHook(request, auditSinkOf(app));
  let written = false;
  return {
    async write(events: AuditEvent[], transaction?: WorkspaceRecordWriteTransaction): Promise<void> {
      written = true;
      // A transação que o repositório passa é a de withTenantScope (DatabaseTransaction).
      await hook(events, transaction as DatabaseTransaction | undefined);
    },
    async ensure(events: () => AuditEvent[]): Promise<void> {
      if (written) return;
      written = true;
      await hook(events());
    },
  };
}

const financeCatalogResources = new Set<WorkspaceRecordResource>(['finance-categories', 'finance-cost-centers']);
const singletonResources = new Set<WorkspaceRecordResource>(['health-score-settings']);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function effectiveBusinessUnitIds(request: FastifyRequest): string[] {
  return [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
}

async function projectProductStocks(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  request: FastifyRequest,
  result: WorkspaceRecordListResult,
): Promise<WorkspaceRecordListResult> {
  const businessUnitIds = effectiveBusinessUnitIds(request);
  if (businessUnitIds.length === 0 && !await app.inventoryStock.hasBusinessUnits(scope)) return result;
  const productIds = result.items.flatMap((item) => typeof item.id === 'string' ? [item.id] : []);
  const balances = await app.inventoryStock.productBalances({ ...scope, businessUnitIds, productIds });
  return { ...result, items: result.items.map((item) => ({ ...item, stock: typeof item.id === 'string' ? balances.get(item.id) ?? 0 : 0 })) };
}

async function projectProductStock(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  request: FastifyRequest,
  record: WorkspaceRecordData,
): Promise<WorkspaceRecordData> {
  const businessUnitIds = effectiveBusinessUnitIds(request);
  if (typeof record.id !== 'string') return record;
  if (businessUnitIds.length === 0 && !await app.inventoryStock.hasBusinessUnits(scope)) return record;
  const balances = await app.inventoryStock.productBalances({ ...scope, businessUnitIds, productIds: [record.id] });
  return { ...record, stock: balances.get(record.id) ?? 0 };
}

async function assertUnitScopedProductOpeningStock(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  body: WorkspaceRecordData,
): Promise<void> {
  if (resource !== 'products') return;
  if (effectiveBusinessUnitIds(request).length === 0 && !await app.inventoryStock.hasBusinessUnits(scope)) return;
  const stock = typeof body.stock === 'number' ? body.stock : Number(body.stock ?? 0);
  if (Number.isFinite(stock) && stock > 0) {
    throw new WorkspaceRecordRouteError(
      'PRODUCT_OPENING_STOCK_MOVEMENT_REQUIRED',
      'Cadastre o produto sem saldo e registre a entrada na unidade correta.',
      409,
    );
  }
}

function assertUnitScopedRecordAccess(
  request: FastifyRequest,
  resource: WorkspaceRecordResource,
  record: WorkspaceRecordData,
  permission: 'workspace:data:read' | 'workspace:data:write',
): void {
  if (!UNIT_SCOPED_RESOURCES.has(resource) || record.businessUnitId === undefined || record.businessUnitId === null) return;
  if (typeof record.businessUnitId !== 'string' || !uuidPattern.test(record.businessUnitId)) {
    const description = unitScopedResourceDescription(resource);
    throw new WorkspaceRecordRouteError(
      description.invalidCode,
      description.invalidMessage,
      422,
    );
  }
  const membership = request.membershipContext;
  const companyId = membership?.companyId ?? (membership?.allowedCompanyIds.length === 1 ? membership.allowedCompanyIds[0] : undefined);
  if (!membership || !companyId) {
    const description = unitScopedResourceDescription(resource);
    throw new WorkspaceRecordRouteError(
      description.forbiddenCode,
      'Você não possui acesso a esta unidade.',
      403,
    );
  }
  requirePermission(request, permission, {
    tenantId: membership.tenantId,
    companyId,
    businessUnitId: record.businessUnitId,
    scope: 'company',
  });
}

function assertUnitScopedAssignmentImmutable(
  resource: WorkspaceRecordResource,
  previous: WorkspaceRecordData,
  patch: WorkspaceRecordData,
): void {
  if (!UNIT_SCOPED_RESOURCES.has(resource) || !Object.prototype.hasOwnProperty.call(patch, 'businessUnitId')) return;
  if (patch.businessUnitId !== previous.businessUnitId) {
    const description = unitScopedResourceDescription(resource);
    throw new WorkspaceRecordRouteError(
      description.immutableCode,
      description.immutableMessage,
      409,
    );
  }
}

function unitScopedResourceDescription(resource: WorkspaceRecordResource): {
  invalidCode: string;
  invalidMessage: string;
  forbiddenCode: string;
  immutableCode: string;
  immutableMessage: string;
} {
  if (resource === 'tasks') return {
    invalidCode: 'TASK_BUSINESS_UNIT_INVALID', invalidMessage: 'A unidade da tarefa é inválida.',
    forbiddenCode: 'TASK_BUSINESS_UNIT_FORBIDDEN', immutableCode: 'TASK_BUSINESS_UNIT_IMMUTABLE',
    immutableMessage: 'A unidade da tarefa não pode ser alterada.',
  };
  if (resource === 'calendar') return {
    invalidCode: 'CALENDAR_BUSINESS_UNIT_INVALID', invalidMessage: 'A unidade do evento é inválida.',
    forbiddenCode: 'CALENDAR_BUSINESS_UNIT_FORBIDDEN', immutableCode: 'CALENDAR_BUSINESS_UNIT_IMMUTABLE',
    immutableMessage: 'A unidade do evento não pode ser alterada.',
  };
  if (resource === 'projects') return {
    invalidCode: 'PROJECT_BUSINESS_UNIT_INVALID', invalidMessage: 'A unidade do projeto é inválida.',
    forbiddenCode: 'PROJECT_BUSINESS_UNIT_FORBIDDEN', immutableCode: 'PROJECT_BUSINESS_UNIT_IMMUTABLE',
    immutableMessage: 'A unidade do projeto não pode ser alterada.',
  };
  if (resource === 'purchases') return {
    invalidCode: 'PURCHASE_BUSINESS_UNIT_INVALID', invalidMessage: 'A unidade da compra é inválida.',
    forbiddenCode: 'PURCHASE_BUSINESS_UNIT_FORBIDDEN', immutableCode: 'PURCHASE_BUSINESS_UNIT_IMMUTABLE',
    immutableMessage: 'A unidade da compra não pode ser alterada.',
  };
  return {
    invalidCode: 'INVENTORY_BUSINESS_UNIT_INVALID', invalidMessage: 'A unidade do registro de estoque é inválida.',
    forbiddenCode: 'INVENTORY_BUSINESS_UNIT_FORBIDDEN', immutableCode: 'INVENTORY_BUSINESS_UNIT_IMMUTABLE',
    immutableMessage: 'A unidade do registro de estoque não pode ser alterada.',
  };
}
function normalizeCalendarTiming(resource: WorkspaceRecordResource, data: WorkspaceRecordData, current?: WorkspaceRecordData): WorkspaceRecordData {
  const merged = { ...(current ?? {}), ...data };
  if (resource !== 'calendar' || typeof merged.startAt !== 'string' || finiteNumber(merged.durationMin) === undefined) return data;
  const startEpochMs = Date.parse(merged.startAt);
  const durationMin = finiteNumber(merged.durationMin)!;
  return { ...data, startEpochMs, endEpochMs: startEpochMs + durationMin * 60_000 };
}
async function assertCalendarAvailability(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, patch: WorkspaceRecordData, id?: string, businessUnitIds?: string[]): Promise<void> {
  if (resource !== 'calendar') return;
  const current = id ? await app.workspaceRecords.get({ ...scope, resource, id }) : undefined;
  const appointment = { ...(current ?? {}), ...patch };
  if (appointment.status === 'cancelado' || appointment.status === 'concluido' || appointment.status === 'faltou') return;
  const start = typeof appointment.startAt === 'string' ? Date.parse(appointment.startAt) : Number.NaN;
  const duration = finiteNumber(appointment.durationMin);
  if (!Number.isFinite(start) || duration === undefined) return;
  const professionalId = typeof appointment.professionalId === 'string' ? appointment.professionalId : undefined;
  const professional = typeof appointment.professional === 'string' ? appointment.professional.trim().toLocaleLowerCase('pt-BR') : undefined;
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, {
    ...scope,
    resource,
    ...(businessUnitIds ? { businessUnitIds } : {}),
  });
  const conflict = records.some((item) => calendarAppointmentsConflict(
    { ...appointment, id, professionalId, professional, startAt: new Date(start).toISOString(), durationMin: duration },
    item,
  ));
  if (conflict) throw new WorkspaceRecordRouteError('CALENDAR_PROFESSIONAL_CONFLICT', 'Este profissional já possui um atendimento nesse horário.', 409);
}

export function calendarAppointmentsConflict(candidate: WorkspaceRecordData, existing: WorkspaceRecordData): boolean {
  const inactiveStatuses = new Set(['cancelado', 'concluido', 'faltou']);
  if (existing.id === candidate.id || inactiveStatuses.has(String(candidate.status)) || inactiveStatuses.has(String(existing.status))) return false;
  const candidateProfessionalId = typeof candidate.professionalId === 'string' ? candidate.professionalId : undefined;
  const sameProfessional = candidateProfessionalId
    ? existing.professionalId === candidateProfessionalId
    : typeof candidate.professional === 'string' && typeof existing.professional === 'string'
      && existing.professional.trim().toLocaleLowerCase('pt-BR') === candidate.professional.trim().toLocaleLowerCase('pt-BR');
  if (!sameProfessional) return false;
  const start = typeof candidate.startAt === 'string' ? Date.parse(candidate.startAt) : Number.NaN;
  const duration = finiteNumber(candidate.durationMin);
  const existingStart = typeof existing.startAt === 'string' ? Date.parse(existing.startAt) : Number.NaN;
  const existingDuration = finiteNumber(existing.durationMin);
  return Number.isFinite(start) && duration !== undefined && Number.isFinite(existingStart) && existingDuration !== undefined
    && start < existingStart + existingDuration * 60_000 && start + duration * 60_000 > existingStart;
}
async function assertProductIntegrity(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, patch: WorkspaceRecordData, id?: string): Promise<void> {
  if (resource !== 'products') return;
  const current = id ? await app.workspaceRecords.get({ ...scope, resource, id }) : undefined;
  assertProductStockMutation(current, patch);
  const data = { ...(current ?? {}), ...patch };
  if (typeof data.sku === 'string' && data.sku.trim()) {
    const normalized = data.sku.trim().toLocaleLowerCase('pt-BR');
    const records = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource });
    if (records.some((item) => item.id !== id && typeof item.sku === 'string' && item.sku.trim().toLocaleLowerCase('pt-BR') === normalized)) {
      throw new WorkspaceRecordRouteError('PRODUCT_SKU_CONFLICT', 'Já existe um produto com este SKU.', 409);
    }
  }
  const usesRetail = data.retailKind === 'variant' || data.retailKind === 'kit' || typeof data.parentProductId === 'string' || typeof data.variantLabel === 'string' || Array.isArray(data.kitItems) || (data.promotion !== null && typeof data.promotion === 'object');
  if (!usesRetail) return;
  const kind = data.retailKind ?? 'simple';
  if (kind === 'variant') {
    if (typeof data.parentProductId !== 'string' || typeof data.variantLabel !== 'string') throw new WorkspaceRecordRouteError('PRODUCT_VARIANT_PARENT_REQUIRED', 'Selecione o produto principal e informe a variação.', 422);
    if (data.parentProductId === id) throw new WorkspaceRecordRouteError('PRODUCT_VARIANT_SELF_REFERENCE', 'Uma variação não pode apontar para ela mesma.', 422);
    const parent = await app.workspaceRecords.get({ ...scope, resource, id: data.parentProductId });
    if (!parent || parent.catalogType === 'service' || parent.retailKind === 'kit' || parent.retailKind === 'variant') throw new WorkspaceRecordRouteError('PRODUCT_VARIANT_PARENT_INVALID', 'O produto principal selecionado não aceita variações.', 422);
  }
  if (kind === 'kit') {
    const items = Array.isArray(data.kitItems) ? data.kitItems as Array<{ productId?: unknown; quantity?: unknown }> : [];
    if (items.length === 0) throw new WorkspaceRecordRouteError('PRODUCT_KIT_ITEMS_REQUIRED', 'Adicione pelo menos um produto ao kit.', 422);
    const ids = items.map((item) => String(item.productId));
    if (new Set(ids).size !== ids.length || (id && ids.includes(id))) throw new WorkspaceRecordRouteError('PRODUCT_KIT_ITEMS_INVALID', 'O kit não pode repetir itens nem incluir ele mesmo.', 422);
    for (const componentId of ids) {
      const component = await app.workspaceRecords.get({ ...scope, resource, id: componentId });
      if (!component || component.catalogType === 'service' || component.retailKind === 'kit') throw new WorkspaceRecordRouteError('PRODUCT_KIT_COMPONENT_INVALID', 'Selecione somente produtos físicos simples ou variações para compor o kit.', 422);
    }
  }
  if (data.promotion && typeof data.promotion === 'object' && !Array.isArray(data.promotion)) {
    const promotion = data.promotion as Record<string, unknown>;
    if (Date.parse(String(promotion.startsAt)) >= Date.parse(String(promotion.endsAt))) throw new WorkspaceRecordRouteError('PRODUCT_PROMOTION_PERIOD_INVALID', 'O término da promoção deve ser posterior ao início.', 422);
    if (typeof data.price === 'number' && Number(promotion.price) > data.price) throw new WorkspaceRecordRouteError('PRODUCT_PROMOTION_PRICE_INVALID', 'O preço promocional não pode ser maior que o preço normal.', 422);
  }
}

export function assertProductStockMutation(current: WorkspaceRecordData | undefined, patch: WorkspaceRecordData): void {
  const merged = { ...(current ?? {}), ...patch };
  const stock = finiteNumber(merged.stock) ?? 0;
  if (current && Object.hasOwn(patch, 'stock') && stock !== (finiteNumber(current.stock) ?? 0)) {
    throw new WorkspaceRecordRouteError('PRODUCT_STOCK_MOVEMENT_REQUIRED', 'Altere o saldo por uma entrada, saída ou ajuste no módulo Estoque para manter o histórico auditável.', 422);
  }
  if (current && Object.hasOwn(patch, 'catalogType') && patch.catalogType !== current.catalogType) {
    throw new WorkspaceRecordRouteError('PRODUCT_CATALOG_TYPE_IMMUTABLE', 'O tipo não pode ser trocado depois do cadastro. Crie outro item para preservar vendas e movimentos anteriores.', 422);
  }
  if (merged.catalogType === 'service' && stock !== 0) {
    throw new WorkspaceRecordRouteError('PRODUCT_SERVICE_STOCK_UNSUPPORTED', 'Serviços não possuem estoque físico.', 422);
  }
  if (merged.retailKind === 'kit' && stock !== 0) {
    throw new WorkspaceRecordRouteError('PRODUCT_KIT_STOCK_DERIVED', 'O saldo de um kit é calculado pelos componentes e não pode ser informado separadamente.', 422);
  }
}
async function assertFinanceCatalogNameAvailable(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, data: WorkspaceRecordData, excludeId?: string) {
  if (!financeCatalogResources.has(resource) || typeof data.name !== 'string') return;
  const normalized = data.name.trim().toLocaleLowerCase('pt-BR');
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, { ...scope, resource });
  if (records.some((item) => item.id !== excludeId && typeof item.name === 'string' && item.name.trim().toLocaleLowerCase('pt-BR') === normalized)) {
    throw new WorkspaceRecordRouteError('FINANCE_CATALOG_NAME_CONFLICT', 'Já existe um item com este nome.', 409);
  }
}
async function assertSingletonResourceAvailable(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource) {
  if (!singletonResources.has(resource)) return;
  const records = await app.workspaceRecords.list({ ...scope, resource, page: 1, pageSize: 1 });
  if (records.total > 0) {
    throw new WorkspaceRecordRouteError('WORKSPACE_SINGLETON_CONFLICT', 'A configuração desta empresa já existe.', 409);
  }
}
async function assertResourceModule(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource) {
  const moduleId = requiredWorkspaceModuleForResource(resource);
  if (moduleId) await app.workspaceModuleAccess.assertEnabled(scope, moduleId);
}

async function assertWorkspaceModuleStateTransition(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  resource: WorkspaceRecordResource,
  data: WorkspaceRecordData,
  previous?: WorkspaceRecordData,
  audit?: { actorId: string; actorRole: string; requestId: string },
): Promise<void> {
  if (resource !== 'modules' || data.recordType !== 'module_state') return;
  if (typeof data.moduleId !== 'string' || typeof data.enabled !== 'boolean') {
    throw new WorkspaceRecordRouteError('WORKSPACE_MODULE_STATE_INVALID', 'Informe um módulo válido e se ele deve ficar ativo.', 422);
  }
  const featureKey = workspaceModuleFeatureKeys[data.moduleId];
  if (data.enabled && featureKey) {
    await app.billing.features.requireFeature({
      ...scope,
      featureKey,
      ...(audit ?? {}),
    });
  }
  if (data.enabled) {
    for (const dependency of workspaceModuleDependencies[data.moduleId] ?? []) {
      await app.workspaceModuleAccess.assertEnabled({ ...scope, ...(audit ?? {}) }, dependency);
    }
  }
  await new WorkspaceModuleAccessService(app.workspaceRecords, app.billing.features).assertStateTransition(
    scope,
    { moduleId: data.moduleId, enabled: data.enabled },
    previous && typeof previous.moduleId === 'string'
      ? {
          ...(typeof previous.id === 'string' ? { id: previous.id } : {}),
          moduleId: previous.moduleId,
        }
      : undefined,
  );
}

export function requiredWorkspaceModuleForResource(resource: WorkspaceRecordResource): string | undefined {
  if (resource === 'health-score-settings') return 'reports';

  // Recursos do núcleo do produto. Sem estas linhas, `GET /api/finance` não
  // passava por verificação de direito nenhuma: a matriz comercial era aplicada
  // apenas ao ATIVAR um módulo e ao esconder o menu, então quem chamasse a API
  // diretamente contornava a restrição inteira.
  return coreResourceModules[resource];
}

/** Recurso → módulo do produto. O direito vem da matriz, via o módulo. */
const coreResourceModules: Partial<Record<WorkspaceRecordResource, string>> = {
  finance: 'finance',
  'finance-categories': 'finance',
  'finance-cost-centers': 'finance',
  automations: 'automations',
  contracts: 'contracts',
};


export async function handleGetWorkspaceLayout(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const scope = resolveWorkspaceRecordScope(request.membershipContext);

  requirePermission(request, 'workspace:data:read', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });

  return successResponse(await getWorkspaceLayout(app, scope), request.id);
}

export async function handleSaveWorkspaceFavorites(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const favorites = sanitizeWorkspaceRecordData({ favorites: request.body }).favorites;
  if (!Array.isArray(favorites)) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_FAVORITES_INVALID',
      'Workspace favorites must be an array.',
    );
  }

  return saveWorkspacePatch(request, app, { favorites });
}

export async function handleSaveWorkspaceRecents(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const recents = sanitizeWorkspaceRecordData({ recents: request.body }).recents;
  if (!Array.isArray(recents)) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_RECENTS_INVALID',
      'Workspace recents must be an array.',
    );
  }

  return saveWorkspacePatch(request, app, { recents });
}

export async function handleSaveWorkspacePreferences(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const preferences = sanitizeWorkspaceRecordData({ preferences: request.body }).preferences;
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)) {
    throw new WorkspaceRecordRouteError(
      'WORKSPACE_PREFERENCES_INVALID',
      'Workspace preferences must be an object.',
    );
  }

  return saveWorkspacePatch(request, app, { preferences: preferences as Record<string, unknown> });
}

/**
 * F2-I3: os recursos que viraram domínio próprio (contacts, products, deals, contracts, pos-quotes,
 * pos-commission-rules, pos-commissions) respondem 410 RESOURCE_MOVED com o destino, para qualquer
 * perfil, depois da sessão e antes de consulta, corpo, módulo, acesso ou banco — sem devolver dado.
 */
export function gateMovedResource(request: FastifyRequest, resourceOverride?: string): void {
  requireAuthentication(request);
  const raw = resourceOverride ?? asObject(request.params).resource;
  if (typeof raw === 'string') assertWorkspaceResourceNotMoved(raw);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

type WorkspaceAutomationMutation = {
  scope: { tenantId: string; companyId: string };
  resource: WorkspaceRecordResource;
  operation: 'create' | 'update';
  record: WorkspaceRecordData;
  previous?: WorkspaceRecordData | undefined;
  actorId: string;
  requestId: string;
};


export function deriveWorkspaceAutomationEvent(input: Omit<WorkspaceAutomationMutation, 'scope' | 'actorId' | 'requestId'>): {
  event: string;
  entityId: string;
} | undefined {
  const entityId = typeof input.record.id === 'string' ? input.record.id : undefined;
  if (!entityId) return undefined;

  if (input.operation === 'create' && input.resource === 'contacts') {
    return { event: 'contact.created', entityId };
  }

  if (
    input.operation === 'update'
    && input.resource === 'deals'
    && !isWonDeal(input.previous)
    && isWonDeal(input.record)
  ) {
    return { event: 'deal.won', entityId };
  }

  if (input.resource === 'calendar' && input.record.status === 'faltou' && input.previous?.status !== 'faltou') {
    return { event: 'appointment.no_show', entityId };
  }

  if (
    input.resource === 'products'
    && !isLowStock(input.previous)
    && isLowStock(input.record)
  ) {
    return { event: 'inventory.low_stock', entityId };
  }

  return undefined;
}

export async function publishWorkspaceAutomationEvent(app: FastifyInstance, input: WorkspaceAutomationMutation): Promise<void> {
  const derived = deriveWorkspaceAutomationEvent(input);
  if (!derived) return;

  try {
    await app.automation.executeEvent(input.scope, {
      event: derived.event,
      idempotencyKey: `workspace:${derived.event}:${derived.entityId}`,
      payload: { entityId: derived.entityId },
      actorId: input.actorId,
    });
  } catch (error) {
    app.log.error({
      err: error,
      requestId: input.requestId,
      tenantId: input.scope.tenantId,
      companyId: input.scope.companyId,
      resource: input.resource,
      automationEvent: derived.event,
      entityId: derived.entityId,
    }, 'workspace automation event dispatch failed after record persistence');
  }
}

function isWonDeal(record: WorkspaceRecordData | undefined): boolean {
  if (!record) return false;
  return [record.columnId, record.columnTitle, record.stage, record.status]
    .some((value) => typeof value === 'string' && /(^|\b)(won|ganh|fechado ganho)/iu.test(value));
}

function isLowStock(record: WorkspaceRecordData | undefined): boolean {
  if (!record) return false;
  const stock = finiteNumber(record.stock ?? record.quantity);
  const minimum = finiteNumber(record.minStock ?? record.minimumStock);
  return stock !== undefined && minimum !== undefined && minimum > 0 && stock <= minimum;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * F2-FIX18/FIX19: recusas do gatilho finance_party_alive (migração 20261202003500). O código estável é
 * SQLSTATE 23503 + HINT fixo (DZ23_FINANCE_PARTY_DELETED / DZ23_FINANCE_PARTY_NOT_FOUND), lido direto do
 * erro do pg ou de `cause` (drizzle embrulha). O texto da mensagem NÃO conta (pode mudar).
 */
const FINANCE_PARTY_DELETED_HINT = 'DZ23_FINANCE_PARTY_DELETED';
const FINANCE_PARTY_NOT_FOUND_HINT = 'DZ23_FINANCE_PARTY_NOT_FOUND';

function hasPostgresHint(error: unknown, code: string, hint: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; hint?: unknown; cause?: { code?: unknown; hint?: unknown } };
  if (value.code === code && value.hint === hint) return true;
  return Boolean(value.cause && typeof value.cause === 'object' && value.cause.code === code && value.cause.hint === hint);
}

/** Pessoa do título excluída (422 FINANCE_PARTY_DELETED). */
export function isPartyDeleted(error: unknown): boolean {
  return hasPostgresHint(error, '23503', FINANCE_PARTY_DELETED_HINT);
}

function financePartyDeleted(): WorkspaceRecordRouteError {
  return new WorkspaceRecordRouteError('FINANCE_PARTY_DELETED', 'A pessoa deste título foi excluída. Escolha outra pessoa.', 422);
}

/**
 * Pessoa do título que não é desta empresa — de outra empresa ou inquilino, inexistente ou fora do formato
 * uuid (422 FINANCE_PARTY_NOT_FOUND).
 */
export function isPartyNotFound(error: unknown): boolean {
  return hasPostgresHint(error, '23503', FINANCE_PARTY_NOT_FOUND_HINT);
}

function financePartyNotFound(): WorkspaceRecordRouteError {
  return new WorkspaceRecordRouteError('FINANCE_PARTY_NOT_FOUND', 'A pessoa deste título não foi encontrada nesta empresa. Escolha outra pessoa.', 422);
}

function isPostgresCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return value.code === code || value.cause?.code === code;
}

async function saveWorkspacePatch(
  request: FastifyRequest,
  app: FastifyInstance,
  patch: Partial<WorkspaceLayout>,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);

  requirePermission(request, 'workspace:data:write', {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });

  const currentRecord = await getWorkspaceLayoutRecord(app, scope);
  const currentLayout = workspaceLayoutFromRecord(currentRecord);
  const nextLayout = normalizeWorkspaceLayout({
    ...currentLayout,
    ...patch,
    preferences: {
      ...currentLayout.preferences,
      ...(patch.preferences ?? {}),
    },
  });
  const data = {
    recordType: workspaceLayoutRecordType,
    layout: nextLayout,
  };

  if (currentRecord?.id && typeof currentRecord.id === 'string') {
    await app.workspaceRecords.update({
      ...scope,
      resource: workspaceLayoutResource,
      id: currentRecord.id,
      data,
      actorId: actor.id,
    });
  } else {
    await app.workspaceRecords.create({
      ...scope,
      resource: workspaceLayoutResource,
      data,
      actorId: actor.id,
    });
  }

  return successResponse(nextLayout, request.id);
}

async function getWorkspaceLayout(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
): Promise<WorkspaceLayout> {
  return workspaceLayoutFromRecord(await getWorkspaceLayoutRecord(app, scope));
}

async function getWorkspaceLayoutRecord(
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
): Promise<WorkspaceRecordData | undefined> {
  const records = await listAllWorkspaceRecordItems(app.workspaceRecords, {
    ...scope,
    resource: workspaceLayoutResource,
  });

  return records.find((item) => item.recordType === workspaceLayoutRecordType);
}

function workspaceLayoutFromRecord(record: WorkspaceRecordData | undefined): WorkspaceLayout {
  const layout = record?.layout;
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) {
    return emptyWorkspaceLayout;
  }

  return normalizeWorkspaceLayout(layout as Partial<WorkspaceLayout>);
}

function normalizeWorkspaceLayout(value: Partial<WorkspaceLayout>): WorkspaceLayout {
  return {
    favorites: Array.isArray(value.favorites) ? value.favorites : [],
    recents: Array.isArray(value.recents) ? value.recents : [],
    preferences: {
      ...emptyWorkspaceLayout.preferences,
      ...(value.preferences && typeof value.preferences === 'object' && !Array.isArray(value.preferences)
        ? value.preferences
        : {}),
    },
  };
}
