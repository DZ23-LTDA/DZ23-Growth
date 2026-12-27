export const integrationProviderIds = [
  "meta_whatsapp",
  "evolution",
  "focus_nfe",
  "stripe",
  "resend",
  "smtp",
  "google_workspace",
  "deepseek",
  "ollama_cloud",
  // F3-E1: credenciais POR EMPRESA dos provedores de cobrança (DEC-57; Rulings E2/E3/E4).
  "pix_bcb",
  "parceiro_asaas",
  "stripe_connect",
  // F4-D5 (DEC-69): chave de API do emissor fiscal principal, por empresa (a URL do serviço vem do ambiente).
  "open_notas_br",
  // F7-A6: lojas e marketplaces (GOAL §13). Os mesmos nomes de MARKETPLACE_IDS (marketplaces/marketplace.port.ts).
  "mercado_livre",
  "shopee",
  "nuvemshop",
  "tray",
  "shopify",
  "loja_integrada",
  "hotmart",
] as const;

export type IntegrationProviderId = (typeof integrationProviderIds)[number];

export interface IntegrationScope {
  tenantId: string;
  companyId: string;
}

export interface IntegrationCredentialInput {
  apiKey: string;
  baseUrl?: string;
}

export interface IntegrationRuntimeCredential {
  apiKey: string;
  baseUrl?: string;
  /**
   * F4-FIX-DS-D (item 7): identidade da conexão e da credencial gravada (`<id da conexão>:<SHA-256 do envelope cifrado e
   * da URL>`, 32 hex). Muda quando a credencial ou a URL são gravadas de novo; nunca deriva do segredo em claro.
   */
  connectionRef: string;
}

export type IntegrationCredentialSet = Readonly<Record<string, string>>;

export interface IntegrationCredentialSetInput {
  credentials: IntegrationCredentialSet;
  baseUrl?: string;
}

export interface IntegrationRuntimeCredentialSet {
  credentials: IntegrationCredentialSet;
  baseUrl?: string;
}

export interface EncryptedCredentialEnvelope {
  version: 1;
  algorithm: "AES-256-GCM";
  keyId: string;
  salt: string;
  iv: string;
  ciphertext: string;
  authTag: string;
}

export type IntegrationConnectionStatus = "connected" | "pending_verification" | "error";

export interface IntegrationConnectionRecord extends IntegrationScope {
  id: string;
  providerId: IntegrationProviderId;
  credential: EncryptedCredentialEnvelope;
  baseUrl?: string;
  /** F7-ON-AUTO: conta no emissor ligada pelo DZ23. Presente = a pessoa não troca, testa nem remove a conexão. */
  managedAccountId?: string;
  status: IntegrationConnectionStatus;
  lastTestedAt: Date;
  lastErrorCode?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IntegrationConnectionView extends IntegrationScope {
  id: string;
  providerId: IntegrationProviderId;
  status: IntegrationConnectionStatus;
  /** Ligada pelo DZ23: aparece na lista, sem botão de trocar nem de remover. */
  managed: boolean;
  baseUrl?: string;
  lastTestedAt: string;
  lastErrorCode?: string;
  createdAt: string;
  updatedAt: string;
  webhookPath?: string;
}

export type IntegrationAuditOperation =
  | "save"
  | "test"
  | "disconnect"
  | "list_workflows"
  | "list_executions"
  | "invoke_webhook"
  | "list_channels"
  | "send_message"
  | "search_resources"
  | "create_page"
  | "list_contacts"
  | "list_deals"
  | "upsert_contact"
  | "list_persons"
  | "upsert_person"
  | "list_products"
  | "list_orders"
  | "list_customers"
  | "list_payments"
  | "upsert_customer"
  | "send_email"
  | "generate_ai"
  | "get_payment"
  | "get_order"
  | "create_pix"
  | "create_payment"
  | "list_payment_links"
  | "create_payment_link"
  | "list_sales"
  | "list_companies"
  | "get_service_invoice"
  | "process_webhook"
  | "sync_tracking"
  | "dispatch_tracking_command"
  | "query_data_verification"
  | "create_enrollment_token"
  | "reconcile_managed_device"
  | "dispatch_device_command"
  | "remove_managed_device";
export type IntegrationAuditOutcome = "success" | "failure";

export interface IntegrationAuditEvent extends IntegrationScope {
  actorId: string;
  providerId: IntegrationProviderId;
  operation: IntegrationAuditOperation;
  outcome: IntegrationAuditOutcome;
  connectionId?: string;
  errorCode?: string;
  occurredAt: Date;
}

export interface IntegrationAuditRecorder {
  record(event: IntegrationAuditEvent): Promise<void>;
}

export interface IntegrationValidationContext {
  providerId: IntegrationProviderId;
  apiKey: string;
  baseUrl?: string;
  signal: AbortSignal;
  /** F4-D5: empresa que está conectando (o `open_notas_br` confere a chave contra o CNPJ dela). */
  scope?: IntegrationScope;
}

export interface IntegrationCredentialSetValidationContext {
  providerId: IntegrationProviderId;
  credentials: IntegrationCredentialSet;
  baseUrl?: string;
  signal: AbortSignal;
  /** F4-D5: empresa que está conectando. */
  scope?: IntegrationScope;
}

export interface IntegrationValidationResult {
  accountLabel?: string;
  /** Meta: o telefone que ela diz ser do phoneNumberId. */
  phoneNumber?: string;
}

export type IntegrationValidator = (
  context: IntegrationValidationContext,
) => Promise<IntegrationValidationResult>;

export type IntegrationCredentialSetValidator = (
  context: IntegrationCredentialSetValidationContext,
) => Promise<IntegrationValidationResult>;
