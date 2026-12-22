import {
  CreditCard,
  FileSignature,
  FileText,
  KanbanSquare,
  ListChecks,
  MessageSquare,
  Package,
  Receipt,
  ShoppingCart,
  Target,
  Truck,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import { CURRENT_PHASE, isAvailable, type ModuleEntry, type Phase } from "@/app/modules/types";
import { NEW_RECORD_TYPES, newRecordHref, type CanAccess, type NewRecordId } from "@/app/modules/shortcuts";
import { FINANCE_RESULT_LABEL, type SearchRecordType } from "@/services/search.service";

/**
 * Regras puras da paleta (F1-G2): o que entra em "Criar" e "Ir para" e como o termo casa.
 * Sem React, para testar e reaproveitar.
 */

/** Minúsculas e sem acento: "Início" casa com "inicio". */
export function normalizeTerm(value: string): string {
  return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-BR").trim();
}

/** Cada palavra digitada precisa aparecer em algum dos textos ("novo cli" → "Novo cliente"). */
export function matchesTerm(term: string, texts: readonly string[]): boolean {
  const words = normalizeTerm(term).split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = texts.map(normalizeTerm).join(" ");
  return words.every((word) => haystack.includes(word));
}

export interface PaletteCreateItem {
  id: NewRecordId;
  label: string;
  href: string;
  icon: LucideIcon;
}

/**
 * "Criar": os `NEW_RECORD_TYPES` (F1-G3) já disponíveis nesta fase, que a pessoa pode criar e cujo
 * módulo ela vê (`visible` vem do menu). Mesma lista e mesma ordem do menu "Novo".
 */
export function buildCreateItems(
  visible: readonly ModuleEntry[],
  term: string,
  can: CanAccess = () => true,
  phase: Phase = CURRENT_PHASE,
): PaletteCreateItem[] {
  const byId = new Map(visible.map((entry) => [entry.id, entry]));
  return NEW_RECORD_TYPES.flatMap((type) => {
    const entry = byId.get(type.moduleId);
    // F5-H3: o tipo que outro substitui nesta fase sai (a "Nova compra" dá lugar ao "Novo pedido de compra").
    if (!entry || !isAvailable(type.availableFrom, phase) || (type.supersededFrom && isAvailable(type.supersededFrom, phase)) || !can(type.access.resource, type.access.action)) return [];
    if (!matchesTerm(term, ["criar", type.label, entry.label, ...type.keywords])) return [];
    return [{ id: type.id, label: type.label, href: newRecordHref(type.id, entry.path), icon: entry.icon }];
  });
}

/** "Ir para": as telas do menu que a pessoa pode ver, na ordem do ramo. */
export function buildGoToItems(visible: readonly ModuleEntry[], term: string): ModuleEntry[] {
  return visible.filter((entry) => matchesTerm(term, [entry.label]));
}

export const SEARCH_TYPE_LABELS: Readonly<Record<SearchRecordType, { label: string; icon: LucideIcon }>> = {
  customer: { label: "Cliente", icon: Users },
  product: { label: "Produto", icon: Package },
  // F2-I4: `sale` é o documento de venda (`/dashboard/vendas?documento=`); a oportunidade é do funil.
  sale: { label: "Venda", icon: KanbanSquare },
  // F3-I8: é o título do razão (a receber ou a pagar); o nome vem da busca para os dois lugares dizerem a mesma coisa.
  finance: { label: FINANCE_RESULT_LABEL, icon: CreditCard },
  // F5-H3: `purchase` é o pedido de compra da F5 (por número e fornecedor).
  purchase: { label: "Pedido de compra", icon: ShoppingCart },
  contract: { label: "Contrato", icon: FileSignature },
  document: { label: "Documento", icon: FileText },
  task: { label: "Tarefa", icon: ListChecks },
  fiscal_document: { label: "Nota fiscal", icon: Receipt },
  conversation: { label: "Conversa", icon: MessageSquare },
  supplier: { label: "Fornecedor", icon: Truck },
  opportunity: { label: "Oportunidade", icon: Target },
  // F5-H3: ordem de serviço, por número e cliente.
  service_order: { label: "Ordem de serviço", icon: Wrench },
};

export function searchTypeLabel(type: string): { label: string; icon: LucideIcon } {
  return SEARCH_TYPE_LABELS[type as SearchRecordType] ?? { label: "Registro", icon: FileText };
}
