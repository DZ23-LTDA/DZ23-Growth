import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { agentExecutionService, type AgentToolDefinition, type AgentToolLimitSet, type AgentToolOperation } from "@/services/agent-execution.service";
import { listOpportunityOptions, type OpportunityOption } from "@/features/crm/lookups";
import { automationRulesService, type AutomationRule } from "@/services/automation-rules.service";
import { useTenant } from "@/hooks/useTenant";
import { useAccess } from "@/features/access/useAccess";
import { personLabel } from "@/components/inbox/inbox-labels";
import { useAuthStore } from "@/stores/authStore";
import type { Agent } from "@/types/entities";

import { ActionPreviewSummary } from "./ActionPreviewSummary";
import { createAgentToolIdempotencyKey } from "./agent-idempotency";
import { approvedMessage, automationStatusLabel, operationStatusLabel } from "./agent-labels";

/** Ferramentas com formulário aqui. As demais aparecem para ligar e para aprovar, não para pedir (F7-C5; a tela completa é da E1). */
const WITH_FORM = new Set(["tasks.create", "whatsapp.send_text", "deals.apply_discount", "finance.create_receivable", "contracts.create_draft", "documents.create_draft", "automations.set_enabled"]);
const needsApproval = (tool: AgentToolDefinition | undefined) => !tool || Boolean(tool.requiresApproval) || tool.externalEffect || !tool.reversible;

type Props = { agent: Agent | null; onClose(): void };

export function AgentOperationsDialog({ agent, onClose }: Props) {
  const companyZone = useCompanyZone();
  // F1-FIX14: o servidor decide pelo perfil; a tela só oferece o que o perfil pode fazer.
  // Configurar ferramentas, limites e desligar tudo = settings.edit; decidir (aprovar, cancelar,
  // retomar) = sofia.approve; pedir execução = sofia.create (e o recurso da ferramenta, no servidor).
  const { can } = useAccess();
  const canConfigure = can("settings", "edit");
  const canDecide = can("sofia", "approve");
  const canExecute = can("sofia", "create");
  // F2-I4: oportunidades do funil novo, só para quem vê vendas.
  const canSales = can("sales", "view");
  const { tenant } = useTenant();
  const currentUserId = useAuthStore((state) => state.user?.id);
  const [tools, setTools] = useState<AgentToolDefinition[]>([]);
  const [operations, setOperations] = useState<AgentToolOperation[]>([]);
  const [selected, setSelected] = useState("tasks.create");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [dealOptions, setDealOptions] = useState<OpportunityOption[]>([]);
  const [automationOptions, setAutomationOptions] = useState<AutomationRule[]>([]);
  const [dealId, setDealId] = useState("");
  const [discountPercent, setDiscountPercent] = useState("0");
  const [reason, setReason] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [amount, setAmount] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [documentKind, setDocumentKind] = useState<"proposal" | "contract" | "report" | "other">("proposal");
  const [automationId, setAutomationId] = useState("");
  const [automationEnabled, setAutomationEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [limits, setLimits] = useState<AgentToolLimitSet>({ tenant: { executionsPerHour: 100, costUnitsPerHour: 100, concurrentTools: 5 }, agent: { executionsPerHour: 30, costUnitsPerHour: 30, concurrentTools: 2 } });
  const agentOperations = useMemo(() => operations.filter((operation) => operation.agentId === agent?.id), [agent?.id, operations]);
  const selectedTool = tools.find((tool) => tool.name === selected);

  const refresh = useCallback(async () => {
    if (!agent) return;
    const [nextTools, nextOperations, nextLimits, nextDeals, nextAutomations] = await Promise.all([
      agentExecutionService.toolsForAgent(agent.id), agentExecutionService.operations(), agentExecutionService.limits(agent.id),
      (canSales ? listOpportunityOptions() : Promise.resolve([] as OpportunityOption[])).catch(() => [] as OpportunityOption[]), automationRulesService.rules(tenant.company.id).catch(() => []),
    ]);
    setTools(nextTools); setOperations(nextOperations); setLimits(nextLimits);
    setDealOptions(nextDeals);
    setAutomationOptions(nextAutomations);
  }, [agent, canSales, tenant.company.id]);

  useEffect(() => { if (agent) void refresh().catch((cause) => setError(friendlyMessage(cause))); }, [agent, refresh]);

  const act = async <T,>(operation: () => Promise<T>, success: string | ((result: T) => string)) => {
    if (busy) return;
    setBusy(true); setError("");
    try { const result = await operation(); await refresh(); toast.success(typeof success === "function" ? success(result) : success); }
    catch (cause) { const message = friendlyMessage(cause); setError(message); toast.error(message); await refresh().catch(() => undefined); }
    finally { setBusy(false); }
  };

  const execute = async () => {
    if (!agent || !selectedTool) return;
    const payload = selected === "tasks.create" ? { title, description }
      : selected === "whatsapp.send_text" ? { to: to.replace(/\D/gu, ""), text }
      : selected === "deals.apply_discount" ? { dealId, discountPercent: Number(discountPercent), reason }
      : selected === "finance.create_receivable" ? { customerId, customerName, amount: Number(amount), dueDate, description }
      : selected === "contracts.create_draft" ? { title: draftTitle, customerId, content: draftContent }
      : selected === "documents.create_draft" ? { title: draftTitle, kind: documentKind, content: draftContent }
      : { automationId, enabled: automationEnabled, reason };
    const key = createAgentToolIdempotencyKey(agent.id, selected);
    await act(() => agentExecutionService.executeTool(agent.id, selected, payload, key), needsApproval(selectedTool) ? "Ação enviada para aprovação humana." : "Ferramenta interna executada.");
  };

  const updateLimit = (scope: keyof AgentToolLimitSet, field: "executionsPerHour" | "costUnitsPerHour" | "concurrentTools", value: string) => {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return;
    setLimits((current) => ({ ...current, [scope]: { ...current[scope], [field]: parsed } }));
  };

  const saveLimits = async (scope: keyof AgentToolLimitSet) => {
    if (!agent) return;
    const value = limits[scope];
    await act(() => agentExecutionService.setLimits({ ...value, ...(scope === "agent" ? { agentId: agent.id } : {}) }), scope === "agent" ? "Limites do agente atualizados." : "Limites da empresa atualizados.");
  };
  const requestReady = selected === "tasks.create" ? Boolean(title.trim())
    : selected === "whatsapp.send_text" ? Boolean(to.trim() && text.trim())
    : selected === "deals.apply_discount" ? Boolean(dealId && Number(discountPercent) >= 0 && Number(discountPercent) <= 30 && reason.trim().length >= 3)
    : selected === "finance.create_receivable" ? Boolean(customerId.trim() && customerName.trim() && Number(amount) > 0 && dueDate && description.trim())
    : selected === "contracts.create_draft" ? Boolean(draftTitle.trim() && customerId.trim() && draftContent.trim().length >= 20)
    : selected === "documents.create_draft" ? Boolean(draftTitle.trim() && draftContent.trim())
    : Boolean(automationId && reason.trim().length >= 3);

  return (
    <Dialog open={Boolean(agent)} onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Operações de {agent?.name}</DialogTitle>
          <DialogDescription>Ferramentas começam desligadas. Efeitos externos e ações irreversíveis sempre aguardam aprovação humana.</DialogDescription>
        </DialogHeader>

        <section className="space-y-3 rounded-md border p-4">
          <h3 className="font-medium">Ferramentas permitidas</h3>
          {tools.map((tool) => (
            <div key={tool.name} className="flex items-center justify-between gap-3 border-b py-2 last:border-0">
              <div><p className="text-sm font-medium">{tool.title}</p><p className="text-xs text-muted-foreground">{tool.description} · {needsApproval(tool) ? "aprovação obrigatória" : "execução interna direta"}</p></div>
              <Button size="sm" variant={tool.enabled ? "destructive" : "outline"} disabled={busy || !canConfigure} onClick={() => agent && void act(() => agentExecutionService.setTool(agent.id, tool.name, !tool.enabled), tool.enabled ? "Ferramenta desabilitada." : "Ferramenta habilitada para este agente.")}>{tool.enabled ? "Desabilitar" : "Habilitar"}</Button>
            </div>
          ))}
        </section>

        <section className="space-y-3 rounded-md border p-4">
          <div><h3 className="font-medium">Limites operacionais</h3><p className="text-xs text-muted-foreground">A empresa e este agente precisam respeitar os dois conjuntos; o menor limite prevalece.</p></div>
          {(["tenant", "agent"] as const).map((scope) => (
            <div key={scope} className="space-y-2 rounded border p-3">
              <p className="text-sm font-medium">{scope === "tenant" ? "Empresa" : `Agente ${agent?.name ?? ""}`}</p>
              <div className="grid gap-2 sm:grid-cols-3">
                <div><Label htmlFor={`${scope}-executions`}>Execuções/hora</Label><Input id={`${scope}-executions`} type="number" min={1} max={10000} value={limits[scope].executionsPerHour} onChange={(event) => updateLimit(scope, "executionsPerHour", event.target.value)} /></div>
                <div><Label htmlFor={`${scope}-cost`}>Custo/hora</Label><Input id={`${scope}-cost`} type="number" min={1} max={1000000} value={limits[scope].costUnitsPerHour} onChange={(event) => updateLimit(scope, "costUnitsPerHour", event.target.value)} /></div>
                <div><Label htmlFor={`${scope}-concurrent`}>Simultâneas</Label><Input id={`${scope}-concurrent`} type="number" min={1} max={100} value={limits[scope].concurrentTools} onChange={(event) => updateLimit(scope, "concurrentTools", event.target.value)} /></div>
              </div>
              <Button size="sm" variant="outline" disabled={busy || !canConfigure} onClick={() => void saveLimits(scope)}>Salvar limites de {scope === "tenant" ? "empresa" : "agente"}</Button>
            </div>
          ))}
        </section>

        <section className="space-y-3 rounded-md border p-4">
          <h3 className="font-medium">Nova execução</h3>
          <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto pr-1">{tools.filter((tool) => WITH_FORM.has(tool.name)).map((tool) => <Button key={tool.name} size="sm" variant={selected === tool.name ? "default" : "outline"} onClick={() => setSelected(tool.name)}>{tool.title}</Button>)}</div>
          {selected === "tasks.create" ? <>
            <div><Label htmlFor="agent-task-title">Título</Label><Input id="agent-task-title" value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)} /></div>
            <div><Label htmlFor="agent-task-description">Descrição</Label><Textarea id="agent-task-description" value={description} maxLength={2000} onChange={(event) => setDescription(event.target.value)} /></div>
          </> : selected === "whatsapp.send_text" ? <>
            <div><Label htmlFor="agent-whatsapp-to">WhatsApp com DDI</Label><Input id="agent-whatsapp-to" value={to} placeholder="5511999999999" onChange={(event) => setTo(event.target.value)} /></div>
            <div><Label htmlFor="agent-whatsapp-text">Mensagem</Label><Textarea id="agent-whatsapp-text" value={text} maxLength={4000} onChange={(event) => setText(event.target.value)} /></div>
          </> : selected === "deals.apply_discount" ? <>
            <div><Label>Oportunidade</Label><Select value={dealId} onValueChange={setDealId}><SelectTrigger><SelectValue placeholder="Selecione a oportunidade" /></SelectTrigger><SelectContent>{dealOptions.map((deal) => <SelectItem key={deal.id} value={deal.id}>{deal.title} · {deal.stageName} · {(deal.valueCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}</SelectItem>)}</SelectContent></Select></div>
            <div className="grid gap-3 sm:grid-cols-2"><div><Label htmlFor="agent-discount">Desconto (%)</Label><Input id="agent-discount" type="number" min={0} max={30} step={0.01} value={discountPercent} onChange={(event) => setDiscountPercent(event.target.value)} /></div><div><Label htmlFor="agent-discount-reason">Justificativa</Label><Input id="agent-discount-reason" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} /></div></div>
          </> : selected === "finance.create_receivable" ? <>
            <div className="grid gap-3 sm:grid-cols-2"><div><Label htmlFor="agent-customer-id">Código do cliente</Label><Input id="agent-customer-id" value={customerId} maxLength={160} onChange={(event) => setCustomerId(event.target.value)} /></div><div><Label htmlFor="agent-customer-name">Nome do cliente</Label><Input id="agent-customer-name" value={customerName} maxLength={160} onChange={(event) => setCustomerName(event.target.value)} /></div></div>
            <div className="grid gap-3 sm:grid-cols-2"><div><Label htmlFor="agent-amount">Valor (R$)</Label><Input id="agent-amount" type="number" min={0.01} step={0.01} value={amount} onChange={(event) => setAmount(event.target.value)} /></div><div><Label htmlFor="agent-due-date">Vencimento</Label><Input id="agent-due-date" type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></div></div>
            <div><Label htmlFor="agent-charge-description">Descrição da cobrança</Label><Input id="agent-charge-description" value={description} maxLength={500} onChange={(event) => setDescription(event.target.value)} /></div>
            <p className="text-xs text-muted-foreground">Cria o título no financeiro. Não envia link nem cobra o cliente automaticamente.</p>
          </> : selected === "contracts.create_draft" || selected === "documents.create_draft" ? <>
            <div><Label htmlFor="agent-draft-title">Título</Label><Input id="agent-draft-title" value={draftTitle} maxLength={200} onChange={(event) => setDraftTitle(event.target.value)} /></div>
            {selected === "contracts.create_draft" ? <div><Label htmlFor="agent-contract-customer">Código do cliente</Label><Input id="agent-contract-customer" value={customerId} maxLength={160} onChange={(event) => setCustomerId(event.target.value)} /></div> : <div><Label>Tipo de documento</Label><Select value={documentKind} onValueChange={(value) => setDocumentKind(value as typeof documentKind)}><SelectTrigger><SelectValue /></SelectTrigger><SelectContent><SelectItem value="proposal">Proposta</SelectItem><SelectItem value="contract">Contrato</SelectItem><SelectItem value="report">Relatório</SelectItem><SelectItem value="other">Outro</SelectItem></SelectContent></Select></div>}
            <div><Label htmlFor="agent-draft-content">Conteúdo</Label><Textarea id="agent-draft-content" className="min-h-32" value={draftContent} maxLength={100000} onChange={(event) => setDraftContent(event.target.value)} /></div>
            <p className="text-xs text-muted-foreground">O resultado será um rascunho interno; envio e assinatura permanecem em etapas separadas.</p>
          </> : <>
            <div><Label>Automação instalada</Label><Select value={automationId} onValueChange={setAutomationId}><SelectTrigger><SelectValue placeholder="Selecione uma automação" /></SelectTrigger><SelectContent>{automationOptions.map((automation) => <SelectItem key={automation.id} value={automation.id}>{automation.name} · {automationStatusLabel(automation.status)}</SelectItem>)}</SelectContent></Select></div>
            <div className="flex gap-2"><Button type="button" size="sm" variant={automationEnabled ? "default" : "outline"} onClick={() => setAutomationEnabled(true)}>Ativar</Button><Button type="button" size="sm" variant={!automationEnabled ? "destructive" : "outline"} onClick={() => setAutomationEnabled(false)}>Pausar</Button></div>
            <div><Label htmlFor="agent-automation-reason">Motivo</Label><Input id="agent-automation-reason" value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} /></div>
          </>}
          <Button disabled={busy || !canExecute || !selectedTool?.enabled || !requestReady} onClick={() => void execute()}>{needsApproval(selectedTool) ? "Solicitar aprovação" : "Executar ferramenta"}</Button>
          {!selectedTool?.enabled && <p className="text-xs text-muted-foreground">Habilite esta ferramenta explicitamente antes de executar.</p>}
        </section>

        <section className="space-y-3 rounded-md border p-4">
          <div className="flex items-center justify-between"><h3 className="font-medium">Aprovações e histórico</h3><Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>Atualizar</Button></div>
          {agentOperations.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma execução registrada.</p> : agentOperations.map((operation) => (
            <div key={operation.id} className="space-y-2 rounded border p-3">
              <div className="flex justify-between gap-3"><p className="text-sm font-medium">{operation.explanation}</p><span className="shrink-0 text-xs text-muted-foreground">{operationStatusLabel(operation.status)}</span></div>
              <p className="text-xs text-muted-foreground">Solicitada por {personLabel(operation.requestedBy, { currentUserId })} em {formatInstant(operation.createdAt, companyZone, "completo")}{operation.approvedBy ? ` · aprovada por ${personLabel(operation.approvedBy, { currentUserId })}` : ""}</p>
              <ActionPreviewSummary preview={operation.preview} />
              <div className="flex gap-2">
                {operation.status === "pending_approval" && <Button size="sm" disabled={busy || !canDecide} onClick={() => void act(() => agentExecutionService.operationAction(operation.id, "approve", operation.previewHash), (result) => approvedMessage(result?.delivery))}>Aprovar</Button>}
                {["pending_approval", "approved", "running", "failed"].includes(operation.status) && <Button size="sm" variant="outline" disabled={busy || !canDecide} onClick={() => void act(() => agentExecutionService.operationAction(operation.id, "cancel"), "Execução cancelada.")}>Cancelar</Button>}
                {operation.status === "failed" && operation.approvalClass === "direct" && <Button size="sm" variant="outline" disabled={busy || !canDecide} onClick={() => void act(() => agentExecutionService.operationAction(operation.id, "resume"), "Execução retomada.")}>Retomar</Button>}
              </div>
            </div>
          ))}
        </section>

        <section className="flex items-center justify-between gap-4 rounded-md border border-destructive/30 p-4">
          <div><h3 className="font-medium">Parada geral da Sofia</h3><p className="text-xs text-muted-foreground">Interrompe imediatamente todas as ferramentas em andamento nesta empresa.</p></div>
          <div className="flex gap-2"><Button size="sm" variant="destructive" disabled={busy || !canConfigure} onClick={() => void act(() => agentExecutionService.setKillSwitch(true, "Interrupção manual pela interface operacional"), "Execuções interrompidas.")}>Desligar tudo</Button><Button size="sm" variant="outline" disabled={busy || !canConfigure} onClick={() => void act(() => agentExecutionService.setKillSwitch(false, "Reativação manual pela interface operacional"), "Execuções reativadas.")}>Reativar</Button></div>
        </section>

        {error && <p className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">{error}</p>}
        <DialogFooter><Button variant="outline" disabled={busy} onClick={onClose}>Fechar</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
