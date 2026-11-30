import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Bot, Briefcase, ExternalLink, Plus, Trash2, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { TaskFormDialog } from "@/components/forms/TaskFormDialog";
import { OpportunityFormDialog } from "@/components/forms/OpportunityFormDialog";
import { SofiaSuggestionsPanel } from "@/components/inbox/SofiaSuggestionsPanel";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";
import { useContacts } from "@/services/hooks/useContacts";
import { useDeals } from "@/services/hooks";
import type { PipelineDeal } from "@/types/domain";
import { ApiError } from "@/lib/api";

interface Props { thread: InboxThread }

export function CustomerContextPanel({ thread }: Props) {
  const { data: clients = [] } = useContacts();
  const { data: dealsData = [] } = useDeals();
  const linkContact = useInboxStore((s) => s.linkContact);
  const linkDeal = useInboxStore((s) => s.linkDeal);
  const macros = useInboxStore((s) => s.macros);
  const addMacro = useInboxStore((s) => s.addMacro);
  const removeMacro = useInboxStore((s) => s.removeMacro);

  const [taskOpen, setTaskOpen] = useState(false);
  const [dealOpen, setDealOpen] = useState(false);
  const [macroOpen, setMacroOpen] = useState(false);
  const [mTitle, setMTitle] = useState("");
  const [mBody, setMBody] = useState("");
  const [linkSaving, setLinkSaving] = useState(false);

  const persistLink = async (action: () => Promise<void>) => {
    if (linkSaving) return;
    setLinkSaving(true);
    try {
      await action();
    } catch (error) {
      toast.error(ApiError.from(error).message || "Não foi possível salvar o vínculo da conversa.");
    } finally {
      setLinkSaving(false);
    }
  };

  const allDeals = dealsData as PipelineDeal[];
  const linkedClient = clients.find((c) => c.id === thread.clientId);
  const linkedDeal = allDeals.find((d) => d.id === thread.dealId);

  return (
    <aside className="sofia-surface flex h-full min-h-0 flex-col overflow-hidden rounded-lg">
      <div className="flex items-center gap-2 border-b border-border p-4">
        <Bot className="h-4 w-4 text-primary" />
        <p className="text-sm font-semibold">Contexto do cliente</p>
      </div>
      <ScrollArea type="always" className="min-h-0 flex-1" aria-label="Contexto do cliente com rolagem">
        <div className="space-y-5 p-4 text-sm">
          {/* Contact link */}
          <section>
            <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <User className="h-3.5 w-3.5" /> Contato vinculado
            </p>
            <Select
              disabled={linkSaving}
              value={thread.clientId ?? "none"}
              onValueChange={(v) => void persistLink(() => linkContact(thread.id, v === "none" ? undefined : v))}
            >
              <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Vincular contato" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">— Não vinculado —</SelectItem>
                {clients.map((c) => (
                  <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            {linkedClient && (
              <div className="mt-2 rounded-md border border-border p-2 text-xs">
                <p className="font-medium">{linkedClient.name}</p>
                <p className="text-muted-foreground">{linkedClient.email ?? "—"}</p>
                <p className="text-muted-foreground">{linkedClient.phone ?? "—"}</p>
                <Link to="/contatos" className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                  Abrir contato <ExternalLink className="h-3 w-3" />
                </Link>
              </div>
            )}
          </section>

          {/* Deal link */}
          <section>
            <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <Briefcase className="h-3.5 w-3.5" /> Oportunidade
            </p>
            <Select
              disabled={linkSaving}
              value={thread.dealId ?? "none"}
              onValueChange={(v) => void persistLink(() => linkDeal(thread.id, v === "none" ? undefined : v))}
            >
              <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Vincular oportunidade" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">— Não vinculado —</SelectItem>
                {allDeals.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.contact} — {new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(d.value)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {linkedDeal && (
              <div className="mt-2 rounded-md border border-border p-2 text-xs">
                <p className="font-medium">{linkedDeal.contact}</p>
                <p className="text-muted-foreground">Prob. {linkedDeal.probability}% · {linkedDeal.priority}</p>
                <Link to="/crm-kanban" className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                  Abrir funil <ExternalLink className="h-3 w-3" />
                </Link>
              </div>
            )}
          </section>

          {/* Sofia suggestions */}
          <section>
            <SofiaSuggestionsPanel thread={thread} />
          </section>

          {/* Quick actions */}
          <section>
            <p className="mb-2 text-xs font-medium text-muted-foreground">Ações rápidas</p>
            <div className="grid gap-2">
              <Button size="sm" variant="outline" className="justify-start" onClick={() => setTaskOpen(true)}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Criar tarefa
              </Button>
              <Button size="sm" variant="outline" className="justify-start" onClick={() => setDealOpen(true)}>
                <Plus className="mr-1 h-3.5 w-3.5" /> Criar oportunidade
              </Button>
            </div>
          </section>

          {/* Macros manager */}
          <section>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-medium text-muted-foreground">Respostas rápidas</p>
              <Dialog open={macroOpen} onOpenChange={setMacroOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-xs">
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
                        toast.success("Macro criada");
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
                      onClick={() => { removeMacro(m.id); toast("Macro removida"); }}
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

      <TaskFormDialog open={taskOpen} onOpenChange={setTaskOpen} defaultClientId={thread.clientId} defaultDealId={thread.dealId} />
      <OpportunityFormDialog open={dealOpen} onOpenChange={setDealOpen} />
    </aside>
  );
}
