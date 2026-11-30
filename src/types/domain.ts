import type { LucideIcon } from "lucide-react";

export type Trend = "up" | "down" | "flat";

export interface StatMetric {
  label: string;
  value: string;
  change: string;
  trend: Trend;
}

export interface RevenuePoint {
  month: string;
  revenue: number;
  expenses: number;
}

export type DealPriority = "Alta" | "Média" | "Baixa";

export type DealEventType =
  | "created"
  | "moved"
  | "updated"
  | "won"
  | "lost"
  | "note"
  | "task"
  | "checklist";

export interface DealEvent {
  id: string;
  type: DealEventType;
  message: string;
  at: string; // ISO
}

export interface DealChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface PipelineDeal {
  id: string;
  company: string;
  contact: string;
  phone: string;
  value: number;
  source: string;
  probability: number;
  owner: string;
  priority: DealPriority;
  lastInteraction: string;
  nextTask?: string;
  hasWhatsapp?: boolean;
  notes?: string;
  clientId?: string;
  productIds?: string[];
  tags?: string[];
  customFields?: Record<string, string>;
  checklist?: DealChecklistItem[];
  events?: DealEvent[];
}


export interface PipelineColumn {
  id: string;
  title: string;
  accent: string;
  deals: PipelineDeal[];
}

export interface Contact {
  id: string;
  name: string;
  company: string;
  channel: "WhatsApp" | "Chat";
  stage: string;
  lastSeen: string;
  revenue: number;
}

export interface Conversation {
  id: string;
  customer: string;
  channel: string;
  priority: "Alta" | "Média" | "Baixa";
  status: string;
  lastMessage: string;
  sentiment: string;
}

export interface SofiaMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AutomationFlow {
  id: string;
  name: string;
  trigger: string;
  steps: number;
  runs: number;
  status: "Ativa" | "Rascunho" | "Pausada";
}

export interface IntegrationCard {
  id: string;
  name: string;
  description: string;
  status: "mock" | "ready" | "planned";
  icon: LucideIcon;
}

export interface Invoice {
  id: string;
  customer: string;
  amount: number;
  status: "Pago" | "Pendente" | "Atrasado";
  dueDate: string;
}