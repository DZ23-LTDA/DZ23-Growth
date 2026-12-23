import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Briefcase, ExternalLink } from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";

import type { useConversationContact } from "@/components/inbox/useConversationContact";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { OpportunityOption } from "@/features/crm/lookups";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";
import { ApiError } from "@/lib/api";
import { InboxApiClient } from "@/services/inbox-api-client";

const brl = (cents: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);

/** PONTOS-W2: a oportunidade escolhida fica no servidor e é a mesma para toda a equipe. */
export function ConversationOpportunitySection({ conversationId, deals, state }: { conversationId: string; deals: OpportunityOption[]; state: ReturnType<typeof useConversationContact> }) {
  const { query, queryKey, opportunity } = state;
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: (opportunityId: string | null) => InboxApiClient.chooseOpportunity(conversationId, opportunityId),
    onError: (error) => toast.error(ApiError.from(error).message || "Não foi possível salvar a oportunidade da conversa."),
    // Deu certo ou não, vale o que está no servidor.
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
  const known = opportunity ? deals.find((deal) => deal.id === opportunity.id) : undefined;

  return (
    <section aria-busy={query.isPending || change.isPending}>
      <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Briefcase className="h-3.5 w-3.5" aria-hidden="true" /> Oportunidade
      </p>
      {!query.data ? (
        query.isError ? (
          <div role="alert" className="space-y-2 text-xs">
            <p>Não foi possível carregar a oportunidade desta conversa.</p>
            <Button size="sm" variant="outline" aria-label="Tentar carregar a oportunidade de novo" onClick={() => void query.refetch()}>Tentar de novo</Button>
          </div>
        ) : (
          <p role="status" className="text-xs text-muted-foreground">Carregando a oportunidade…</p>
        )
      ) : query.data.opportunities.restricted ? (
        <p className="text-xs text-muted-foreground">Você não tem acesso às oportunidades.</p>
      ) : (
        <>
          <Select
            disabled={change.isPending || !query.data.canChooseOpportunity}
            value={opportunity?.id ?? "none"}
            onValueChange={(value) => change.mutate(value === "none" ? null : value)}
          >
            <SelectTrigger className="h-8 text-xs" aria-label="Oportunidade vinculada"><SelectValue placeholder="Vincular oportunidade" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">— Não vinculado —</SelectItem>
              {/* A escolhida pode estar fora da lista carregada. */}
              {opportunity && !known ? <SelectItem value={opportunity.id}>{opportunity.title} — {brl(opportunity.valueCents)}</SelectItem> : null}
              {deals.map((deal) => <SelectItem key={deal.id} value={deal.id}>{deal.title} — {brl(deal.valueCents)}</SelectItem>)}
            </SelectContent>
          </Select>
          {opportunity ? (
            <div className="mt-2 rounded-md border border-border p-2 text-xs">
              <p className="break-words font-medium">{opportunity.title}</p>
              <p className="text-muted-foreground">
                {brl(opportunity.valueCents)}{known ? ` · ${known.stageName} · ${Math.round(known.probabilityBp / 100)}%` : ""}
              </p>
              <Link to={`/dashboard/funil?${new URLSearchParams({ [RECORD_PARAM]: opportunity.id }).toString()}`} className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                Abrir no funil <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </Link>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
