import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Bot, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { TaskFormDialog } from "@/components/forms/TaskFormDialog";
import { ConversationContactSection } from "@/components/inbox/ConversationContactSection";
import { ConversationOpportunitySection } from "@/components/inbox/ConversationOpportunitySection";
import { SofiaSuggestionsPanel } from "@/components/inbox/SofiaSuggestionsPanel";
import { useConversationContact } from "@/components/inbox/useConversationContact";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";
import { useAccess } from "@/features/access/useAccess";
import { usePartyClients } from "@/features/parties/lookups";
import { useOpportunityOptions } from "@/features/crm/lookups";

interface Props { thread: InboxThread }

export function CustomerContextPanel({ thread }: Props) {
  // F2-I4: cliente e oportunidade vêm de pessoas (`/api/parties`) e do funil (`/api/crm`), só
  // para quem pode vê-los. O cadastro ligado (R-F7-55) e a oportunidade escolhida vêm do servidor.
  const { can } = useAccess();
  const canCustomers = can("customers", "view");
  const canSales = can("sales", "view");
  const { data: clients = [] } = usePartyClients("customer", { enabled: canCustomers });
  const { data: allDeals = [] } = useOpportunityOptions({ enabled: canSales });
  const macros = useInboxStore((s) => s.macros);
  const addMacro = useInboxStore((s) => s.addMacro);
  const removeMacro = useInboxStore((s) => s.removeMacro);

  const [taskOpen, setTaskOpen] = useState(false);
  const [macroOpen, setMacroOpen] = useState(false);
  const [mTitle, setMTitle] = useState("");
  const [mBody, setMBody] = useState("");
  const contact = useConversationContact(thread.id);
  const dealId = contact.opportunity?.id;
  const linkedThread = useMemo(() => ({ ...thread, clientId: contact.partyId, dealId }), [thread, contact.partyId, dealId]);

  return (
    <aside className="sofia-surface flex h-full min-h-0 flex-col overflow-hidden rounded-lg">
      <div className="flex items-center gap-2 border-b border-border p-4">
        <Bot className="h-4 w-4 text-primary" />
        <p className="text-sm font-semibold">Contexto do cliente</p>
      </div>
      <ScrollArea type="always" className="min-h-0 flex-1" aria-label="Contexto do cliente com rolagem">
        <div className="space-y-5 p-4 text-sm">
          {/* Contact link */}
          <ConversationContactSection conversationId={thread.id} clients={clients} state={contact} />

          {/* Deal link */}
          <ConversationOpportunitySection conversationId={thread.id} deals={allDeals} state={contact} />

          {/* Sofia suggestions */}
          <section>
            <SofiaSuggestionsPanel thread={linkedThread} />
          </section>

          {/* Quick actions */}
          <section>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Ações rápidas</p>
            <div className="grid gap-2">
              <Button size="sm" variant="outline" className="justify-start" onClick={() => setTaskOpen(true)}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Criar tarefa
              </Button>
              {/* F2-I4: a oportunidade nasce no formulário do funil novo (um formulário só). */}
              {can("sales", "create") ? (
                <Button size="sm" variant="outline" className="justify-start" asChild>
                  <Link to="/dashboard/funil?novo=1">
                    <Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" /> Criar oportunidade
                  </Link>
                </Button>
              ) : null}
            </div>
          </section>

          {/* Macros manager */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground">Respostas rápidas</p>
              <Dialog open={macroOpen} onOpenChange={setMacroOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" variant="ghost" className="h-[24px] px-2 text-xs">
                    <Plus className="mr-1 h-3 w-3" /> Nova
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader><DialogTitle>Nova resposta rápida</DialogTitle></DialogHeader>
                  <div className="space-y-2">
                    <Input value={mTitle} onChange={(e) => setMTitle(e.target.value)} placeholder="Título" />
                    <Textarea value={mBody} onChange={(e) => setMBody(e.target.value)} placeholder="Conteúdo da mensagem" rows={4} />
                  </div>
                  <DialogFooter>
                    <Button variant="outline" onClick={() => setMacroOpen(false)}>Cancelar</Button>
                    <Button
                      disabled={!mTitle.trim() || !mBody.trim()}
                      onClick={() => {
                        addMacro({ title: mTitle.trim(), body: mBody.trim() });
                        setMTitle(""); setMBody(""); setMacroOpen(false);
                        toast.success("Resposta rápida criada");
                      }}
                    >Salvar</Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
            {macros.length === 0 ? (
              <p className="text-xs text-muted-foreground">Nenhuma resposta rápida cadastrada.</p>
            ) : (
              <ul className="space-y-1">
                {macros.map((m) => (
                  <li key={m.id} className="flex items-start justify-between gap-2 rounded-md border border-border p-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium">{m.title}</p>
                      <p className="line-clamp-2 text-[11px] text-muted-foreground">{m.body}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => { removeMacro(m.id); toast("Resposta rápida removida"); }}
                      className="text-muted-foreground hover:text-destructive"
                      aria-label={`Remover ${m.title}`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </ScrollArea>

      <TaskFormDialog open={taskOpen} onOpenChange={setTaskOpen} defaultClientId={contact.partyId} defaultDealId={dealId} />
    </aside>
  );
}
