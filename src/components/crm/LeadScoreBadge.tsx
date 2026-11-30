import { cn } from "@/lib/utils";
import { calcLeadScore, scoreBadgeClass } from "@/lib/leadScore";
import type { PipelineDeal } from "@/types/domain";
import type { Task } from "@/types/sofia";
import { Flame } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

interface Props {
  deal: PipelineDeal;
  tasks?: Task[];
  compact?: boolean;
}

export function LeadScoreBadge({ deal, tasks = [], compact }: Props) {
  const { score, label, reasons } = calcLeadScore(deal, tasks);
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
              scoreBadgeClass(label),
            )}
          >
            <Flame className="h-3 w-3" />
            {compact ? score : `${label} · ${score}`}
          </span>
        </TooltipTrigger>
        <TooltipContent className="max-w-[240px]">
          <p className="mb-1 text-xs font-semibold">Lead score: {score}/100</p>
          <ul className="space-y-0.5 text-[11px] text-muted-foreground">
            {reasons.map((r, i) => (
              <li key={i}>• {r}</li>
            ))}
          </ul>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
