import type { LucideIcon } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";

export interface StatItem {
  label: string;
  value: string | number;
  hint?: string;
  icon: LucideIcon;
  tone?: "default" | "danger" | "warning" | "success";
}

const TONES: Record<NonNullable<StatItem["tone"]>, string> = {
  default: "text-primary",
  danger: "text-destructive",
  warning: "text-amber-600",
  success: "text-emerald-600",
};

export function StatGrid({ items }: { items: StatItem[] }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4">
      {items.map((it) => {
        const Icon = it.icon;
        return (
          <Card key={it.label}>
            <CardContent className="p-4">
              <div className="flex items-center justify-between">
                <p className="text-xs uppercase tracking-wider text-muted-foreground">{it.label}</p>
                <Icon className={`h-4 w-4 ${TONES[it.tone ?? "default"]}`} />
              </div>
              <div className="mt-2 text-2xl font-semibold">{it.value}</div>
              {it.hint ? <div className="text-xs text-muted-foreground">{it.hint}</div> : null}
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
