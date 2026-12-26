export type SofiaChannelProvider =
  | 'meta_whatsapp'
  | 'evolution'
  | 'web_chat'
  | 'public_api';

export type SofiaRouteStatus = 'active' | 'inactive' | 'archived';

export type SofiaChannelRoute = {
  id: string;
  /** SEG-13: pessoa logada no chat interno (da sessão, nunca do corpo). Ausente nos canais. */
  actorId?: string;
  provider: SofiaChannelProvider;
  channelKey: string;
  displayName?: string;
  tenantId: string;
  companyId?: string;
  project: string;
  qdrantCollection: string;
  autoReplyEnabled: boolean;
  businessHours?: Record<string, unknown>;
  status: SofiaRouteStatus;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type SofiaManagedRouteInput = {
  provider: SofiaChannelProvider;
  channelKey: string;
  displayName: string;
  tenantId: string;
  companyId: string;
  project: string;
  qdrantCollection: string;
  status: 'active' | 'archived';
};

export type SofiaConversationDirection = 'in' | 'out' | 'analysis';

export type SofiaConversationLogInput = {
  tenantId: string;
  companyId?: string;
  project: string;
  contactWaId: string;
  direction: SofiaConversationDirection;
  messageId: string;
  messageType?: string;
  intent?: string;
  confidence?: number;
  provider?: string;
  status?: string;
  latencyMs?: number;
  rawEventHash?: string;
  llmProvider?: string;
  llmModel?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reportedCostUsdMicros?: number;
};

export type SofiaConversationLog = SofiaConversationLogInput & {
  id: string;
  messageType: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type SofiaHumanQueueInput = {
  tenantId: string;
  companyId?: string;
  project: string;
  contactWaId: string;
  contactName?: string;
  messageId: string;
  messageText?: string;
  reason: 'sensitive_intent' | 'low_confidence' | 'outside_business_hours' | 'error' | 'manual_review';
  intent?: string;
  confidence?: number;
  status?: 'pending' | 'assigned' | 'resolved' | 'dismissed';
};

export type SofiaHumanQueueItem = SofiaHumanQueueInput & {
  id: string;
  status: 'pending' | 'assigned' | 'resolved' | 'dismissed';
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type SofiaOrchestratorHealth = {
  status: 'connected' | 'fallback' | 'unavailable';
  repository: 'drizzle' | 'in-memory' | 'unavailable';
  databaseStatus: 'connected' | 'disconnected';
  cacheTtlSeconds: number;
  checkedAt: string;
  error?: 'SOFIA_ORCHESTRATOR_UNAVAILABLE';
};

export type SofiaOrchestratorRepository = {
  resolveRoute(provider: SofiaChannelProvider, channelKey: string): Promise<SofiaChannelRoute | undefined>;
  resolveRouteForScope(provider: SofiaChannelProvider, channelKey: string, tenantId: string, companyId: string): Promise<SofiaChannelRoute | undefined>;
  saveManagedRoute(input: SofiaManagedRouteInput): Promise<SofiaChannelRoute>;
  hasConversationLog(messageId: string, direction: SofiaConversationDirection | undefined, tenantId: string): Promise<boolean>;
  logConversation(input: SofiaConversationLogInput): Promise<SofiaConversationLog>;
  enqueueHuman(input: SofiaHumanQueueInput): Promise<SofiaHumanQueueItem>;
  health(): Promise<SofiaOrchestratorHealth>;
  shutdown(): Promise<void>;
};
