import { ArrowDownRight, ArrowRight, ArrowUpRight } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import type { StatMetric } from "@/types/domain";

const trendIcon = {
  up: ArrowUpRight,
  down: ArrowDownRight,
  flat: ArrowRight,
};

export function StatCard({ metric }: { metric: StatMetric }) {
  const Icon = trendIcon[metric.trend];

  return (
    <Card className="sofia-surface rounded-lg">
      <CardContent className="space-y-4 p-5">
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">{metric.label}</p>
          <span className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-secondary text-primary">
            <Icon className="h-4 w-4" />
          </span>
        </div>
        <div>
          <p className="text-2xl font-semibold text-foreground">{metric.value}</p>
          <p className="mt-1 text-sm text-primary">{metric.change} no período</p>
        </div>
      </CardContent>
    </Card>
  );
}