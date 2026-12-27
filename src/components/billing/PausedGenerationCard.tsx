import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { runtime } from "@/config/runtime";
import { toastFromApiError } from "@/lib/http/errorMapper";
import { BillingApiClient, type PausedGenerationItem } from "@/services/billing/billing-api-client";

const KIND_LABELS: Record<PausedGenerationItem["kind"], string> = {
  contrato: "Venda do contrato",
  recorrencia: "Lançamento recorrente",
  pix_automatico: "Cobrança por Pix Automático",
};

const keyOf = (item: PausedGenerationItem) => `${item.kind}:${item.id}`;
const dateLabel = (date: string) => date.split("-").reverse().join("/");

/** O que deixou de ser gerado sem assinatura. Na volta, só é gerado o que a pessoa marcar aqui. */
export function PausedGenerationCard({ companyId, licensed }: { companyId: string; licensed: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = ["billing", "paused-generation", companyId];
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const query = useQuery({
    queryKey,
    queryFn: () => BillingApiClient.getPausedGeneration(),
    enabled: runtime.USE_REST_API && Boolean(companyId),
  });
  const confirm = useMutation({
    mutationFn: (items: PausedGenerationItem[]) =>
      BillingApiClient.confirmPausedGeneration(items.map(({ kind, id }) => ({ kind, id }))),
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      setSelected(new Set());
      toast.success("Confirmado. A próxima rodada automática gera o que você marcou.");
    },
    onError: (error) => toastFromApiError(error),
  });

  if (query.isError) {
    return (
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-5 text-sm">
        <span role="alert">Não foi possível conferir se há geração automática parada.</span>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
      </section>
    );
  }
  const items = query.data?.items ?? [];
  if (!query.data || (!query.data.paused && items.length === 0)) return null;
  const chosen = items.filter((item) => selected.has(keyOf(item)));

  function toggle(key: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  return (
    <section aria-labelledby="paused-generation-title" className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-sm">
      <div>
        <h2 id="paused-generation-title" className="text-lg font-bold">
          {licensed ? "O que deixou de ser gerado" : "A geração automática está parada"}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {licensed
            ? "Marque o que ainda deve ser gerado. Para não gerar, suspenda e retome o contrato ou a recorrência."
            : "Sem assinatura em dia, contratos, lançamentos recorrentes e Pix Automático não geram nada novo. O que já existia continua valendo e pode ser recebido e baixado."}
        </p>
      </div>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {items.map((item) => {
          const key = keyOf(item);
          return (
            <li key={key}>
              <label className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm">
                {licensed && (
                  <input type="checkbox" className="h-4 w-4 shrink-0" checked={selected.has(key)} onChange={() => toggle(key)} />
                )}
                <span className="min-w-0 flex-1 break-words">
                  <strong className="font-medium">{item.label}</strong>
                  <span className="block text-muted-foreground">{KIND_LABELS[item.kind]}, desde {dateLabel(item.dueDate)}</span>
                  {item.confirmBy && (
                    <span className="block font-medium">
                      {licensed ? "Confirme" : "Regularize a assinatura e confirme"} até {dateLabel(item.confirmBy)}. Depois, gere Pix ou boleto para a parcela.
                    </span>
                  )}
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {licensed && (
        <Button size="sm" disabled={chosen.length === 0 || confirm.isPending} onClick={() => confirm.mutate(chosen)}>
          {confirm.isPending ? "Confirmando..." : `Gerar os marcados (${chosen.length})`}
        </Button>
      )}
    </section>
  );
}
