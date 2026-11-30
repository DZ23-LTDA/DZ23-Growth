import { NavLink } from "react-router";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Star } from "lucide-react";
import { cn } from "@/lib/utils";
import { useFavorites } from "@/providers/useWorkspace";
import type { WorkspaceFavorite } from "@/types/workspace";
import { WorkspaceDragHandle } from "./WorkspaceDragHandle";
import { WorkspaceEmptyState } from "./WorkspaceEmptyState";
import { FavoriteMenu } from "./FavoriteMenu";

function keyOf(f: WorkspaceFavorite) {
  return `${f.kind}::${f.id}`;
}

function SortableFavorite({ favorite, collapsed }: { favorite: WorkspaceFavorite; collapsed: boolean }) {
  const id = keyOf(favorite);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="group flex items-center gap-1 rounded-md hover:bg-sidebar-accent/60"
    >
      {!collapsed && (
        <span {...attributes} {...listeners} className="pl-1">
          <WorkspaceDragHandle />
        </span>
      )}
      <NavLink
        to={favorite.path}
        className={({ isActive }) =>
          cn(
            "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:text-foreground",
            isActive && "bg-sidebar-accent text-sidebar-accent-foreground font-medium",
            collapsed && "justify-center px-2",
          )
        }
      >
        <Star className="h-3.5 w-3.5 shrink-0 text-amber-500" fill="currentColor" />
        {!collapsed && <span className="truncate">{favorite.label}</span>}
      </NavLink>
      {!collapsed && <FavoriteMenu favorite={favorite} />}
    </div>
  );
}

export function WorkspaceFavorites({ collapsed = false }: { collapsed?: boolean }) {
  const { favorites, reorderFavorites } = useFavorites();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  if (favorites.length === 0) {
    return collapsed ? null : <WorkspaceEmptyState />;
  }

  function onDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const ids = favorites.map(keyOf);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const next = [...ids];
    next.splice(to, 0, next.splice(from, 1)[0]);
    reorderFavorites(next);
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={favorites.map(keyOf)} strategy={verticalListSortingStrategy}>
        <div className="flex flex-col gap-0.5">
          {favorites.map((f) => (
            <SortableFavorite key={keyOf(f)} favorite={f} collapsed={collapsed} />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  );
}
