import { ShieldAlert, ShieldCheck } from "lucide-react";
import type { IntegrationPermission } from "@/types/integrations";

export function IntegrationPermissionsPreview({ permissions }: { permissions: IntegrationPermission[] }) {
  if (!permissions.length) return null;
  return (
    <ul className="space-y-2">
      {permissions.map((p) => {
        const Icon = p.sensitive ? ShieldAlert : ShieldCheck;
        return (
          <li key={p.id} className="flex items-start gap-3 rounded-md border border-border bg-secondary/40 px-3 py-2">
            <Icon className={p.sensitive ? "h-4 w-4 mt-0.5 text-amber-500" : "h-4 w-4 mt-0.5 text-emerald-500"} />
            <div className="min-w-0">
              <p className="text-sm font-medium">{p.label}</p>
              <p className="text-xs text-muted-foreground">{p.description}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
