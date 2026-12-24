import type { AgentActionPreview } from "@/services/agent-execution.service";

/** F7-C5: a prévia que a pessoa confere antes de aprovar. Sem ela na tela, não haveria o que aprovar. */
export function ActionPreviewSummary({ preview }: { preview: AgentActionPreview | undefined }) {
  if (!preview) return null;
  return (
    <div className="space-y-1 text-sm">
      <p className="font-medium">{preview.resumo}</p>
      {preview.valorCents !== null && <p>Valor: {(preview.valorCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</p>}
      {preview.destinatario && <p className="break-words">Para: {preview.destinatario}</p>}
      {preview.efeitos.length > 0 && <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">{preview.efeitos.map((efeito, index) => <li key={index} className="break-words">{efeito}</li>)}</ul>}
    </div>
  );
}
