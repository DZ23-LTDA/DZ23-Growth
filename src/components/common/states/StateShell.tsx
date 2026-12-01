import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type StateTone = "neutral" | "info" | "warning" | "danger" | "success";

// F1-B3: cores de estado vêm dos tokens da B1 (contraste AA nos dois temas), não de
// amber/emerald fixos que não acompanhavam o tema escuro.
const TONE_STYLES: Record<StateTone, { ring: string; bg: string; fg: string }> = {
  neutral: { ring: "ring-border", bg: "bg-muted", fg: "text-muted-foreground" },
  info: { ring: "ring-info/30", bg: "bg-info/10", fg: "text-info" },
  warning: { ring: "ring-warning/30", bg: "bg-warning/10", fg: "text-warning" },
  danger: { ring: "ring-danger/30", bg: "bg-danger/10", fg: "text-danger" },
  success: { ring: "ring-success/30", bg: "bg-success/10", fg: "text-success" },
};

interface Props {
  icon?: LucideIcon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  tone?: StateTone;
  className?: string;
  variant?: "full" | "inline";
  headingLevel?: "h1" | "h2";
  /** Conteúdo extra entre o texto e as ações (ex.: esqueleto de carregamento). */
  children?: ReactNode;
  role?: "status" | "alert";
  busy?: boolean;
}

/**
 * Base container for reusable state screens (empty, offline, forbidden,
 * server error, session expired). Consistent visual language across the app.
 */
export function StateShell({
  icon: Icon,
  title,
  description,
  action,
  secondaryAction,
  tone = "neutral",
  className,
  variant = "full",
  headingLevel = "h2",
  children,
  role = "status",
  busy,
}: Props) {
  const s = TONE_STYLES[tone];
  const Heading = headingLevel;
  return (
    <div
      role={role}
      aria-live={role === "alert" ? "assertive" : "polite"}
      aria-busy={busy || undefined}
      className={cn(
        "flex flex-col items-center justify-center gap-4 text-center",
        variant === "full"
          ? "mx-auto max-w-lg rounded-xl border border-border bg-card px-6 py-12"
          : "rounded-lg border border-dashed border-border bg-muted/30 px-6 py-8",
        className,
      )}
    >
      {Icon ? (
        <div className={cn("flex h-12 w-12 items-center justify-center rounded-full ring-1", s.bg, s.ring, s.fg)}>
          <Icon className="h-5 w-5" aria-hidden="true" />
        </div>
      ) : null}
      <div className="space-y-1">
        <Heading className="text-base font-semibold tracking-tight text-foreground">{title}</Heading>
        {description ? (
          <p className="mx-auto max-w-md text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children}
      {(action || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
