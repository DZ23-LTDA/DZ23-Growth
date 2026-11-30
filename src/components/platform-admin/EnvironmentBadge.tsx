import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { PlatformEnv } from "@/types/platform-admin";

export function EnvironmentBadge({ env }: { env: PlatformEnv }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        "uppercase tracking-wider text-[10px]",
        env === "live"
          ? "border-emerald-300 bg-emerald-50 text-emerald-700"
          : "border-amber-300 bg-amber-50 text-amber-700",
      )}
    >
      {env}
    </Badge>
  );
}
