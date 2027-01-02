export type DeveloperApiKeyEnvironment = 'sandbox' | 'production';

export type DeveloperApiKeyPermission =
  | 'contacts:read' | 'contacts:write'
  | 'products:read' | 'products:write'
  | 'deals:read' | 'deals:write'
  | 'invoices:read' | 'invoices:write'
  | 'whatsapp:send' | 'webhooks:manage'
  | 'modules:read' | 'reports:read' | 'gym:checkin';

export type DeveloperApiKeyScope = { tenantId: string; companyId: string };

export type DeveloperApiKeyRecord = DeveloperApiKeyScope & {
  id: string;
  name: string;
  description?: string;
  environment: DeveloperApiKeyEnvironment;
  prefix: string;
  maskedToken: string;
  tokenDigest: string;
  permissions: DeveloperApiKeyPermission[];
  ipAllowlist: string[];
  active: boolean;
  /** Suspensa pela recuperação da conta de quem a criou: só o dono da empresa religa. */
  recoverySuspendedAt?: Date | undefined;
  expiresAt?: Date;
  lastUsedAt?: Date;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type DeveloperApiKeyAuditAction =
  | 'key.created' | 'key.updated' | 'key.toggled' | 'key.rotated' | 'key.revoked'
  | 'key.authenticated' | 'key.denied';

export type DeveloperApiKeyAuditEvent = {
  id: string;
  tenantId?: string;
  companyId?: string;
  apiKeyId?: string;
  actorId?: string;
  action: DeveloperApiKeyAuditAction;
  outcome: 'success' | 'denied';
  reasonCode?: string;
  requestId: string;
  permission?: DeveloperApiKeyPermission;
  sourceIpHash?: string;
  channelKeyHash?: string;
  routeTenantId?: string;
  routeCompanyId?: string;
  occurredAt: Date;
};

export type DeveloperApiKeyPrincipal = DeveloperApiKeyScope & {
  apiKeyId: string;
  environment: DeveloperApiKeyEnvironment;
  permissions: DeveloperApiKeyPermission[];
};
