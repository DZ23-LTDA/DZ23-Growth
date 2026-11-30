/**
 * Contratos TypeScript preparatórios para as novas áreas de Settings.
 * Nenhum dado real vive aqui — apenas os shapes que a API futura deverá
 * expor. As telas consomem stores locais tipados por estes contratos.
 */

export type SessionDeviceKind = "desktop" | "mobile" | "tablet" | "unknown";

export interface UserSession {
  id: string;
  device: SessionDeviceKind;
  userAgent: string;
  ipAddress: string;
  location?: string;
  createdAt: string;
  lastActiveAt: string;
  current: boolean;
}

export type ApiKeyScope =
  | "read"
  | "write"
  | "admin"
  | "billing"
  | "reports"
  | "webhooks";

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  createdAt: string;
  lastUsedAt?: string;
  expiresAt?: string;
  revoked: boolean;
}

export type WebhookEvent =
  | "lead.created"
  | "lead.updated"
  | "deal.stage_changed"
  | "invoice.paid"
  | "invoice.overdue"
  | "message.received"
  | "task.completed"
  | "contract.signed";

export type WebhookStatus = "active" | "paused" | "failing";

export interface WebhookEndpoint {
  id: string;
  url: string;
  description?: string;
  events: WebhookEvent[];
  status: WebhookStatus;
  secretPrefix: string;
  createdAt: string;
  lastDeliveryAt?: string;
  failureCount: number;
}

export interface PwaCapabilities {
  installable: boolean;
  installed: boolean;
  serviceWorkerActive: boolean;
  updateAvailable: boolean;
  cacheStorageMb?: number;
}

export interface PushChannelStatus {
  supported: boolean;
  permission: "default" | "granted" | "denied" | "unsupported";
  subscribed: boolean;
  endpoint?: string;
  createdAt?: string;
}
