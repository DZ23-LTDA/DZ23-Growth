import { MoreHorizontal, Pin, Trash2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useFavorites } from "@/providers/useWorkspace";
import type { WorkspaceFavorite } from "@/types/workspace";

export function FavoriteMenu({ favorite }: { favorite: WorkspaceFavorite }) {
  const { removeFavorite, setFavoritePinned } = useFavorites();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-sidebar-accent hover:text-foreground group-hover:opacity-100"
          aria-label="Ações do favorito"
          onClick={(e) => e.preventDefault()}
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        <DropdownMenuItem
          onClick={() => setFavoritePinned(favorite.kind, favorite.id, !favorite.pinned)}
        >
          <Pin className="mr-2 h-3.5 w-3.5" /> {favorite.pinned ? "Desafixar" : "Fixar no topo"}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => removeFavorite(favorite.kind, favorite.id)}
          className="text-destructive focus:text-destructive"
        >
          <Trash2 className="mr-2 h-3.5 w-3.5" /> Remover
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
