export type ClientStatus = "Lead" | "Ativo" | "Inativo";

export interface Client {
  id: string;
  name: string;
  phone?: string;
  email?: string;
  company?: string;
  document?: string;
  city?: string;
  status: ClientStatus;
  tags: string[];
  notes?: string;
  marketingConsent?: boolean;
  marketingConsentAt?: string;
  marketingOptOut?: boolean;
  marketingOptOutAt?: string;
  createdAt: string;
  skillFields?: Record<string, string>;
}

export interface Product {
  id: string;
  name: string;
  category: string;
  price: number;
  stock: number;
  minStock?: number;
  cost?: number;
  supplier?: string;
  sku: string;
  description?: string;
  imageUrl?: string;
  active: boolean;
  catalogType?: "product" | "service";
  retailKind?: "simple" | "variant" | "kit";
  parentProductId?: string | null;
  variantLabel?: string | null;
  kitItems?: Array<{ productId: string; quantity: number }> | null;
  promotion?: { label: string; price: number; startsAt: string; endsAt: string; status: "ativa" | "inativa" } | null;
  skillFields?: Record<string, string>;
}

export type TaskStatus =
  | "Pendente"
  | "Em andamento"
  | "Concluída"
  | "open"
  | "pending"
  | "in_progress"
  | "done"
  | "closed"
  | "completed";
export type TaskPriority =
  | "Alta"
  | "Média"
  | "Baixa"
  | "high"
  | "normal"
  | "medium"
  | "low"
  | "urgent";

/** A venda ou a conta a receber. */
export interface TaskCharge { kind: "venda" | "titulo"; id: string }

export interface Task {
  id: string;
  title: string;
  description?: string;
  clientId?: string;
  dealId?: string;
  owner: string;
  dueAt?: string;
  priority: TaskPriority;
  status: TaskStatus;
  type?: "sofia_human_handoff" | "sofia_sales_follow_up" | string;
  source?: "sofia" | "manual" | string;
  provider?: string;
  channelKey?: string;
  contactWaId?: string;
  contactName?: string;
  messageId?: string;
  sofiaMessageId?: string;
  intent?: string;
  reason?: string;
  nextAction?: string;
  summary?: string;
  customerSummary?: string;
  sofiaSummary?: string;
  createdByAgent?: string;
  /** A cobrança que resolveu a tarefa "Cobrança não gerada": a venda ou a conta a receber. */
  charge?: TaskCharge;
  contractId?: string;
  /** O mês da cobrança do contrato (AAAA-MM). */
  competence?: string;
  /** Uma cobrança feita à mão que pode ser a do mês: a tarefa pergunta. */
  question?: TaskCharge & { number?: number; amountCents?: number; date?: string };
}

export type WhatsappStatus = "disconnected" | "connecting" | "connected";
export type WhatsappMode = "sofia" | "human" | "hybrid";

export type WaMessageStatus = "queued" | "sent" | "delivered" | "read" | "failed";
export type WaMessageType = "text" | "image" | "file";
export type WaAssignee = "me" | "sofia" | null;

export interface WaMessage {
  id: string;
  direction: "in" | "out";
  body: string;
  type: WaMessageType;
  status: WaMessageStatus;
  createdAt: string;
  mediaName?: string;
  mediaDataUrl?: string;
  mediaMime?: string;
  mediaAssetId?: string;
}

export interface WaConversation {
  id: string;
  contactName: string;
  phoneNumber: string;
  provider?: "meta_whatsapp" | "evolution";
  channelKey?: string;
  lastMessageAt: string;
  unreadCount: number;
  assignedTo: WaAssignee;
  messages: WaMessage[];
}

export interface WhatsappInstance {
  status: WhatsappStatus;
  number?: string;
  lastSync?: string;
  mode: WhatsappMode;
  queue: string[];
  quickReplies: { id: string; shortcut: string; message: string }[];
  conversations: WaConversation[];
}

export interface AppSettings {
  brandName: string;
  primaryColor: string;
  logoDataUrl?: string;
}
