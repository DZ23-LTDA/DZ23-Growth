import { Star } from "lucide-react";

export function WorkspaceEmptyState({ message }: { message?: string }) {
  return (
    <div className="rounded-md border border-dashed border-sidebar-border/70 px-3 py-2 text-[11px] text-muted-foreground">
      <div className="flex items-center gap-1.5">
        <Star className="h-3 w-3" />
        <span>{message ?? "Nenhum favorito ainda."}</span>
      </div>
      <p className="mt-1 leading-snug">
        Clique na estrela nas páginas para adicionar aqui.
      </p>
    </div>
  );
}
