import { Info } from "lucide-react";

/** Perfil que enxerga só parte da empresa (contas, centros ou só os seus): o relatório soma só o visível. */
export function PartialNotice() {
  return (
    <p className="flex items-start gap-2 text-sm text-foreground">
      <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span>Você vê só parte da empresa</span>
    </p>
  );
}
