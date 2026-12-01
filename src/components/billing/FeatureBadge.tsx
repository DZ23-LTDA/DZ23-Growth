import { Check, Crown, Lock, Sparkles } from "lucide-react";
import { PLAN_DISPLAY_NAMES } from "@matrix";
import type { FeatureAvailability } from "@/types/subscription";
import { cn } from "@/lib/utils";

interface Props {
  availability: FeatureAvailability;
  className?: string;
}

export function FeatureBadge({ availability, className }: Props) {
  if (availability === "included") {
    return <Check className={cn("h-4 w-4 text-emerald-600", className)} />;
  }
  if (availability === "premium") {
    return (
      <span className={cn("inline-flex items-center gap-1 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700", className)}>
        <Sparkles className="h-3 w-3" /> Premium
      </span>
    );
  }
  if (availability === "enterprise") {
    return (
      <span className={cn("inline-flex items-center gap-1 rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700", className)}>
        <Crown className="h-3 w-3" /> {PLAN_DISPLAY_NAMES.enterprise}
      </span>
    );
  }
  return <Lock className={cn("h-3.5 w-3.5 text-muted-foreground/40", className)} aria-label="Não incluído" />;
}
