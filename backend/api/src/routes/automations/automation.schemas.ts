import { z } from 'zod';

export const automationCompanyQuerySchema = z.object({
  companyId: z.string().trim().min(1).optional(),
});

export const automationRunsQuerySchema = automationCompanyQuerySchema.extend({
  ruleId: z.string().trim().uuid().optional(),
});

export const automationIdParamsSchema = z.object({
  id: z.string().trim().uuid(),
});

export const automationTemplateParamsSchema = z.object({ templateKey: z.string().trim().min(1).max(120) });

export const automationEventBodySchema = z.object({
  event: z.string().trim().min(1).max(160),
  idempotencyKey: z.string().trim().min(8).max(200),
  payload: z.record(z.string(), z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()])).default({}),
}).strict();

const triggerSchema = z.object({
  type: z.enum(['workspace_event', 'schedule', 'webhook_event']),
  event: z.string().trim().min(1).max(160),
  source: z.string().trim().min(1).max(160),
}).strict();

const actionSchema = z.object({
  type: z.enum(['create_task', 'notify_team', 'record_follow_up', 'backend_webhook']),
  target: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(240),
}).strict();

const conditionSchema = z.object({
  field: z.string().trim().min(1).max(160),
  operator: z.enum(['equals', 'not_equals', 'contains', 'exists']),
  value: z.union([z.string().max(500), z.number().finite(), z.boolean()]).optional(),
}).strict();

export const createAutomationRuleBodySchema = z.object({
  templateKey: z.string().trim().min(1).max(120),
  name: z.string().trim().min(2).max(160),
  description: z.string().trim().max(1000).optional(),
  status: z.enum(['draft', 'active', 'paused']).default('draft'),
  trigger: triggerSchema.optional(),
  actions: z.array(actionSchema).min(1).max(20).optional(),
  conditions: z.array(conditionSchema).max(20).optional(),
}).strict();

export const updateAutomationRuleBodySchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  description: z.string().trim().max(1000).optional(),
  status: z.enum(['draft', 'active', 'paused']).optional(),
  trigger: triggerSchema.optional(),
  actions: z.array(actionSchema).min(1).max(20).optional(),
  conditions: z.array(conditionSchema).max(20).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, {
  message: 'At least one automation rule field is required.',
});

export type CreateAutomationRuleBody = z.infer<typeof createAutomationRuleBodySchema>;
export type UpdateAutomationRuleBody = z.infer<typeof updateAutomationRuleBodySchema>;
