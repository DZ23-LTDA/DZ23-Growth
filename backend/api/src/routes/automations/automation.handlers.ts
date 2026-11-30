import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import {
  automationCompanyQuerySchema,
  automationEventBodySchema,
  automationIdParamsSchema,
  automationTemplateParamsSchema,
  automationRunsQuerySchema,
  createAutomationRuleBodySchema,
  updateAutomationRuleBodySchema,
} from './automation.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

export async function handleListAutomationTemplates(request: FastifyRequest, app: FastifyInstance) {
  const scope = resolveAutomationScope(request, 'workspace:data:read');
  const availableCapabilities = await app.automationCapabilities(scope);
  return successResponse(app.automation.listTemplates().map((template) => {
    const missingCapabilities = template.requiredCapabilities.filter((capability) => !availableCapabilities.includes(capability));
    return {
      ...template,
      availability: {
        ready: template.status === 'active' && missingCapabilities.length === 0,
        availableCapabilities,
        missingCapabilities,
      },
    };
  }), request.id);
}

export async function handleInstallAutomationTemplate(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const { templateKey } = automationTemplateParamsSchema.parse(request.params);
  return successResponse(await app.automation.installTemplate(scope, {
    templateKey,
    actorId: actor.id,
    availableCapabilities: await app.automationCapabilities(scope),
  }), request.id);
}

export async function handleListAutomationRules(request: FastifyRequest, app: FastifyInstance) {
  const scope = resolveAutomationScope(request, 'workspace:data:read');
  return successResponse(await app.automation.listRules(scope), request.id);
}

export async function handleCreateAutomationRule(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const body = createAutomationRuleBodySchema.parse(request.body);

  if (body.status === 'active') {
    app.automation.assertTemplateCanActivate(body.templateKey, await app.automationCapabilities(scope));
  }

  return successResponse(await app.automation.createRule(scope, {
    ...body,
    actorId: actor.id,
  }), request.id);
}

export async function handleUpdateAutomationRule(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const { id } = automationIdParamsSchema.parse(request.params);
  const body = updateAutomationRuleBodySchema.parse(request.body);

  if (body.status === 'active') {
    await app.automation.assertRuleCanActivate(scope, id, await app.automationCapabilities(scope));
  }

  return successResponse(await app.automation.updateRule(scope, {
    id,
    ...body,
    actorId: actor.id,
  }), request.id);
}

export async function handleDeleteAutomationRule(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const { id } = automationIdParamsSchema.parse(request.params);
  await app.automation.deleteRule(scope, { id, actorId: actor.id });
  return successResponse({ deleted: true }, request.id);
}

export async function handleTestAutomationRule(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const { id } = automationIdParamsSchema.parse(request.params);

  return successResponse(await app.automation.testRule(scope, {
    id,
    actorId: actor.id,
  }), request.id);
}

export async function handleListAutomationRuns(request: FastifyRequest, app: FastifyInstance) {
  const query = automationRunsQuerySchema.parse(request.query);
  const scope = resolveAutomationScope(request, 'workspace:data:read');

  return successResponse(await app.automation.listRuns(scope, query.ruleId), request.id);
}

export async function handleExecuteAutomationEvent(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const scope = resolveAutomationScope(request, 'workspace:data:write');
  const body = automationEventBodySchema.parse(request.body);
  return successResponse(await app.automation.executeEvent(scope, { ...body, actorId: actor.id }), request.id);
}

function resolveAutomationScope(
  request: FastifyRequest,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const query = automationCompanyQuerySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);

  requirePermission(request, permission, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    scope: 'company',
  });

  return scope;
}
