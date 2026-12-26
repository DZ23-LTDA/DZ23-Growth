import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertCircle, Ban, CheckCircle2, Clock3, Plus, RefreshCw, RotateCcw, ShieldCheck, Sparkles, XCircle } from "lucide-react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { EmptyState } from "@/components/common/EmptyState";
import { ActionPreviewSummary } from "@/components/agents/ActionPreviewSummary";
import { AgentOperationsDialog } from "@/components/agents/AgentOperationsDialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { usePageTitle } from "@/hooks/usePageTitle";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { agentExecutionService, type AgentToolOperation } from "@/services/agent-execution.service";
import { useAgents } from "@/services/hooks";
import { agentErrorLabel, approvedMessage, operationRiskLabel, operationStatusLabel, toolLabel } from "@/components/agents/agent-labels";
import { personLabel } from "@/components/inbox/inbox-labels";
import { useAuthStore } from "@/stores/authStore";
import type { Agent } from "@/types/entities";

type OperationAction = "approve" | "cancel" | "resume";
type Filter = "pending" | "active" | "completed" | "all";

const statusIcon = {
  pending_approval: Clock3,
  approved: ShieldCheck,
  running: RefreshCw,
  completed: CheckCircle2,
  failed: AlertCircle,
  denied: XCircle,
  expired: Clock3,
  cancelled: Ban,
} satisfies Record<AgentToolOperation["status"], typeof Clock3>;

function belongsToFilter(operation: AgentToolOperation, filter: Filter) {
  if (filter === "pending") return operation.status === "pending_approval";
  if (filter === "active") return ["approved", "running", "failed"].includes(operation.status);
  if (filter === "completed") return ["completed", "denied", "expired", "cancelled"].includes(operation.status);
  return true;
}

export function SofiaApprovalsPage() {
  usePageTitle("Aprovações da Sofia");
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>("pending");
  const [agentFilter, setAgentFilter] = useState("all");
  const [decision, setDecision] = useState<{ operation: AgentToolOperation; action: OperationAction } | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [operatingAgent, setOperatingAgent] = useState<Agent | null>(null);
  const agentsQuery = useAgents();
  const { can } = useAccess();
  const canPrepare = can("sofia", "create");
  // F1-FIX14: aprovar, cancelar e retomar exigem sofia.approve no servidor (e o recurso da ferramenta).
  const canDecide = can("sofia", "approve");
  const activeAgents = useMemo(() => (agentsQuery.data ?? []).filter((agent) => agent.active), [agentsQuery.data]);
  const agentName = (id: string) => (agentsQuery.data ?? []).find((agent) => agent.id === id)?.name ?? "Agente removido";
  const selectedAgent = activeAgents.find((agent) => agent.id === selectedAgentId) ?? activeAgents[0] ?? null;

  const operationsQuery = useQuery({
    queryKey: ["agent-tool-operations"],
    queryFn: () => agentExecutionService.operations(),
    refetchInterval: 15_000,
  });

  const actionMutation = useMutation({
    mutationFn: ({ operation, action }: { operation: AgentToolOperation; action: OperationAction }) =>
      agentExecutionService.operationAction(operation.id, action, operation.previewHash),
    onSuccess: (result, variables) => {
      toast.success(variables.action === "approve" ? approvedMessage(result?.delivery) : variables.action === "cancel" ? "Ação cancelada." : "Execução retomada.");
    },
    onError: (cause) => toast.error(friendlyMessage(cause)),
    // Também na recusa: a prévia pode ter mudado, e a pessoa precisa ver a nova antes de aprovar.
    onSettled: () => { setDecision(null); void queryClient.invalidateQueries({ queryKey: ["agent-tool-operations"] }); },
  });

  const operations = useMemo(() => operationsQuery.data ?? [], [operationsQuery.data]);
  const agentIds = useMemo(() => [...new Set(operations.map((operation) => operation.agentId))], [operations]);
  const filtered = useMemo(
    () => operations.filter((operation) => belongsToFilter(operation, filter) && (agentFilter === "all" || operation.agentId === agentFilter)),
    [agentFilter, filter, operations],
  );
  const pendingCount = operations.filter((operation) => operation.status === "pending_approval").length;
  const runningCount = operations.filter((operation) => ["approved", "running"].includes(operation.status)).length;
  const failedCount = operations.filter((operation) => operation.status === "failed").length;

  return (
    <div className="space-y-6 p-4 md:p-6">
      <PageHeader
        title="Aprovações da Sofia"
        description={<><Sparkles className="mr-1 inline h-4 w-4 text-primary" aria-hidden="true" />Revise ações da Sofia antes que elas sejam executadas.</>}
        actions={<>
          {canPrepare ? <><Select value={selectedAgent?.id ?? ""} onValueChange={setSelectedAgentId} disabled={agentsQuery.isLoading || activeAgents.length === 0}>
            <SelectTrigger className="w-full sm:w-56" aria-label="Agente que preparará a ação"><SelectValue placeholder={agentsQuery.isLoading ? "Carregando agentes" : "Selecione um agente"} /></SelectTrigger>
            <SelectContent>{activeAgents.map((agent) => <SelectItem key={agent.id} value={agent.id}>{agent.name}</SelectItem>)}</SelectContent>
          </Select>
          <Button disabled={!selectedAgent} onClick={() => selectedAgent && setOperatingAgent(selectedAgent)}><Plus className="mr-2 h-4 w-4" />Preparar nova ação</Button></> : null}
          <Button variant="outline" disabled={operationsQuery.isFetching} onClick={() => void operationsQuery.refetch()}>
            <RefreshCw className={`mr-2 h-4 w-4 ${operationsQuery.isFetching ? "animate-spin" : ""}`} />Atualizar
          </Button>
        </>}
      />

      <ScreenBody
        query={operationsQuery}
        loadingTitle="Carregando as aprovações…"
        errorTitle="Não foi possível carregar as aprovações"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        empty={{
          title: "Nenhuma ação da Sofia para revisar",
          description: "Quando a Sofia preparar uma ação com impacto relevante, ela espera a sua aprovação aqui.",
          action: canPrepare && selectedAgent
            ? { label: "Preparar nova ação", onClick: () => setOperatingAgent(selectedAgent) }
            : { label: "Abrir a Sofia", to: "/dashboard/sofia" },
        }}
      >
      <Alert>
        <ShieldCheck className="h-4 w-4" />
        <AlertTitle>Controle humano obrigatório</AlertTitle>
        <AlertDescription>Ferramentas da Sofia com impacto relevante são executadas somente após aprovação humana e ficam registradas na trilha de auditoria.</AlertDescription>
      </Alert>

      <section className="grid gap-3 sm:grid-cols-3">
        <MetricCard title="Aguardando" value={pendingCount} hint="exigem decisão humana" />
        <MetricCard title="Em andamento" value={runningCount} hint="aprovadas ou executando" />
        <MetricCard title="Precisam de atenção" value={failedCount} hint="ações que falharam" />
      </section>

      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <Tabs value={filter} onValueChange={(value) => setFilter(value as Filter)}>
          <TabsList className="grid h-auto w-full grid-cols-2 sm:grid-cols-4">
            <TabsTrigger value="pending">Pendentes</TabsTrigger>
            <TabsTrigger value="active">Em andamento</TabsTrigger>
            <TabsTrigger value="completed">Histórico</TabsTrigger>
            <TabsTrigger value="all">Todas</TabsTrigger>
          </TabsList>
        </Tabs>
        <Select value={agentFilter} onValueChange={setAgentFilter}>
          <SelectTrigger className="w-full lg:w-72"><SelectValue placeholder="Todos os agentes" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Todos os agentes</SelectItem>
            {agentIds.map((agentId) => <SelectItem key={agentId} value={agentId}>{agentName(agentId)}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      {filtered.length === 0 ? (
        <EmptyState icon={ShieldCheck} title={filter === "pending" ? "Nenhuma aprovação pendente" : "Nenhuma operação neste filtro"} description="As ações solicitadas pela Sofia aparecerão aqui com contexto e trilha de auditoria." />
      ) : (
        <section className="grid gap-4 xl:grid-cols-2">
          {filtered.map((operation) => <OperationCard key={operation.id} operation={operation} agentName={agentName(operation.agentId)} busy={actionMutation.isPending} canDecide={canDecide} onAction={(action) => setDecision({ operation, action })} />)}
        </section>
      )}
      </ScreenBody>

      <ConfirmDialog
        open={Boolean(decision)}
        onOpenChange={(open) => !open && !actionMutation.isPending && setDecision(null)}
        title={decision?.action === "approve" ? "Aprovar e executar esta ação?" : decision?.action === "resume" ? "Retomar esta execução?" : "Cancelar esta ação?"}
        description={decision?.operation.explanation ?? "Revise a operação antes de continuar."}
        impact={decision?.action === "approve" ? "A operação poderá alterar dados ou comunicar terceiros imediatamente." : undefined}
        reversible={decision?.operation.reversible ?? decision?.operation.approvalClass === "direct"}
        destructive={decision?.action === "cancel"}
        confirmLabel={decision?.action === "approve" ? "Aprovar e executar" : decision?.action === "resume" ? "Retomar" : "Cancelar ação"}
        onConfirm={() => decision && actionMutation.mutate(decision)}
      />
      <AgentOperationsDialog agent={operatingAgent} onClose={() => { setOperatingAgent(null); void queryClient.invalidateQueries({ queryKey: ["agent-tool-operations"] }); }} />
    </div>
  );
}

function MetricCard({ title, value, hint }: { title: string; value: number; hint: string }) {
  return <Card><CardContent className="p-4"><p className="text-sm text-muted-foreground">{title}</p><p className="mt-1 text-2xl font-semibold">{value}</p><p className="text-xs text-muted-foreground">{hint}</p></CardContent></Card>;
}

function OperationCard({ operation, agentName, busy, canDecide, onAction }: { operation: AgentToolOperation; agentName: string; busy: boolean; canDecide: boolean; onAction(action: OperationAction): void }) {
  const companyZone = useCompanyZone();
  const currentUserId = useAuthStore((state) => state.user?.id);
  const Icon = statusIcon[operation.status] ?? Clock3;
  const expiresAt = operation.expiresAt ? new Date(operation.expiresAt) : null;
  const expiresSoon = expiresAt ? expiresAt.getTime() - Date.now() < 5 * 60_000 : false;
  return (
    <Card className={operation.status === "pending_approval" ? "border-primary/40" : undefined}>
      <CardHeader className="space-y-3 pb-3">
        <div className="flex items-start justify-between gap-3">
          <CardTitle className="text-base leading-snug">{operation.toolTitle ?? operation.explanation}</CardTitle>
          <Badge variant={operation.status === "failed" ? "destructive" : operation.status === "completed" ? "default" : "secondary"}><Icon className="mr-1 h-3 w-3" />{operationStatusLabel(operation.status)}</Badge>
        </div>
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span>Ferramenta: {toolLabel(operation.toolName)}</span><span>·</span><span>Risco: {operationRiskLabel(operation.riskLevel ?? "medium")}</span><span>·</span><span>Custo: {operation.costUnits} unidade(s)</span><span>·</span><span>{formatInstant(operation.createdAt, companyZone, "completo")}</span>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1 rounded-md border p-3 text-sm"><p className="font-medium">Ação solicitada</p><p>{operation.explanation}</p><ActionPreviewSummary preview={operation.preview} /><p className="text-xs text-muted-foreground"><span className="font-medium text-foreground">Impacto:</span> {operation.impact ?? "Alteração restrita à empresa autenticada."}</p><p className="text-xs text-muted-foreground">{operation.reversible ? "Pode ser desfeita." : "Não pode ser desfeita automaticamente."}{operation.externalEffect ? " Afeta outras pessoas ou outro sistema." : " Não comunica terceiros nesta etapa."}</p></div>
        <dl className="grid gap-2 rounded-md bg-muted/50 p-3 text-xs sm:grid-cols-2">
          <div><dt className="text-muted-foreground">Solicitada por</dt><dd className="font-medium">{personLabel(operation.requestedBy, { currentUserId })}</dd></div>
          <div><dt className="text-muted-foreground">Agente</dt><dd className="font-medium">{agentName}</dd></div>
          {operation.approvedBy && <div><dt className="text-muted-foreground">Aprovada por</dt><dd className="font-medium">{personLabel(operation.approvedBy, { currentUserId })}</dd></div>}
          {expiresAt && <div><dt className="text-muted-foreground">Expira em</dt><dd className={expiresSoon ? "font-medium text-destructive" : "font-medium"}>{formatInstant(expiresAt, companyZone, "completo")}</dd></div>}
          {operation.errorCode && <div className="sm:col-span-2"><dt className="text-muted-foreground">O que aconteceu</dt><dd className="text-destructive">{agentErrorLabel(operation.errorCode)}</dd></div>}
        </dl>
        <div className="flex flex-wrap justify-end gap-2">
          {operation.status === "pending_approval" && <Button disabled={busy || !canDecide} onClick={() => onAction("approve")}><CheckCircle2 className="mr-2 h-4 w-4" />Revisar e aprovar</Button>}
          {["pending_approval", "approved", "running", "failed"].includes(operation.status) && <Button variant="outline" disabled={busy || !canDecide} onClick={() => onAction("cancel")}><Ban className="mr-2 h-4 w-4" />Cancelar</Button>}
          {operation.status === "failed" && operation.approvalClass === "direct" && <Button variant="outline" disabled={busy || !canDecide} onClick={() => onAction("resume")}><RotateCcw className="mr-2 h-4 w-4" />Retomar</Button>}
        </div>
      </CardContent>
    </Card>
  );
}

export default SofiaApprovalsPage;
