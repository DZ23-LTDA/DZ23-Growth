import type { FiscalEnvironment, FiscalStatus } from "./api";
import { STATUS_PRESENTATION, WAITING_STATUSES, type StatusTone } from "./status-presentation";

// F4-J1: o texto usa a cor do texto (verde/âmbar sobre o fundo tingido ficava abaixo de 4,5:1 no tema claro); a cor da situação vai no ícone.
const TONE_CLASSES: Record<StatusTone, { badge: string; icon: string }> = {
  success: { badge: "bg-success/10 text-foreground", icon: "text-success" },
  danger: { badge: "bg-danger/10 text-foreground", icon: "text-danger" },
  warning: { badge: "bg-warning/10 text-foreground", icon: "text-warning" },
  info: { badge: "bg-info/10 text-foreground", icon: "text-info" },
  neutral: { badge: "bg-muted text-foreground", icon: "" },
};

export function FiscalStatusBadge({ status }: { status: FiscalStatus }) {
  const view = STATUS_PRESENTATION[status];
  const Icon = view.icon;
  const tone = TONE_CLASSES[view.tone];
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${tone.badge}`}>
      <Icon className={`${WAITING_STATUSES.includes(status) ? "size-3.5 animate-spin" : "size-3.5"} ${tone.icon}`.trim()} aria-hidden="true" />
      {view.label}
    </span>
  );
}

const SEAL_TEXT: Partial<Record<FiscalEnvironment, string>> = {
  simulacao: "Simulação — sem valor fiscal",
  homologacao: "Homologação — sem valor fiscal",
};

/** Selo fixo: simulação e homologação nunca valem como nota fiscal. Em produção não há selo. */
export function FiscalEnvironmentSeal({ environment }: { environment: FiscalEnvironment }) {
  const text = SEAL_TEXT[environment];
  if (!text) return null;
  return <span className="inline-flex items-center rounded-md border border-warning/40 bg-warning/10 px-1.5 py-0.5 text-xs font-medium text-foreground">{text}</span>;
}