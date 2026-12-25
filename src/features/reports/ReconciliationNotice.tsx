import { AlertTriangle, CheckCircle2 } from "lucide-react";

import type { ReconciliationLine } from "./api";
import { formatBp, formatCents, formatInteger } from "./format";

function formatValue(value: number, unit: ReconciliationLine["unit"]): string {
  if (unit === "quantidade") return formatInteger(value);
  return unit === "pontos_base" ? formatBp(value) : formatCents(value);
}

/**
 * Bloco de conferência de todo relatório (REQ-F6-023): total do relatório × total recalculado da fonte, com a diferença que o
 * SERVIDOR calculou. Diferença diferente de zero aparece em destaque como alerta; tudo batendo, só uma confirmação discreta.
 */
export function ReconciliationNotice({ lines }: { lines: ReconciliationLine[] }) {
  if (lines.length === 0) return null;
  const broken = lines.filter((line) => line.differenceCents !== 0);
  return (
    <section aria-label="Conferência com a fonte" className="space-y-2">
      {broken.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-success" />
          O total confere com a fonte: sem diferença.
        </p>
      ) : (
        <div role="alert" className="space-y-2 rounded-lg border border-danger/50 bg-danger/10 p-3 text-sm">
          <p className="flex items-center gap-2 font-semibold text-danger">
            <AlertTriangle aria-hidden="true" className="h-4 w-4" />
            O total não confere com a fonte
          </p>
          <ul className="space-y-2">
            {broken.map((line) => (
              <li key={line.label} className="space-y-0.5">
                <span className="block font-medium text-foreground">{line.label}</span>
                <span className="block text-muted-foreground">
                  Relatório {formatValue(line.reportCents, line.unit)} · fonte {formatValue(line.sourceCents, line.unit)} · diferença{" "}
                  <strong className="text-danger">{formatValue(line.differenceCents, line.unit)}</strong>
                </span>
                <span className="block text-xs text-muted-foreground">Fonte conferida: {line.source}</span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">Não use este número para decidir antes de conferir os lançamentos da fonte. Se a diferença continuar, fale com o suporte.</p>
        </div>
      )}
    </section>
  );
}
