import { Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useFavorites } from "@/providers/useWorkspace";
import type { WorkspaceItem } from "@/types/workspace";

interface Props {
  item: WorkspaceItem;
  variant?: "icon" | "button";
  className?: string;
}

export function FavoriteButton({ item, variant = "icon", className }: Props) {
  const { isFavorite, toggleFavorite } = useFavorites();
  const active = isFavorite(item.kind, item.id);
  const label = active ? "Remover dos favoritos" : "Favoritar";

  if (variant === "icon") {
    return (
      <button
        type="button"
        onClick={() => toggleFavorite(item)}
        aria-label={label}
        title={label}
        className={cn(
          "inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground",
          active && "text-amber-500 hover:text-amber-500",
          className,
        )}
      >
        <Star className={cn("h-4 w-4", active && "fill-amber-500")} />
      </button>
    );
  }
  return (
    <Button
      type="button"
      variant={active ? "default" : "outline"}
      size="sm"
      onClick={() => toggleFavorite(item)}
      className={className}
    >
      <Star className={cn("mr-2 h-4 w-4", active && "fill-current")} />
      {active ? "Favoritado" : "Favoritar"}
    </Button>
  );
}
