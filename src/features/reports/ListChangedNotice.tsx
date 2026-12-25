import { Button } from "@/components/ui/button";

/** Aviso de que algo entrou ou saiu da lista depois de ela ser aberta, com a volta ao começo (que lê de novo no servidor). */
export function ListChangedNotice({ onRestart }: { onRestart: () => void }) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
      <p role="status" aria-label="Lista mudou" className="text-foreground">A lista mudou desde que você abriu. Volte à primeira página para ver tudo.</p>
      <Button type="button" variant="outline" className="h-11 shrink-0" onClick={onRestart}>Voltar à primeira página</Button>
    </div>
  );
}
