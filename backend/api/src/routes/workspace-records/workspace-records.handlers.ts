import { forgetRecordMemory } from '../../ai/sofia/memory/forget-record-memory.js';
import { knowledgeArticleChanged } from '../../ai/sofia/memory/knowledge-article-text.js';
import { successResponse } from '../../core/responses.js';
import { RbacPolicyEvaluator, requireAuthentication, requirePermission } from '../../security/index.js';
import {
  parseWorkspaceRecordResource,
  listAllWorkspaceRecordItems,
  resolveWorkspaceRecordScope,
  sanitizeWorkspaceRecordData,
  validateWorkspaceDomainRecord,
  WorkspaceModuleAccessService,
  UNIT_SCOPED_RESOURCES,
  workspaceModuleDependencies,
  workspaceModuleFeatureKeys,
} from '../../workspace-records/index.js';
import { conversationErasePorts } from '../../composition/sofia/sofia-forget.executor.js';
import { PrivacyEraseJobs, assertConversationRecordFree, sofiaMediaOfMessages, erasedByRequest, loosensConversation } from '../../privacy/subject-requests/index.js';
import { WorkspaceRecordRouteError } from './workspace-records.errors.js';
import { ResourceMovedError, assertWorkspaceResourceNotMoved, assertWorkspaceResourceWritable, isF3MovedWorkspaceResource } from '../../workspace-records/moved-resources.js';
import { projectModuleStates } from '../../workspace-records/module-state-projection.js';
import { AccessDeniedError, filterByAccess, requireAccess, requireAnyAccess, requireWorkspaceAccess, requireWorkspaceActionFirst, workspaceAccessTarget, workspaceListAccess } from '../../access-control/require-access.js';
import { AccessContextError } from '../../access-control/access.service.js';
import { auditHook, auditSinkOf } from '../../audit-trail/audit-writer.js';
import { recordAuditEvent } from '../../audit-trail/workspace-record-audit.js';
import {
  workspaceRecordIdParamsSchema,
  workspaceRecordBulkMutationSchema,
  workspaceRecordListQuerySchema,
  workspaceRecordParamsSchema,
  workspaceRecordWriteQuerySchema,
} from './workspace-records.schemas.js';
import { hiddenRecord, requireWorkspaceRecordAccess } from '../../access-control/record-access.js';
import { accessResourceFor } from '../../access-control/workspace-resource-map.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { WorkspaceLayout } from '../../workspace-records/personal-layout.js';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  WorkspaceRecordData,
  WorkspaceRecordListResult,
  WorkspaceRecordResource,
  WorkspaceRecordWriteTransaction,
} from '../../workspace-records/index.js';

export async function handleListWorkspaceRecords(
  request: FastifyRequest,
  app: FastifyInstance,
  resourceOverride?: WorkspaceRecordResource,
): Promise<SuccessResponse<WorkspaceRecordListResult>> {
  // F2-I3: recurso movido → 410 RESOURCE_MOVED antes de ler consulta, corpo ou banco.
  gateMovedResource(request, resourceOverride);
  const resource = resourceOverride ?? parseWorkspaceRecordResource(
    workspaceRecordParamsSchema.parse(request.params).resource,
  );
  // FIX-F6-RISCO: empresa, papel, módulo e perfil são conferidos ANTES do formato da consulta; daqui só se lê o `companyId`.
  const scope = resolveWorkspaceRecordScope(request.membershipContext, requestedCompanyId(request.query));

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
  if (listAccess.mode === 'denied' && resource !== 'modules') throw listAccess.error;
  const query = workspaceRecordListQuerySchema.parse(request.query);
  if (listAccess.mode === 'denied') {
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

/** O `companyId` cru da consulta (se veio), para conferir a empresa antes de validar o resto. */
function requestedCompanyId(query: unknown): string | undefined {
  const value = asObject(query).companyId;
  if (value === undefined) return undefined;
  return Array.isArray(value) ? String(value[0] ?? '') : String(value);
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

  if (!record) throw recordNotFound();
  assertRecordUnitAccess(request, resource, record, 'view', recordNotFound);
  await requireWorkspaceRecordAccess(request, resource, 'view', record, recordNotFound);

  return successResponse(resource === 'products' ? await projectProductStock(app, scope, request, record) : record, request.id);
}

/**
 * F1-D3: quem pode ver o HISTÓRICO de um registro (`GET /api/audit/records/:resource/:recordId`).
 * As mesmas barreiras do detalhe (RBAC `workspace:data:read`, módulo, unidade, e o perfil com
 * `view` NAQUELE registro: dono, conta bancária, centro de custo). Escopo: sempre a empresa da
 * sessão. Registro que não existe mais (excluído) não tem dono nem conta para conferir: só quem vê
 * o recurso inteiro (sem "só os seus", sem escopo e sem restrição de unidade — FIX-F5-O2: em recurso por unidade, sessão
 * sem unidade só conta como "sem restrição" para o dono ou numa empresa sem unidades) recebe o histórico;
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
  // F3-C5: o financeiro antigo foi cortado — o histórico do título fica no razão
  // (/api/audit/records/fin_documents/:id); aqui, 410 sem ler o registro antigo.
  if (isF3MovedWorkspaceResource(resource)) throw new ResourceMovedError(resource);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, 'workspace:data:read', { ...scope, scope: 'company' });
  await assertResourceModule(app, scope, resource);

  const notFound = () => new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Registro não encontrado.', 404);
  const record = await app.workspaceRecords.get({ ...scope, resource, id });
  if (record) {
    assertRecordUnitAccess(request, resource, record, 'view', notFound);
    await requireWorkspaceRecordAccess(request, resource, 'view', record, notFound);
    return { ...scope, resource, id };
  }

  if (UNIT_SCOPED_RESOURCES.has(resource) && effectiveBusinessUnitIds(request).length > 0) throw notFound();
  // `all` = vê todo o recurso: sem "só os seus", sem escopo de conta/centro e as duas direções do financeiro.
  if ((await workspaceListAccess(request, resource)).mode !== 'all') throw notFound();
  // FIX-F5-O2 (o mesmo M1 da OS e da agenda): sessão SEM unidade não é "sem restrição de unidade" numa empresa que tem
  // unidades — o registro excluído pode ter sido de qualquer unidade e não há como conferir. Só o dono (empresa inteira)
  // ou a empresa sem nenhuma unidade recebem o histórico; o resto, o 404 de sempre.
  if (UNIT_SCOPED_RESOURCES.has(resource) && !(await sessionIsOwner(request)) && await app.inventoryStock.hasBusinessUnits(scope)) throw notFound();
  return { ...scope, resource, id };
}

/** O perfil da sessão é o do dono (empresa inteira)? Sem perfil na sessão → não (falha fechada). */
async function sessionIsOwner(request: FastifyRequest): Promise<boolean> {
  try {
    return (await request.server.access.forRequest(request)).isOwner === true;
  } catch (error) {
    if (error instanceof AccessContextError) return false;
    throw error;
  }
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
  // F5-L1: compras e agenda não gravam mais no JSON antigo (410 com o caminho novo), depois do perfil e antes do corpo.
  assertWorkspaceResourceWritable(resource);
  let body = validateWorkspaceDomainRecord(resource, withoutServerOnlyKeys(sanitizeWorkspaceRecordData(request.body)), 'create');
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
  // F5-L1: compras e agenda não gravam mais no JSON antigo (410 com o caminho novo), depois do perfil e antes do corpo.
  assertWorkspaceResourceWritable(resource);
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
  if (!previous) throw await missingRecord(app, scope, resource, id);
  assertRecordUnitAccess(request, resource, previous, 'edit', recordNotFound);
  // F1-C3: edit no registro anterior E no resultado (não move para fora do escopo nem do dono).
  await requireWorkspaceRecordAccess(request, resource, 'edit', previous, recordNotFound);
  await requireWorkspaceAccess(request, resource, 'edit', { ...previous, ...body });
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
  // SEG-13: o que a Sofia lê do artigo mudou (texto ou publicação): o treino antigo deixa de valer, no registro e no índice.
  // A marca de treinado é do servidor: a que vier na edição não vale.
  const staleArticle = resource === 'knowledge' && knowledgeArticleChanged(previous, { ...previous, ...body });
  if (resource === 'knowledge') {
    const { trainedAt: _trainedAt, memoryDocumentId: _memoryDocumentId, ...edited } = body;
    body = staleArticle ? { ...edited, trainedAt: null, memoryDocumentId: null } : edited;
  }

  const audit = recordAudit(request, app);
  let record: WorkspaceRecordData | undefined;
  try {
    // F1-D3: record.update (só os campos alterados) na mesma transação da edição.
    record = await app.workspaceRecords.update({
      ...scope, resource, id, data: body, actorId: actor.id,
      beforeWrite: async (transaction) => {
        if (resource === 'whatsapp' && loosensConversation(previous, { ...previous, ...body })) await assertConversationRecordFree(app, transaction as DatabaseTransaction, scope, previous);
      },
      afterWrite: async (updated, current, transaction) => {
        // R-SEG-19: a mensagem que sai da conversa não volta, e o vínculo com a pessoa é o que a protege.
        if (resource === 'whatsapp' && loosensConversation(current, updated)) {
          const partyIds = await assertConversationRecordFree(app, transaction as DatabaseTransaction | undefined, scope, current);
          const kept = new Set(messageIdsOf(updated));
          await queueConversationErase(app, transaction as DatabaseTransaction | undefined, scope, { messageIds: messageIdsOf(current).filter((messageId) => !kept.has(messageId)), partyIds, actorId: actor.id, memory: false });
        }
        await audit.write([recordAuditEvent('update', resource, updated, current)], transaction);
      },
    });
    if (record) await audit.ensure(() => [recordAuditEvent('update', resource, record!, previous)]);
  } catch (error) {
    if (resource === 'modules' && body.recordType === 'module_state' && isPostgresCode(error, '23505')) throw new WorkspaceRecordRouteError('WORKSPACE_MODULE_STATE_CONFLICT', 'Este módulo já possui uma configuração nesta empresa.', 409);
    if (resource === 'calendar' && isPostgresCode(error, '23P01')) throw new WorkspaceRecordRouteError('CALENDAR_PROFESSIONAL_CONFLICT', 'Este profissional já possui um atendimento nesse horário.', 409);
    if (resource === 'whatsapp' && isLockConflict(error)) throw concurrentChange();
    throw error;
  }

  if (!record) throw await missingRecord(app, scope, resource, id);
  if (staleArticle) await forgetStaleMemory(request, app, scope.tenantId, resource, previous);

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
  // F5-L1: compras e agenda não gravam mais no JSON antigo (410 com o caminho novo), depois do perfil e antes do banco.
  assertWorkspaceResourceWritable(resource);
  await assertResourceModule(app, scope, resource);
  const previous = await app.workspaceRecords.get({ ...scope, resource, id });
  if (!previous) throw await missingRecord(app, scope, resource, id);
  assertRecordUnitAccess(request, resource, previous, 'delete', recordNotFound);
  await requireWorkspaceRecordAccess(request, resource, 'delete', previous, recordNotFound);

  const audit = recordAudit(request, app);
  let memoryQueued = false;
  const deleted = await app.workspaceRecords.delete({
    ...scope,
    resource,
    id,
    actorId: actor.id,
    // As pessoas antes da conversa, na ordem do pedido do titular: um espera o outro.
    beforeWrite: async (transaction) => {
      if (resource === 'whatsapp') await assertConversationRecordFree(app, transaction as DatabaseTransaction, scope, previous);
    },
    // F1-D3: record.delete na mesma transação da exclusão.
    afterWrite: async (current, transaction) => {
      if (resource === 'whatsapp') {
        const partyIds = await assertConversationRecordFree(app, transaction as DatabaseTransaction | undefined, scope, current);
        const messageIds = messageIdsOf(current);
        const memory = messageIds.length > MEMORY_NOW;
        const queued = await queueConversationErase(app, transaction as DatabaseTransaction | undefined, scope, { messageIds, partyIds, actorId: actor.id, memory });
        memoryQueued = queued && memory;
      }
      await audit.write([recordAuditEvent('delete', resource, undefined, current)], transaction);
    },
  }).catch((error: unknown) => { throw resource === 'whatsapp' && isLockConflict(error) ? concurrentChange() : error; });
  if (deleted) await audit.ensure(() => [recordAuditEvent('delete', resource, undefined, previous)]);

  if (!deleted) throw await missingRecord(app, scope, resource, id);

  if (!memoryQueued) await forgetStaleMemory(request, app, scope.tenantId, resource, previous);
  return successResponse({ deleted: true, id }, request.id);
}

/** Conversa que um pedido do titular já apagou não é "não encontrada": a resposta diz o que houve, e repetir dá a mesma. */
async function missingRecord(app: FastifyInstance, scope: { tenantId: string; companyId: string }, resource: WorkspaceRecordResource, id: string): Promise<WorkspaceRecordRouteError> {
  if (resource === 'whatsapp' && await erasedByRequest(app, scope, id)) {
    return new WorkspaceRecordRouteError('PRIVACY_RECORD_ERASED', 'Esta conversa já foi apagada a pedido da pessoa. Atualize a lista: não há mais nada a fazer.', 409);
  }
  return recordNotFound();
}

const isLockConflict = (error: unknown): boolean => ['40P01', '40001', '55P03'].some((code) => isPostgresCode(error, code));
const concurrentChange = () => new WorkspaceRecordRouteError('CONCURRENT_UPDATE', 'Esta conversa está sendo alterada agora por outro pedido, então nada foi mudado. Espere alguns segundos e tente de novo.', 409);

/** Mensagens que a exclusão ainda apaga da memória na hora; acima disso, a fila do apagamento faz por partes. */
const MEMORY_NOW = 500;
const messageIdsOf = (record: WorkspaceRecordData): string[] => (Array.isArray(record.messages) ? record.messages as Array<{ id?: unknown } | null> : [])
  .map((message) => message?.id).filter((messageId): messageId is string => typeof messageId === 'string' && messageId !== '');
/** O que sai depois, pela fila, na mesma transação: os arquivos que o cliente mandou nestas mensagens e, na conversa longa, a memória delas. */
async function queueConversationErase(app: FastifyInstance, transaction: DatabaseTransaction | undefined, scope: { tenantId: string; companyId: string },
  { messageIds, partyIds, actorId, memory }: { messageIds: string[]; partyIds: string[]; actorId: string; memory: boolean }): Promise<boolean> {
  if (transaction === undefined || messageIds.length === 0) return false;
  const fileIds = await sofiaMediaOfMessages(transaction, scope, messageIds);
  if (!memory && fileIds.length === 0) return false;
  return await new PrivacyEraseJobs(app.database, conversationErasePorts(app)).create(transaction, { scope, requestId: null, messageIds: memory ? messageIds : [], partyIds, fileIds, actorId }) !== null;
}

/** SEG-13: a exclusão ou a edição já valeu; índice fora do ar vira aviso, e a Sofia confere o registro antes de usar o item. */
async function forgetStaleMemory(request: FastifyRequest, app: FastifyInstance, tenantId: string, resource: WorkspaceRecordResource, record: WorkspaceRecordData): Promise<void> {
  try {
    await forgetRecordMemory(app.aiMemory, tenantId, resource, record);
  } catch (error) {
    request.log.warn({ event: 'sofia_memory_forget_failed', resource, recordId: record.id, errorType: error instanceof Error ? error.name : typeof error }, 'Changed or deleted record is still in the memory index.');
  }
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
    throw recordNotFound();
  }
  const action = body.operation === 'delete' ? 'delete' : 'edit';
  for (const record of selected) assertRecordUnitAccess(request, 'tasks', record!, action, recordNotFound);
  for (const record of selected) await requireWorkspaceRecordAccess(request, 'tasks', action, record!, recordNotFound);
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

/** O 404 das rotas de registro genérico: igual para o inexistente e para o que está fora do alcance. */
const recordNotFound = () => new WorkspaceRecordRouteError('WORKSPACE_RECORD_NOT_FOUND', 'Workspace record was not found.', 404);

/** Unidade de um registro LIDO do banco: fora do alcance, responde como inexistente. Registro com unidade inválida segue 422. */
function assertRecordUnitAccess(request: FastifyRequest, resource: WorkspaceRecordResource, record: WorkspaceRecordData, action: AccessAction, notFound: () => Error): void {
  try {
    assertUnitScopedRecordAccess(request, resource, record, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 403) throw error;
    throw hiddenRecord(notFound(), { code: 'BUSINESS_UNIT_DENIED', resource: accessResourceFor(resource), action });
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

  // Recursos do núcleo do produto. Sem estas linhas, a rota genérica do recurso não
  // passava por verificação de direito nenhuma: a matriz comercial era aplicada
  // apenas ao ATIVAR um módulo e ao esconder o menu, então quem chamasse a API
  // diretamente contornava a restrição inteira. (F3-C5: o financeiro antigo saiu daqui;
  // as rotas dele respondem 410 antes de qualquer conferência.)
  return coreResourceModules[resource];
}

/** Recurso → módulo do produto. O direito vem da matriz, via o módulo. */
const coreResourceModules: Partial<Record<WorkspaceRecordResource, string>> = {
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

  // J2-D3: o menu é da pessoa da sessão, nunca de quem o pedido disser.
  return successResponse(await app.workspaceRecords.readLayout({ ...scope, userId: requireAuthentication(request).id }), request.id);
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
 * F3-C5: o financeiro antigo (títulos, categorias e centros de custo em JSON) também, com o destino no
 * financeiro novo; as rotas dele recusam já no `onRequest` (plugins/public-workspace-records.ts).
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

/** Situação do negócio ou da etapa (CRM: aberta, ganha, perdida; funil antigo: new, qualified, proposal, won, lost). */
const DEAL_SITUATION: Readonly<Record<string, 'aberta' | 'ganha' | 'perdida'>> = Object.freeze({
  ganha: 'ganha', won: 'ganha', perdida: 'perdida', lost: 'perdida', aberta: 'aberta', open: 'aberta', new: 'aberta', qualified: 'aberta', proposal: 'aberta',
});

/**
 * FIX-REV-C: negócio ganho pela SITUAÇÃO, como na Saúde do cliente. A do negócio (`status`) ganha ou perdida decide; aberta, vale a da
 * etapa (`stageKind`, ou a coluna fixa do funil antigo). Sem nenhuma situação cadastrada, a automação continua valendo pelo nome
 * da etapa, com a palavra inteira ("Ganho", "Fechado ganho", "Closed won") e sem negação nem perda ("Não ganho", "Ganho ou perdido").
 */
function isWonDeal(record: WorkspaceRecordData | undefined): boolean {
  if (!record) return false;
  const situationOf = (value: unknown) => (typeof value === 'string' ? DEAL_SITUATION[value.trim().toLowerCase()] : undefined);
  const own = situationOf(record.status);
  if (own === 'ganha' || own === 'perdida') return own === 'ganha';
  const stage = situationOf(record.stageKind) ?? situationOf(record.columnId) ?? situationOf(record.stage);
  if (stage ?? own) return stage === 'ganha';
  return [record.columnId, record.columnTitle, record.stage, record.status].some((value) => typeof value === 'string' && wonByName(value));
}

function wonByName(name: string): boolean {
  const words = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/u);
  return words.some((word) => /^(?:won|ganh(?:o|a|os|as|ou|amos|aram))$/u.test(word)) && !words.some((word) => /^(?:nao|nunca|sem|quase|not|no|perd.*|lost)$/u.test(word));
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

function isPostgresCode(error: unknown, code: string): boolean {
  if (!error || typeof error !== 'object') return false;
  const value = error as { code?: unknown; cause?: { code?: unknown } };
  return value.code === code || value.cause?.code === code;
}

/**
 * J2-D10: guardar os próprios atalhos pede só o acesso de leitura à empresa: a escrita fica presa ao registro da pessoa da sessão. O
 * cadastro inicial (`initialOnboarding`), que é da empresa, continua pedindo a escrita de dados da empresa.
 */
async function saveWorkspacePatch(
  request: FastifyRequest,
  app: FastifyInstance,
  patch: Partial<WorkspaceLayout>,
): Promise<SuccessResponse<WorkspaceLayout>> {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  const context = { tenantId: scope.tenantId, companyId: scope.companyId, scope: 'company' as const };

  requirePermission(request, 'workspace:data:read', context);
  const canWriteCompany = new RbacPolicyEvaluator().evaluate(actor, 'workspace:data:write', {
    ...context,
    ...(request.membershipContext ? { membershipContext: request.membershipContext } : {}),
  }).allowed;

  return successResponse(await app.workspaceRecords.saveLayout({ ...scope, userId: actor.id, patch, canWriteCompany }), request.id);
}
