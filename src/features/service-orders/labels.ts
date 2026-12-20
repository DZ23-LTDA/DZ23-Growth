import type { ServiceOrderStatus } from "./api";

/** Endereços das ordens de serviço (a junção do router liga as rotas) e das telas vizinhas. */
export const OS_PATH = "/dashboard/ordens-de-servico";
/** FIX-O11C: modelos de checklist da OS (dentro das ordens de serviço, sem item no menu principal). */
export const CHECKLIST_TEMPLATES_PATH = `${OS_PATH}/modelos-de-checklist`;
export const osPath = (id: string): string => `${OS_PATH}/${encodeURIComponent(id)}`;
export const AGENDA_PATH = "/dashboard/agenda";
/** A venda faturada abre no detalhe de Vendas, onde está o botão "Emitir nota" (F4). */
export const saleLink = (id: string): string => `/dashboard/vendas?documento=${encodeURIComponent(id)}`;

export const STATUS_LABELS: Record<ServiceOrderStatus, string> = {
  aberta: "Aberta",
  agendada: "Agendada",
  em_execucao: "Em execução",
  aguardando_aceite: "Aguardando aceite",
  concluida: "Concluída",
  faturada: "Faturada",
  cancelada: "Cancelada",
};

/** Plural dos contadores e filtros. */
export const COUNTER_LABELS: Record<ServiceOrderStatus, string> = {
  aberta: "Abertas",
  agendada: "Agendadas",
  em_execucao: "Em execução",
  aguardando_aceite: "Aguardando aceite",
  concluida: "Concluídas",
  faturada: "Faturadas",
  cancelada: "Canceladas",
};
