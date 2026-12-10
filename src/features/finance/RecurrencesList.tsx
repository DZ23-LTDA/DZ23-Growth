import { useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";

import { ScreenState } from "@/components/ds/ScreenState";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { financeErrorInfo, type Recurrence } from "./api";
import { brl, dateBr, FREQUENCY_LABELS } from "./format";
import { useChangeRecurrence, useRecurrences } from "./hooks";
import { RecurrenceForm } from "./RecurrenceForm";

const STATUS_TEXT = { ativa: "Ativa", pausada: "Pausada", encerrada: "Encerrada" } as const;

function frequencyText(item: Recurrence): string {
  if (item.frequency === "mensal" && item.dayOfMonth) return `${FREQUENCY_LABELS.mensal}, dia ${item.dayOfMonth}`;
  return FREQUENCY_LABELS[item.frequency];
}

function endText(item: Recurrence): string {
  if (item.end.mode === "sem_fim") return "Sem data para terminar";
  if (item.end.mode === "ate_data") return `Até ${dateBr(item.end.date)}`;
  return `${item.end.count} ${item.end.count === 1 ? "vez" : "vezes"} (${item.generatedCount} já geradas)`;
}

/**
 * F3-I1 — contas fixas (recorrentes): o servidor gera sozinho a conta a pagar ou a receber de cada período
 * (B8). Aqui dá para ver o que vem por aí, pausar, retomar, encerrar e criar uma nova.
 */
export function RecurrencesList() {
  const { can } = useAccess();
  const canSeeReceivables = can("finance_receivables", "view");
  const canSeePayables = can("finance_payables", "view");
  const query = useRecurrences(true, canSeeReceivables && !canSeePayables ? "receber" : canSeePayables && !canSeeReceivables ? "pagar" : undefined);
  const change = useChangeRecurrence();
  const [ending, setEnding] = useState<Recurrence | null>(null);
  const [creating, setCreating] = useState(false);
  const canCreate = can("finance_receivables", "create") || can("finance_payables", "create");

  const run = async (item: Recurrence, action: "pause" | "resume" | "end") => {
    try {
      await change.mutateAsync({ id: item.id, action });
      toast.success(action === "pause" ? "Conta fixa pausada." : action === "resume" ? "Conta fixa retomada." : "Conta fixa encerrada.");
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted-foreground">Contas que se repetem: o sistema cria a conta de cada período sozinho.</p>
      {canCreate ? <Button type="button" size="sm" onClick={() => setCreating(true)}><Plus className="mr-1 size-4" aria-hidden="true" />Nova conta fixa</Button> : null}
    </div>
  );

  // Só as contas fixas das direções que o perfil vê (o servidor já filtra; a tela não depende disso).
  const visible = (query.data ?? []).filter((item) => (item.direction === "receber" ? canSeeReceivables : canSeePayables));

  let content;
  if (query.isPending) {
    content = <ScreenState kind="loading" title="Carregando as contas fixas…" />;
  } else if (query.isError) {
    const info = financeErrorInfo(query.error);
    content = info.forbidden
      ? <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil de acesso não inclui as contas fixas." />
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as contas fixas" description={info.message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (visible.length === 0) {
    content = (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhuma conta fixa"
        description="Aluguel, internet, mensalidades: cadastre uma vez e o sistema lança todo mês."
        {...(canCreate ? { action: { label: "Nova conta fixa", onClick: () => setCreating(true) } } : {})}
      />
    );
  } else {
    content = (
      <ul aria-label="Contas fixas" className="space-y-3">
        {visible.map((item) => {
          const resource = item.direction === "receber" ? "finance_receivables" : "finance_payables";
          const canEdit = can(resource, "edit");
          return (
            <li key={item.id}>
              <article aria-label={item.description} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className="break-words text-sm font-semibold">{item.description}</h3>
                    <p className="text-xs text-muted-foreground">
                      <span>{item.direction === "receber" ? "A receber" : "A pagar"}</span> · <span>{frequencyText(item)}</span> · <span>{endText(item)}</span>
                    </p>
                  </div>
                  <p className="text-sm font-semibold tabular-nums">{brl(item.totalCents)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium">{STATUS_TEXT[item.status]}</span>
                  {item.nextDate && item.status !== "encerrada" ? <span>{`Próxima: ${dateBr(item.nextDate)}`}</span> : null}
                </div>
                {item.upcoming.length > 0 && item.status === "ativa" ? <p className="text-xs text-muted-foreground">{`Depois: ${item.upcoming.slice(1, 4).map((date) => dateBr(date).slice(0, 5)).join(", ") || "—"}`}</p> : null}
                {canEdit && item.status !== "encerrada" ? (
                  <div className="flex flex-wrap gap-2">
                    {item.status === "ativa"
                      ? <Button type="button" size="sm" variant="outline" aria-label={`Pausar ${item.description}`} onClick={() => void run(item, "pause")}>Pausar</Button>
                      : <Button type="button" size="sm" variant="outline" aria-label={`Retomar ${item.description}`} onClick={() => void run(item, "resume")}>Retomar</Button>}
                    <Button type="button" size="sm" variant="ghost" aria-label={`Encerrar ${item.description}`} onClick={() => setEnding(item)}>Encerrar</Button>
                  </div>
                ) : null}
              </article>
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <div className="space-y-4">
      {header}
      {content}
      <ConfirmDialog
        open={Boolean(ending)}
        onOpenChange={(next) => { if (!next) setEnding(null); }}
        title="Encerrar conta fixa?"
        description={ending ? `"${ending.description}" não gera mais contas. As que já foram criadas continuam como estão.` : ""}
        confirmLabel="Encerrar"
        destructive
        onConfirm={() => { const item = ending; setEnding(null); if (item) void run(item, "end"); }}
      />
      <RecurrenceForm open={creating} onOpenChange={setCreating} />
    </div>
  );
}
