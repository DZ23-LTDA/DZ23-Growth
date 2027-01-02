import { onlineManager } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import type { BusinessDay } from "@/hooks/useBusinessDay";

/**
 * FUSO-TELAS: aviso ao lado de um campo de data que nasce com "hoje". Com o fuso da empresa já lido não mostra nada; enquanto
 * carrega ou com erro a tela não sugere dia nenhum (nada de Brasília por chute) e a pessoa escolhe a data.
 */
export function BusinessDayNotice({ day, className = "" }: { day: Pick<BusinessDay, "state" | "retry">; className?: string }) {
  const online = useSyncExternalStore((listener) => onlineManager.subscribe(listener), () => onlineManager.isOnline());
  if (day.state === "ready") return null;
  if (day.state === "loading" && !online) {
    return <p role="status" className={`text-xs font-medium text-foreground ${className}`.trim()}>Sem internet: não dá para saber o dia de hoje. Escolha a data para continuar ou espere a conexão voltar.</p>;
  }
  if (day.state === "loading") {
    return <p role="status" className={`text-xs text-muted-foreground ${className}`.trim()}>Lendo o fuso horário da empresa para sugerir o dia de hoje. Se preferir, escolha a data agora.</p>;
  }
  return (
    <p role="status" className={`flex flex-wrap items-center gap-2 text-xs font-medium text-foreground ${className}`.trim()}>
      <span>Não consegui ler o fuso horário da empresa, então não sugeri o dia de hoje. Escolha a data.</span>
      <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" onClick={day.retry}>Tentar de novo</Button>
    </p>
  );
}
