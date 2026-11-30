import type { SofiaChannelRoute } from '../orchestrator/index.js';
import type { SofiaChannelInboundEvent, SofiaChannelMessage } from '../channels/index.js';
import type { SofiaContextItem } from '../memory/sofia-memory.types.js';
import type { SofiaMultimodalArtifacts } from './multimodal/index.js';

export type SofiaEnterpriseDomainModule =
  | 'customers'
  | 'products'
  | 'contracts'
  | 'financial'
  | 'appointments'
  | 'crm'
  | 'documents'
  | 'billing'
  | 'tickets'
  | 'workflow'
  | 'support';

export type SofiaEnterpriseIntent =
  | 'sales'
  | 'support'
  | 'billing'
  | 'scheduling'
  | 'contract'
  | 'finance'
  | 'document'
  | 'operations'
  | 'human_handoff'
  | 'unknown';

export type SofiaEnterpriseToolName =
  | 'check_license'
  | 'search_memory'
  | 'read_workspace_records'
  | 'create_crm_task'
  | 'route_channel'
  | 'log_conversation'
  | 'enqueue_human'
  | 'remember_conversation'
  | 'send_channel_reply'
  | 'send_whatsapp_reply';

export type SofiaEnterprisePlanStep = {
  tool: SofiaEnterpriseToolName;
  reason: string;
};

export type SofiaProjectProfile = {
  project: string;
  brandName: string;
  audience: string;
  positioning: string;
  primaryGoal: string;
  tone: string;
  offers: string[];
  hardLimits: string[];
  handoffTriggers: string[];
};

export type SofiaEnterpriseInput = {
  event: SofiaChannelInboundEvent;
  message: SofiaChannelMessage;
  requestId?: string;
  deferInboundCommit?: boolean;
};

export type SofiaEnterpriseDecision =
  | {
      action: 'reply';
      replyText: string;
      route: SofiaChannelRoute;
      intent: SofiaEnterpriseIntent;
      confidence: number;
      context: SofiaContextItem[];
      plan: SofiaEnterprisePlanStep[];
      artifacts?: SofiaMultimodalArtifacts;
      llm?: Pick<SofiaLlmGenerateResult, 'provider' | 'model' | 'usage'>;
      auditStatus: 'answered';
    }
  | {
      action: 'handoff';
      replyText: string;
      route: SofiaChannelRoute;
      intent: SofiaEnterpriseIntent;
      confidence: number;
      reason: 'requested_human' | 'low_confidence' | 'unsupported_media' | 'sensitive_intent' | 'auto_reply_disabled' | 'license_denied';
      context: SofiaContextItem[];
      plan: SofiaEnterprisePlanStep[];
      artifacts?: SofiaMultimodalArtifacts;
      auditStatus: 'queued_human';
    }
  | {
      action: 'skip';
      reason: 'duplicate' | 'route_not_found' | 'no_message_text' | 'missing_channel_key';
      auditStatus: 'skipped';
    };

export type SofiaLlmMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
};

export type SofiaLlmGenerateInput = {
  messages: SofiaLlmMessage[];
  tenantId?: string;
  companyId?: string;
  temperature?: number;
  maxTokens?: number;
  /**
   * Ask the provider itself to guarantee a JSON body. Prompting for JSON and
   * parsing hopefully is not the same thing: the provider can enforce it.
   */
  responseFormat?: 'json';
};

export type SofiaLlmGenerateResult = {
  text: string;
  provider: 'deepseek' | 'ollama' | 'ollama_cloud' | 'disabled';
  model?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reportedCostUsdMicros?: number;
  };
};

export type SofiaLlmProvider = {
  generate(input: SofiaLlmGenerateInput): Promise<SofiaLlmGenerateResult>;
};
