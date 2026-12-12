import { cn } from "@/lib/utils";

import type { FiscalEnvironment } from "./api";
import { ENVIRONMENT_SEAL } from "./issue-labels";

/** Selo fixo do ambiente: "Simulação — sem valor fiscal" e "Homologação — sem valor fiscal" nunca ficam escondidos. */
export function IssueSeal({ environment, className }: { environment: FiscalEnvironment; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center break-words rounded-full border px-2 py-0.5 text-xs font-medium text-foreground",
        environment === "producao" ? "border-success/40 bg-success/10" : "border-warning/50 bg-warning/15",
        className,
      )}
    >
      {ENVIRONMENT_SEAL[environment]}
    </span>
  );
}