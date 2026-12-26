import type { PublicScope } from '../../../shared/src/public-scopes.js';

export type DeveloperApiKeyEnvironment = 'sandbox' | 'production';

/** F7-C2: o que a API REST v1 acrescentou ao que uma chave pode pedir. */
const API_V1_KEY_PERMISSIONS = ['sales:read', 'sales:write', 'receivables:read', 'inventory:read', 'fiscal:read'] as const satisfies readonly PublicScope[];

/** F7-LOTE-IA: quem usa a chave. Escolhido ao criar e fixo (o banco recusa a troca). Aplicativo autorizado por OAuth é sempre assistente. */
export const DEVELOPER_API_KEY_USAGE_KINDS = ['ia', 'sistema'] as const;
export type DeveloperApiKeyUsageKind = (typeof DEVELOPER_API_KEY_USAGE_KINDS)[number];

export type DeveloperApiKeyPermission =
  | 'contacts:read' | 'contacts:write'
  | 'products:read' | 'products:write'
  | 'deals:read' | 'deals:write'
  | 'invoices:read' | 'invoices:write'
  | 'whatsapp:send' | 'webhooks:manage' | 'modules:read' | 'reports:read' | 'gym:checkin'
  | 'sofia:message'
  | (typeof API_V1_KEY_PERMISSIONS)[number];

/** A mesma lista, para conferir o que a tela manda. Todos os nomes estão em `PUBLIC_SCOPES`, que diz o que cada um alcança no perfil. */
export const DEVELOPER_API_KEY_PERMISSIONS = [
  'contacts:read', 'contacts:write', 'products:read', 'products:write', 'deals:read', 'deals:write', 'invoices:read', 'invoices:write',
  'whatsapp:send', 'webhooks:manage', 'modules:read', 'reports:read', 'gym:checkin', 'sofia:message', ...API_V1_KEY_PERMISSIONS,
] as const satisfies readonly (DeveloperApiKeyPermission & PublicScope)[];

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
  expiresAt?: Date;
  lastUsedAt?: Date;
  /** Por quem a chave responde: vale pelo acesso desta pessoa. */
  createdBy: string;
  /** Quem recebeu o segredo que vale agora. Só ela muda o que a chave pode. */
  secretHeldBy: string;
  usageKind: DeveloperApiKeyUsageKind;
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
