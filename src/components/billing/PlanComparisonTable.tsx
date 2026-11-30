import { Fragment } from "react";
import { PLANS_CATALOG, COMPARISON_FEATURES, COMPARISON_GROUPS } from "@/features/billing/catalog";
import { FeatureBadge } from "./FeatureBadge";
import { cn } from "@/lib/utils";
import type { SubscriptionPlanId } from "@/types/subscription";

interface Props {
  highlightPlanId?: SubscriptionPlanId;
}

export function PlanComparisonTable({ highlightPlanId }: Props) {
  return (
    <div className="overflow-x-auto rounded-2xl border border-border bg-card shadow-sm">
      <table className="w-full min-w-[720px] text-sm">
        <thead className="bg-muted/40">
          <tr>
            <th className="sticky left-0 z-10 bg-muted/40 px-4 py-3 text-left font-semibold">Recurso</th>
            {PLANS_CATALOG.map((p) => (
              <th
                key={p.id}
                className={cn(
                  "px-4 py-3 text-center font-semibold",
                  highlightPlanId === p.id && "bg-primary/10 text-primary",
                )}
              >
                <div className="flex flex-col items-center gap-0.5">
                  <span className="text-lg">{p.emoji}</span>
                  <span>{p.name}</span>
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {COMPARISON_GROUPS.map((group) => (
            <Fragment key={group}>
              <tr className="bg-muted/20">
                <td colSpan={PLANS_CATALOG.length + 1} className="px-4 py-2 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  {group}
                </td>
              </tr>
              {COMPARISON_FEATURES.filter((f) => f.group === group).map((f) => (
                <tr key={f.id} className="border-t border-border">
                  <td className="sticky left-0 z-10 bg-card px-4 py-3 text-left" title={f.hint}>
                    {f.label}
                  </td>
                  {PLANS_CATALOG.map((p) => (
                    <td
                      key={p.id}
                      className={cn(
                        "px-4 py-3 text-center",
                        highlightPlanId === p.id && "bg-primary/5",
                      )}
                    >
                      <div className="flex justify-center">
                        <FeatureBadge availability={f.availability[p.id]} />
                      </div>
                    </td>
                  ))}
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
