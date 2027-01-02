export type DeveloperEnvironment = "sandbox" | "production";

export type ApiKeyPermission =
  | "contacts:read" | "contacts:write"
  | "products:read" | "products:write"
  | "deals:read" | "deals:write"
  | "invoices:read" | "invoices:write"
  | "whatsapp:send"
  | "webhooks:manage"
  | "modules:read"
  | "reports:read"
  | "gym:checkin";

export interface ApiKey {
  id: string;
  name: string;
  description?: string;
  environment: DeveloperEnvironment;
  prefix: string; // dz23_test_ or dz23_live_
  maskedToken: string; // e.g. dz23_test_***abcd
  permissions: ApiKeyPermission[];
  ipAllowlist: string[];
  active: boolean;
  /** Suspensa pela recuperação da conta de quem a criou: só o dono da empresa religa. */
  waitingOwner?: boolean;
  expiresAt?: string;
  lastUsedAt?: string;
  createdAt: string;
  /** Quem criou ainda não protegeu a conta: a chave para em `stopsAt`. Vazio: não para. */
  creatorProtection?: { stopsAt: string | null; stopped: boolean; waitingNotice?: boolean };
}

export type WebhookEventName =
  | "contact.created" | "contact.updated" | "contact.deleted"
  | "product.created" | "product.updated" | "product.deleted"
  | "deal.created" | "deal.updated" | "deal.won" | "deal.lost"
  | "task.created" | "task.completed"
  | "invoice.created" | "invoice.paid"
  | "sale.created" | "stock.low"
  | "appointment.created"
  | "whatsapp.message.received" | "whatsapp.message.sent"
  | "document.signed"
  | "sofia.insight.created"
  | "module.activated" | "module.deactivated";

export interface WebhookEndpoint {
  id: string;
  name: string;
  url: string;
  events: WebhookEventName[];
  secretMasked: string;
  active: boolean;
  environment: DeveloperEnvironment;
  retryPolicy: "none" | "linear" | "exponential";
  timeoutMs: number;
  headers: Record<string, string>;
  createdAt: string;
  lastDeliveryAt?: string;
}

export interface WebhookDelivery {
  id: string;
  webhookId: string;
  event: WebhookEventName;
  status: number;
  ok: boolean;
  durationMs: number;
  payload: unknown;
  responseSnippet?: string;
  createdAt: string;
}

export type ApiLogType = "request" | "webhook" | "auth" | "error";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiLog {
  id: string;
  type: ApiLogType;
  method?: HttpMethod;
  endpoint: string;
  status: number;
  latencyMs: number;
  environment: DeveloperEnvironment;
  apiKeyId?: string;
  apiKeyName?: string;
  payloadSummary?: string;
  error?: string;
  createdAt: string;
}

export interface ApiEndpointDoc {
  method: HttpMethod;
  path: string;
  description: string;
  permissions: ApiKeyPermission[];
  requestExample?: unknown;
  responseExample?: unknown;
  errors?: { code: number; message: string }[];
}

export interface ApiTesterRequest {
  method: HttpMethod;
  endpoint: string;
  headers: Record<string, string>;
  body?: string;
  environment: DeveloperEnvironment;
}

export interface ApiTesterResponse {
  status: number;
  durationMs: number;
  body: unknown;
  curl: string;
}

export interface SdkExample {
  language: "javascript" | "python" | "curl";
  label: string;
  auth: string;
  request: string;
  webhookVerification: string;
}
