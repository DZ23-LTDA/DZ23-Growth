import { NavLink } from "react-router";
import { Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import { useRecents } from "@/providers/useWorkspace";

export function WorkspaceRecent({ collapsed = false }: { collapsed?: boolean }) {
  const { recents } = useRecents();
  if (recents.length === 0) {
    return collapsed ? null : (
      <div className="px-3 py-1 text-[11px] text-muted-foreground">Nenhum acesso recente.</div>
    );
  }
  return (
    <div className="flex flex-col gap-0.5">
      {recents.map((r) => (
        <NavLink
          key={`${r.kind}::${r.id}`}
          to={r.path}
          className={({ isActive }) =>
            cn(
              "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
              isActive && "bg-sidebar-accent text-sidebar-accent-foreground font-medium",
              collapsed && "justify-center px-2",
            )
          }
        >
          <Clock className="h-3.5 w-3.5 shrink-0" />
          {!collapsed && <span className="truncate">{r.label}</span>}
        </NavLink>
      ))}
    </div>
  );
}
