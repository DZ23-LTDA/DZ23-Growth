import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, BookOpen, ListChecks, Sparkles, Wand2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { buildSofiaSuggestions } from "@/ai/sofia/suggestions";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useCreateTask, useFinance, useKnowledgeBase, useTasks } from "@/services/hooks";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { usePartyClients } from "@/features/parties/lookups";
import { useOpportunityOptions } from "@/features/crm/lookups";
import type { InboxThread } from "@/stores/inboxStore";
import type { Invoice } from "@/features/finance/invoice-view";
import type { KnowledgeArticle } from "@/types/entities";
import type { Task } from "@/types/sofia";
import { InboxApiClient } from "@/services/inbox-api-client";

import { intentLabel, sentimentLabel, urgencyLabel } from "./inbox-labels";

interface Props {
  thread?: InboxThread;
  dealId?: string;
  onUseReply?: (text: string) => void;
}

export function SofiaSuggestionsPanel({ thread, dealId, onUseReply }: Props) {
  // F2-I4: cliente e oportunidade vêm de pessoas e do funil novos, só para quem pode vê-los.
  const { can } = useAccess();
  const { data: clients = [] } = usePartyClients("customer", { enabled: can("customers", "view") });
  const { data: deals = [] } = useOpportunityOptions({ enabled: can("sales", "view") });
  const { data: tasksData = [] } = useTasks({ enabled: can("tasks") });
  const { data: invoicesData = [] } = useFinance({ enabled: can("finance_receivables") });
  const { data: articlesData = [] } = useKnowledgeBase({ enabled: can("sofia") });
  const createTask = useCreateTask();
  // FIX-J2: o que o perfil não vê não é pedido, e a sugestão diz com o que não contou.
  const missing = [
    can("customers") ? "" : "os clientes", can("sales") ? "" : "as oportunidades", can("tasks") ? "" : "as tarefas",
    can("finance_receivables") ? "" : "as contas a receber", can("sofia") ? "" : "a Base de Conhecimento",
  ].filter(Boolean);
  const aiActive = useEffectiveModuleActiveMap()["sofia-ai"] === true;
  const latestCustomerText = [...(thread?.messages ?? [])].reverse().find((message) => message.author === "customer")?.body;
  const intelligence = useQuery({
    queryKey: ["inbox-intelligence", thread?.id, latestCustomerText],
    queryFn: () => InboxApiClient.analyze(thread!.id, latestCustomerText!),
    enabled: aiActive && Boolean(thread?.id && latestCustomerText),
    retry: false,
  });
  const tasks = tasksData as Task[];
  const invoices = invoicesData as Invoice[];
  const articles = articlesData as KnowledgeArticle[];

  const s = useMemo(() => {
    const client = clients.find((c) => c.id === thread?.clientId);
    const deal = deals.find((d) => d.id === (dealId ?? thread?.dealId));
    return buildSofiaSuggestions({ thread, client, deal, tasks, invoices, articles });
  }, [clients, deals, tasks, invoices, articles, thread, dealId]);

  if (!aiActive) {
    return (
      <div className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
        Ative o módulo <span className="font-medium">Sofia IA</span> para ver sugestões.
      </div>
    );
  }

  const riskTone =
    s.commercialRisk.level === "alto"
      ? "destructive"
      : s.commercialRisk.level === "médio"
        ? "secondary"
        : "outline";

  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-primary" />
        <p className="text-xs font-semibold">Sofia · sugestões</p>
        <Badge variant="outline" className="ml-auto text-[10px] uppercase tracking-wide">
          {s.origin}
        </Badge>
      </div>

      {missing.length > 0 && <RestrictedNote what={`você não vê ${missing.join(", ")}, então as sugestões não contam com isso`} />}

      {intelligence.isLoading && <p className="text-xs text-muted-foreground">Analisando a conversa…</p>}
      {intelligence.data && (
        <section className="space-y-2 rounded bg-muted/50 p-2 text-xs">
          <div className="flex flex-wrap gap-1">
            <Badge variant="outline">{intentLabel(intelligence.data.intent)}</Badge>
            <Badge variant={intelligence.data.urgency === "critical" ? "destructive" : "secondary"}>{urgencyLabel(intelligence.data.urgency)}</Badge>
            <Badge variant="outline">{sentimentLabel(intelligence.data.sentiment)}</Badge>
          </div>
          <p>{intelligence.data.summary}</p>
          {intelligence.data.contextStatus === "unavailable" && <p className="text-amber-700">Não foi possível ler os dados da empresa agora. A sugestão usou só a conversa.</p>}
          {intelligence.data.approvalRequired && <p className="font-medium text-amber-700">Ação delicada: uma pessoa precisa aprovar.</p>}
          {onUseReply && <Button size="sm" variant="outline" className="h-7 w-full text-xs" onClick={() => onUseReply(intelligence.data!.suggestedReply)}><Wand2 className="mr-1 h-3 w-3" /> Usar esta sugestão</Button>}
        </section>
      )}

      {s.suggestedReply && (
        <section className="space-y-1">
          <p className="text-[11px] font-medium text-muted-foreground">Resposta sugerida</p>
          <p className="line-clamp-4 rounded bg-muted/50 p-2 text-xs">{s.suggestedReply}</p>
          {s.kbArticle && (
            <p className="flex items-center gap-1 text-[10px] text-muted-foreground">
              <BookOpen className="h-3 w-3" /> Baseado em: {s.kbArticle.title}
            </p>
          )}
          {onUseReply && (
            <Button
              size="sm"
              variant="outline"
              className="h-7 w-full text-xs"
              onClick={() => {
                onUseReply(s.suggestedReply!);
                toast("Resposta inserida no editor");
              }}
            >
              <Wand2 className="mr-1 h-3 w-3" /> Usar resposta
            </Button>
          )}
        </section>
      )}

      <section className="space-y-1">
        <p className="text-[11px] font-medium text-muted-foreground">Próxima ação</p>
        <p className="text-xs">{s.nextAction}</p>
      </section>

      <section className="space-y-1">
        <p className="text-[11px] font-medium text-muted-foreground">Risco comercial</p>
        <div className="flex items-center gap-2">
          <Badge variant={riskTone as "destructive" | "secondary" | "outline"} className="capitalize">
            <AlertTriangle className="mr-1 h-3 w-3" /> {s.commercialRisk.level}
          </Badge>
          <p className="text-[11px] text-muted-foreground">{s.commercialRisk.reason}</p>
        </div>
      </section>

      <section className="space-y-1">
        <p className="text-[11px] font-medium text-muted-foreground">Tarefa recomendada</p>
        <p className="text-xs">{s.recommendedTask.title}</p>
        {can("tasks", "create") && <Button
          size="sm"
          variant="outline"
          className="h-7 w-full text-xs"
          onClick={() => {
            createTask.mutate(
              {
                title: s.recommendedTask.title,
                owner: "Você",
                priority: s.recommendedTask.priority,
                status: "Pendente",
              },
              {
                onSuccess: () => toast.success("Tarefa criada"),
                onError: () => toast.error("Não foi possível criar a tarefa"),
              },
            );
          }}
        >
          <ListChecks className="mr-1 h-3 w-3" /> Criar tarefa
        </Button>}
      </section>
    </div>
  );
}
