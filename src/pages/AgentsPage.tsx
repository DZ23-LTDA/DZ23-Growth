import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CrudTable, StatusPill } from "@/components/common/CrudTable";
import { EntityFormDialog, type FieldDef } from "@/components/common/EntityFormDialog";
import { useAgentsHooks } from "@/services/hooks";
import { useEntityCrud } from "@/services/hooks/useEntityCrud";
import type { Agent, AgentType } from "@/types/entities";
import { usePageTitle } from "@/hooks/usePageTitle";
import { runtime } from "@/config/runtime";
import { agentExecutionService, type AgentTestResult } from "@/services/agent-execution.service";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { providerLabel } from "@/components/agents/agent-labels";
import { AgentOperationsDialog } from "@/components/agents/AgentOperationsDialog";

const TYPES: AgentType[] = ["Atendimento", "Vendas", "Financeiro", "Agenda", "Suporte", "Marketing"];

const fields: FieldDef[] = [
  { name: "name", label: "Nome", type: "text", required: true },
  { name: "type", label: "Tipo", type: "select", options: TYPES.map((t) => ({ value: t, label: t })), required: true },
  { name: "tone", label: "Tom de voz", type: "text" },
  { name: "autonomy", label: "Autonomia", type: "select", options: [
    { value: "Baixa", label: "Baixa" }, { value: "Média", label: "Média" }, { value: "Alta", label: "Alta" },
  ], required: true },
  { name: "channels", label: "Canais (vírgula)", type: "text", placeholder: "whatsapp, email" },
  { name: "active", label: "Ativo", type: "select", options: [
    { value: "true", label: "Ativo" }, { value: "false", label: "Inativo" },
  ], required: true },
  { name: "instructions", label: "Instruções", type: "textarea", span: 2 },
];

export function AgentsPage() {
  usePageTitle("Agentes");
  const { items, create, update, remove } = useEntityCrud<Agent>(useAgentsHooks);
  const backendRequired = runtime.USE_REST_API;

  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Agent | null>(null);
  const [testingAgent, setTestingAgent] = useState<Agent | null>(null);
  const [testMessage, setTestMessage] = useState("");
  const [testResult, setTestResult] = useState<AgentTestResult | null>(null);
  const [testError, setTestError] = useState("");
  const [testing, setTesting] = useState(false);
  const [operatingAgent, setOperatingAgent] = useState<Agent | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => !q || i.name.toLowerCase().includes(q) || i.type.toLowerCase().includes(q));
  }, [items, search]);

  const openTest = (agent: Agent) => {
    setTestingAgent(agent);
    setTestMessage("");
    setTestResult(null);
    setTestError("");
  };

  const test = async () => {
    if (!testingAgent || !testMessage.trim() || testing) return;
    setTesting(true);
    setTestResult(null);
    setTestError("");
    try {
      const result = await agentExecutionService.test(testingAgent.id, testMessage.trim());
      setTestResult(result);
      toast.success(`Resposta real do agente ${testingAgent.name} recebida.`);
    } catch (error) {
      const message = friendlyMessage(error);
      setTestError(message);
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <>
      <CrudTable<Agent>
        title="Agentes de IA"
        description="Agentes especializados para atendimento, vendas e mais."
        items={filtered}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Buscar agentes"
        emptyTitle="Nenhum agente de IA configurado"
        emptyDescription="Configure um agente para automatizar atendimentos, qualificação e respostas."
        createLabel="Configurar agente"
        onCreate={() => { setEditing(null); setOpen(true); }}
        onEdit={(i) => { setEditing(i); setOpen(true); }}
        onDelete={(i) => remove(i.id)}
        extraActions={(i) => (<div className="flex gap-1">
          <Button size="sm" variant="ghost" disabled={!backendRequired || !i.active} title={!backendRequired ? "As ferramentas funcionam só com o sistema ligado ao servidor." : !i.active ? "Ative o agente antes de operar." : "Configurar ferramentas, aprovações e histórico"} onClick={() => setOperatingAgent(i)}>Operações</Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!backendRequired || !i.active}
            title={!backendRequired
              ? "O teste funciona só com o sistema ligado ao servidor."
              : !i.active ? "Ative o agente antes de testar." : "Executar teste real"}
            onClick={() => openTest(i)}
          >Testar</Button>
        </div>)}
        columns={[
          { key: "n", header: "Nome", render: (i) => <span className="font-medium">{i.name}</span> },
          { key: "t", header: "Tipo", render: (i) => i.type },
          { key: "a", header: "Autonomia", render: (i) => i.autonomy },
          { key: "c", header: "Canais", render: (i) => i.channels.join(", ") || "—" },
          { key: "l", header: "Registros", render: (i) => i.logs.length },
          { key: "s", header: "Situação", render: (i) => <StatusPill tone={i.active ? "green" : "gray"}>{i.active ? "Ativo" : "Inativo"}</StatusPill> },
        ]}
      />
      <EntityFormDialog
        open={open} onOpenChange={setOpen}
        formKey={editing ? `agentes:editar:${editing.id}` : "agentes:novo"}
        title={editing ? "Editar agente" : "Novo agente"}
        fields={fields}
        initial={editing
          ? { ...editing, channels: editing.channels.join(", "), active: String(editing.active) }
          : { type: "Atendimento", autonomy: "Média", active: "true" }}
        onSubmit={(v) => {
          const data = {
            name: String(v.name ?? ""),
            type: (v.type as AgentType) ?? "Atendimento",
            tone: String(v.tone ?? ""),
            autonomy: (v.autonomy as Agent["autonomy"]) ?? "Média",
            channels: String(v.channels ?? "").split(",").map((c) => c.trim()).filter(Boolean),
            active: String(v.active) === "true",
            instructions: String(v.instructions ?? ""),
            logs: editing?.logs ?? [],
          };
          if (editing) { update(editing.id, data); toast.success("Agente atualizado"); }
          else { create(data); toast.success("Agente criado"); }
        }}
      />
      <Dialog open={Boolean(testingAgent)} onOpenChange={(value) => { if (!value && !testing) setTestingAgent(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Testar {testingAgent?.name}</DialogTitle>
            <DialogDescription>
              Envia uma mensagem à inteligência configurada para esta empresa. O teste fica no histórico, não executa ferramentas e não altera dados.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="agent-test-message">Mensagem de teste</Label>
            <Textarea
              id="agent-test-message"
              value={testMessage}
              maxLength={4000}
              disabled={testing}
              placeholder="Ex.: Um cliente quer entender qual plano atende uma equipe de 10 pessoas."
              onChange={(event) => setTestMessage(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">{testMessage.length}/4000 caracteres</p>
          </div>
          {testResult && (
            <div className="rounded-md border bg-muted/40 p-3" role="status">
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                Inteligência usada: {providerLabel(testResult.provider)}{testResult.model ? ` · ${testResult.model}` : ""}
              </p>
              <p className="whitespace-pre-wrap text-sm">{testResult.response}</p>
            </div>
          )}
          {testError && (
            <div className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive" role="alert">
              {testError} Verifique a integração de IA da empresa e tente novamente.
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={testing} onClick={() => setTestingAgent(null)}>Fechar</Button>
            <Button disabled={testing || !testMessage.trim()} onClick={() => void test()}>
              {testing ? "Executando…" : "Executar teste real"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AgentOperationsDialog agent={operatingAgent} onClose={() => setOperatingAgent(null)} />
    </>
  );
}
