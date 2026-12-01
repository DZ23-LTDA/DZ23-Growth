import { useId, useState } from "react";
import { Info } from "lucide-react";

import { Button } from "@/components/ui/button";

import { useDemoData, useDemoDataAction } from "./useDemoData";

/**
 * Faixa "Você está vendo dados de demonstração · Remover demonstração" (F1-F3). Só aparece com
 * a demonstração carregada na empresa da sessão. Remover é um clique: o servidor tira só os
 * registros do lote de demonstração; dado real nunca é tocado.
 */
export function DemoDataBanner() {
  const textId = useId();
  const status = useDemoData();
  const action = useDemoDataAction();
  const [failure, setFailure] = useState<string | null>(null);

  if (!status.data?.loaded) return null;

  const remove = () => {
    setFailure(null);
    action.mutate("remove", {
      onError: () => setFailure("Não foi possível remover a demonstração. Verifique a conexão e tente de novo."),
    });
  };

  return (
    <section aria-label="Dados de demonstração" className="rounded-lg border border-info/40 bg-info/10 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p id={textId} className="flex items-center gap-2 text-sm font-medium">
          <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
          Você está vendo dados de demonstração
        </p>
        {status.data.canManage ? (
          <Button type="button" size="sm" variant="outline" disabled={action.isPending} aria-describedby={textId} onClick={remove}>
            Remover demonstração
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">Para remover, peça ao dono ou a um administrador.</p>
        )}
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Os registros marcados como “Demonstração” não contam no Início nem nos primeiros passos e saem todos juntos ao remover.
      </p>
      {failure && <p role="alert" className="mt-2 text-sm text-destructive">{failure}</p>}
    </section>
  );
}
