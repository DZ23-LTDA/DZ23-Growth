import type { FiscalEnvironment } from "./api";

/**
 * FIX-CODEX-O6 (D1, D2): o servidor soma os totais fiscais de UM ambiente só (o pedido, ou o mais real com nota nos
 * filtros) e diz qual somou e quais ficaram fora. A tela só escreve isso; nunca soma ambientes.
 */
const TITLE: Record<FiscalEnvironment, string> = {
  producao: "Totais de produção",
  homologacao: "Totais da homologação — sem valor fiscal",
  simulacao: "Totais da simulação — sem valor fiscal",
};

const NAME: Record<FiscalEnvironment, string> = { producao: "produção", homologacao: "homologação", simulacao: "simulação" };

interface EnvironmentTotalsText {
  title: string;
  /** Aviso dos ambientes que ficaram fora; `null` = nenhum. */
  excluded: string | null;
}

/** `null` = o servidor não disse o ambiente (nada a escrever). */
function environmentTotalsText(environment: FiscalEnvironment | null | undefined, others: readonly FiscalEnvironment[] | undefined): EnvironmentTotalsText | null {
  if (!environment) return null;
  const left = (others ?? []).filter((item) => item !== environment);
  return {
    title: TITLE[environment],
    excluded: left.length > 0 ? `Notas de ${left.map((item) => NAME[item]).join(" e ")} não entram nestes totais.` : null,
  };
}

export function EnvironmentTotalsNote({ environment, others }: { environment: FiscalEnvironment | null | undefined; others: readonly FiscalEnvironment[] | undefined }) {
  const text = environmentTotalsText(environment, others);
  if (!text) return null;
  return (
    <div className="space-y-0.5">
      <p className="text-sm font-medium">{text.title}</p>
      {text.excluded ? <p className="text-xs text-muted-foreground">{text.excluded}</p> : null}
    </div>
  );
}
