export type AutomationScope = {
  tenantId: string;
  companyId: string;
};

export type AutomationTemplateStatus = 'active' | 'paused';
export type AutomationRuleStatus = 'draft' | 'active' | 'paused';
export type AutomationRunStatus = 'queued' | 'running' | 'success' | 'failed' | 'skipped' | 'dead_letter';
export type AutomationAuditAction = 'rule_created' | 'rule_updated' | 'rule_deleted' | 'rule_test_requested' | 'run_recorded';
export type AutomationExecutorKind = 'native_backend';
export type AutomationCapability =
  | 'crm'
  | 'messaging'
  | 'finance'
  | 'calendar'
  | 'documents'
  | 'inventory'
  | 'scheduler';

export type AutomationTrigger = {
  type: 'workspace_event' | 'schedule' | 'webhook_event';
  event: string;
  source: string;
};

export type AutomationAction = {
  type: 'create_task' | 'notify_team' | 'record_follow_up' | 'backend_webhook';
  target: string;
  label: string;
};

export type AutomationCondition = {
  field: string;
  operator: 'equals' | 'not_equals' | 'contains' | 'exists';
  value?: string | number | boolean | undefined;
};

export type AutomationTemplate = {
  key: string;
  name: string;
  description: string;
  domain: 'crm' | 'support' | 'operations';
  version: number;
  status: AutomationTemplateStatus;
  category: 'sales' | 'support' | 'finance' | 'operations';
  audience: string;
  tags: string[];
  requiredCapabilities: AutomationCapability[];
  permissions: string[];
  riskLevel: 'low' | 'medium' | 'high' | 'critical';
  cost: { currency: 'BRL'; monthlyFixed: number; costUnitsPerRun: number; note: string };
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  executor: {
    kind: AutomationExecutorKind;
    backendMediated: true;
  };
};

export type AutomationTemplateInstallation = {
  template: AutomationTemplate;
  rule: AutomationRule;
  installed: boolean;
  activationStatus: 'active' | 'configuration_required';
  missingCapabilities: AutomationCapability[];
};

export type AutomationEventInput = {
  event: string;
  idempotencyKey: string;
  payload: Record<string, string | number | boolean | null>;
  actorId: string;
};

export type AutomationEventResult = {
  event: string;
  idempotencyKey: string;
  duplicate: boolean;
  matchedRules: number;
  successfulRuns: number;
  failedRuns: number;
};

export type AutomationRule = {
  id: string;
  templateKey: string;
  version: number;
  name: string;
  description?: string;
  status: AutomationRuleStatus;
  trigger: AutomationTrigger;
  actions: AutomationAction[];
  conditions: AutomationCondition[];
  executor: AutomationTemplate['executor'];
  lastRunAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type AutomationRun = {
  id: string;
  ruleId: string;
  templateKey: string;
  status: AutomationRunStatus;
  mode: 'diagnostic_only' | 'backend_mediated';
  adapter: AutomationExecutorKind;
  message: string;
  blockerCode?: string;
  startedAt: string;
  finishedAt: string;
};

export type AutomationAuditEvent = {
  id: string;
  action: AutomationAuditAction;
  ruleId?: string;
  runId?: string;
  actorId: string;
  at: string;
  details: Record<string, unknown>;
};

export type AutomationRuleCreateInput = {
  templateKey: string;
  name: string;
  description?: string | undefined;
  status: AutomationRuleStatus;
  trigger?: AutomationTrigger | undefined;
  actions?: AutomationAction[] | undefined;
  conditions?: AutomationCondition[] | undefined;
  actorId: string;
};

export type AutomationRuleUpdateInput = {
  id: string;
  name?: string | undefined;
  description?: string | undefined;
  status?: AutomationRuleStatus | undefined;
  trigger?: AutomationTrigger | undefined;
  actions?: AutomationAction[] | undefined;
  conditions?: AutomationCondition[] | undefined;
  actorId: string;
};
