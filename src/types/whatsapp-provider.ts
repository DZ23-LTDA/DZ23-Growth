// ============================================================================
// Multi-provider WhatsApp layer (Evolution API + Meta Cloud API).
// Types e contratos genéricos. Nenhuma chamada real acontece no frontend.
// ============================================================================

export type WhatsAppProvider = "evolution" | "meta_cloud";

export type WhatsAppDeliveryStatus =
  | "queued"
  | "sent"
  | "delivered"
  | "read"
  | "failed";

export type WhatsAppTemplateStatus =
  | "approved"
  | "pending"
  | "rejected"
  | "paused";

export interface WhatsAppConnection {
  id: string;
  provider: WhatsAppProvider;
  label: string;
  createdAt: string;
  /** Evolution: número conectado via QR. Meta Cloud: display name da linha. */
  displayNumber?: string;
  status: "disconnected" | "connecting" | "connected" | "error";

  // Evolution specific (opcionais)
  evolution?: {
    instanceName?: string;
    baseUrl?: string;
  };

  // Meta Cloud specific (opcionais — credenciais reais devem ir para o vault do backend)
  metaCloud?: {
    phoneNumberId?: string;
    wabaId?: string;
    verifyToken?: string;
    webhookUrl?: string;
    /** Marcador — token real NUNCA deve ser persistido em localStorage. */
    hasToken?: boolean;
  };
}

export interface WhatsAppTemplate {
  id: string;
  provider: WhatsAppProvider;
  name: string;
  language: string;
  category: "MARKETING" | "UTILITY" | "AUTHENTICATION";
  status: WhatsAppTemplateStatus;
  body: string;
  variables: string[];
  updatedAt: string;
}

export interface WhatsAppMessage {
  id: string;
  provider: WhatsAppProvider;
  connectionId: string;
  conversationId: string;
  direction: "in" | "out";
  type: "text" | "image" | "file" | "template";
  body: string;
  templateName?: string;
  status: WhatsAppDeliveryStatus;
  createdAt: string;
}

/** Formato interno único alimentado por qualquer provedor. */
export interface WhatsAppConversationRef {
  id: string;
  provider: WhatsAppProvider;
  connectionId: string;
  phoneNumber: string;
  lastInboundAt?: string;
}

/** Adapter conceitual — implementação real vive no backend. */
export interface WhatsAppAdapter {
  provider: WhatsAppProvider;
  sendText: (to: string, body: string) => Promise<{ id: string; status: WhatsAppDeliveryStatus }>;
  sendTemplate: (
    to: string,
    templateName: string,
    variables?: Record<string, string>,
  ) => Promise<{ id: string; status: WhatsAppDeliveryStatus }>;
  listTemplates: () => Promise<WhatsAppTemplate[]>;
}

/** Regra fixa da Meta: janela de atendimento de 24h após última mensagem do cliente. */
export const META_SESSION_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isWithinMetaWindow(lastInboundAt?: string): boolean {
  if (!lastInboundAt) return false;
  return Date.now() - new Date(lastInboundAt).getTime() < META_SESSION_WINDOW_MS;
}
