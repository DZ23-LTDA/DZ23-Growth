import { AlertTriangle, Ban, CheckCircle2, CircleHelp, Clock, Loader2, ShieldAlert, XCircle, type LucideIcon } from "lucide-react";

import type { FiscalStatus } from "./api";

export type StatusTone = "success" | "danger" | "warning" | "info" | "neutral";

export interface StatusPresentation {
  label: string;
  tone: StatusTone;
  icon: LucideIcon;
}

/**
 * Estado da nota com cor E texto (e ícone): ninguém depende só da cor. Os rótulos são os do plano (F4-I1); o que o
 * emissor ainda não confirmou nunca aparece como "Autorizada".
 */
export const STATUS_PRESENTATION: Readonly<Record<FiscalStatus, StatusPresentation>> = {
  rascunho: { label: "Rascunho", tone: "neutral", icon: Clock },
  enviando: { label: "Enviando…", tone: "info", icon: Loader2 },
  processando: { label: "Processando…", tone: "info", icon: Loader2 },
  autorizada: { label: "Autorizada", tone: "success", icon: CheckCircle2 },
  rejeitada: { label: "Rejeitada — veja o motivo", tone: "danger", icon: XCircle },
  denegada: { label: "Denegada — veja o motivo", tone: "danger", icon: ShieldAlert },
  erro_envio: { label: "Não enviada — veja o motivo", tone: "danger", icon: XCircle },
  cancelamento_pendente: { label: "Cancelamento em andamento", tone: "warning", icon: Loader2 },
  cancelada: { label: "Cancelada", tone: "neutral", icon: Ban },
  situacao_incerta: { label: "Situação incerta — consultando", tone: "warning", icon: CircleHelp },
  em_contingencia: { label: "Em contingência", tone: "warning", icon: AlertTriangle },
};

/** Estados em que o emissor ainda não deu a resposta final (a tela anima o ícone e o servidor reconsulta). */
export const WAITING_STATUSES: readonly FiscalStatus[] = ["enviando", "processando", "cancelamento_pendente"];