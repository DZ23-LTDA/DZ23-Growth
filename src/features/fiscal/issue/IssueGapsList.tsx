import { Link } from "react-router";

import type { IssueGap } from "./api";
import { gapMessageText } from "./issue-labels";

const PENDING_SOURCE = "TAX_RULE_PENDING_OFFICIAL_SOURCE";

/**
 * F4-I3 — o que falta para emitir. Cada lacuna diz o que fazer e, quando o servidor sabe onde, leva ao cadastro certo
 * (produto, cliente, venda ou configurações). Lacuna de regra sem ato oficial publicado não tem cadastro a corrigir:
 * o texto explica que se aguarda o ato e o cálculo recusa até lá (nunca se inventa alíquota). `itemLabels` (id do item →
 * descrição) troca o id interno que o servidor põe na mensagem pelo nome do item (FIX-O15); sem ele, "Item da nota".
 */
export function IssueGapsList({ gaps, onNavigate, itemLabels }: { gaps: IssueGap[]; onNavigate?: () => void; itemLabels?: Record<string, string> }) {
  return (
    <ul aria-label="O que falta para emitir" className="space-y-2">
      {gaps.map((gap, index) => (
        <li key={`${gap.code}-${gap.itemId ?? "nota"}-${index}`} className="rounded-md border border-border p-3 text-sm">
          {gap.link ? (
            <Link to={gap.link} onClick={onNavigate} className="font-medium text-foreground underline underline-offset-2">
              {gapMessageText(gap, itemLabels)}
            </Link>
          ) : (
            <p className="break-words font-medium">{gapMessageText(gap, itemLabels)}</p>
          )}
          {gap.link ? <p className="text-xs text-muted-foreground">Abra o cadastro, corrija e volte para abrir a prévia de novo.</p> : null}
          {gap.code === PENDING_SOURCE ? (
            <p className="text-xs text-muted-foreground">Aguardando o ato oficial: nada a corrigir aqui. A nota sai assim que o ato for publicado e carregado.</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}