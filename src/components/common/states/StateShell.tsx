import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type StateTone = "neutral" | "info" | "warning" | "danger" | "success";

const TONE_STYLES: Record<StateTone, { ring: string; bg: string; fg: string }> = {
  neutral: { ring: "ring-border", bg: "bg-muted", fg: "text-muted-foreground" },
  info: { ring: "ring-primary/20", bg: "bg-primary/10", fg: "text-primary" },
  warning: { ring: "ring-amber-200", bg: "bg-amber-50", fg: "text-amber-600" },
  danger: { ring: "ring-destructive/20", bg: "bg-destructive/10", fg: "text-destructive" },
  success: { ring: "ring-emerald-200", bg: "bg-emerald-50", fg: "text-emerald-600" },
};

interface Props {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  secondaryAction?: ReactNode;
  tone?: StateTone;
  className?: string;
  variant?: "full" | "inline";
  headingLevel?: "h1" | "h2";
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
}: Props) {
  const s = TONE_STYLES[tone];
  const Heading = headingLevel;
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex flex-col items-center justify-center gap-4 text-center",
        variant === "full"
          ? "mx-auto max-w-lg rounded-xl border border-border bg-card px-6 py-12"
          : "rounded-lg border border-dashed border-border bg-muted/30 px-6 py-8",
        className,
      )}
    >
      <div className={cn("flex h-12 w-12 items-center justify-center rounded-full ring-1", s.bg, s.ring, s.fg)}>
        <Icon className="h-5 w-5" />
      </div>
      <div className="space-y-1">
        <Heading className="text-base font-semibold tracking-tight text-foreground">{title}</Heading>
        {description ? (
          <p className="mx-auto max-w-md text-sm text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {(action || secondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
