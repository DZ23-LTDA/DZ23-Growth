// Integration catalog contracts used by the frontend.

export type IntegrationCategory =
  | "productivity"
  | "communication"
  | "payments"
  | "documents"
  | "automation"
  | "ai"
  | "voice"
  | "crm"
  | "ecommerce"
  | "fiscal"
  | "marketing"
  | "developer";

export type IntegrationAuthKind = "oauth" | "api_key" | "webhook" | "hybrid";

export type IntegrationStatus =
  | "not_connected"
  | "connecting"
  | "connected"
  | "expired"
  | "error"
  | "requires_reconnect"
  | "advanced_mode";

export type IntegrationAvailability =
  | "operational"
  | "managed"
  | "catalog";

export type IntegrationScope = "company" | "tenant" | "platform";

export interface IntegrationPermission {
  id: string;
  label: string;
  description: string;
  scope?: string;
  sensitive?: boolean;
}

export interface OAuthProviderConfig {
  authorizationUrl?: string;
  scopes: string[];
  redirectPath: string; // "/settings/integrations/oauth/callback"
  usePkce?: boolean;
  docsUrl?: string;
}

export interface IntegrationProvider {
  id: string;                        // "google_calendar" | "meta_whatsapp" | ...
  name: string;                      // "Google Agenda"
  vendor: string;                    // "Google"
  category: IntegrationCategory;
  authKinds: IntegrationAuthKind[];  // ["oauth","api_key"]
  primaryAuth: IntegrationAuthKind;  // preferido
  shortDescription: string;
  longDescription?: string;
  permissions: IntegrationPermission[];
  oauth?: OAuthProviderConfig;
  advancedApiKey?: {
    label: string;
    placeholder: string;
    helpUrl?: string;
  };
  logoInitials: string;
  accent?: string;                   // classe tailwind ex.: "bg-primary/10"
  soon?: boolean;
  availability?: IntegrationAvailability;
  scope?: IntegrationScope;
  managementPath?: string;
  availabilityNote?: string;
}

export interface IntegrationConnection {
  id: string;
  providerId: string;
  status: IntegrationStatus;
  accountLabel?: string;             // "user@example.com"
  connectedBy?: string;              // "Maria (Owner)"
  connectedAt?: string;              // ISO
  lastSyncAt?: string;               // ISO
  expiresAt?: string;                // ISO
  grantedScopes?: string[];
  mode: "oauth" | "api_key" | "webhook";
  errorMessage?: string;
}

export type IntegrationAuditKind =
  | "connected"
  | "disconnected"
  | "reconnected"
  | "token_refreshed"
  | "sync_ok"
  | "sync_error"
  | "scope_changed"
  | "manual_key_added";

export interface IntegrationAuditEvent {
  id: string;
  providerId: string;
  kind: IntegrationAuditKind;
  message: string;
  actor?: string;
  at: string; // ISO
}

export const CATEGORY_LABELS: Record<IntegrationCategory, string> = {
  productivity: "Produtividade",
  communication: "Comunicação",
  payments: "Pagamentos",
  documents: "Documentos",
  automation: "Automação",
  ai: "IA",
  voice: "Voz",
  crm: "CRM",
  ecommerce: "E-commerce",
  fiscal: "Fiscal",
  marketing: "Marketing",
  developer: "Desenvolvedor",
};

export const STATUS_LABELS: Record<IntegrationStatus, string> = {
  not_connected: "Não conectada",
  connecting: "Conectando…",
  connected: "Conectada",
  expired: "Expirada",
  error: "Erro",
  requires_reconnect: "Requer reconexão",
  advanced_mode: "Modo avançado",
};

/** Metadados não sensíveis usados pela interface durante o OAuth com PKCE. */
export interface OAuthPkceState {
  providerId: string;
  /** Valor opaco enviado no `state` da URL do provider. */
  state: string;
  /** Hash SHA-256 do code_verifier (base64url). Nunca o verifier em si. */
  codeChallenge?: string;
  codeChallengeMethod?: "S256" | "plain";
  /** Escopos solicitados ao provider. */
  scopes?: string[];
  /** Caminho para redirecionar após o callback. */
  redirectTo?: string;
  /** Timestamp de criação (ms epoch) para expirar o estado. */
  createdAt: number;
  /** Fase visual usada pela tela de callback. */
  phase: "idle" | "authorizing" | "exchanging" | "success" | "error";
}
