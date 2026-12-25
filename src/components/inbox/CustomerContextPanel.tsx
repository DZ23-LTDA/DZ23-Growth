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
import { SofiaSuggestionsPanel } from "@/components/inbox/SofiaSuggestionsPanel";
import { useInboxStore, type InboxThread } from "@/stores/inboxStore";
import { ApiError } from "@/lib/api";
import { useAccess } from "@/features/access/useAccess";
import { usePartyClients } from "@/features/parties/lookups";
import { useOpportunityOptions } from "@/features/crm/lookups";
import { RECORD_PARAM } from "@/features/search/useRecordFromUrl";

const brl = (cents: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
const recordHref = (path: string, id: string) => `${path}?${new URLSearchParams({ [RECORD_PARAM]: id }).toString()}`;

interface Props { thread: InboxThread }

export function CustomerContextPanel({ thread }: Props) {
  // F2-I4: cliente e oportunidade vêm de pessoas (`/api/parties`) e do funil (`/api/crm`), só
  // para quem pode vê-los. O vínculo da conversa guarda o mesmo id (cópia com o mesmo id na E3).
  const { can } = useAccess();
  const canCustomers = can("customers", "view");
  const canSales = can("sales", "view");
  const { data: clients = [] } = usePartyClients("customer", { enabled: canCustomers });
  const { data: allDeals = [] } = useOpportunityOptions({ enabled: canSales });
  const linkContact = useInboxStore((s) => s.linkContact);
  const linkDeal = useInboxStore((s) => s.linkDeal);
  const macros = useInboxStore((s) => s.macros);
  const addMacro = useInboxStore((s) => s.addMacro);
  const removeMacro = useInboxStore((s) => s.removeMacro);

  const [taskOpen, setTaskOpen] = useState(false);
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
              <SelectTrigger className="h-8 text-xs" aria-label="Contato vinculado"><SelectValue placeholder="Vincular contato" /></SelectTrigger>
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
                <Link to={recordHref("/dashboard/contatos", linkedClient.id)} className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                  Abrir ficha do cliente <ExternalLink className="h-3 w-3" aria-hidden="true" />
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
              <SelectTrigger className="h-8 text-xs" aria-label="Oportunidade vinculada"><SelectValue placeholder="Vincular oportunidade" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">— Não vinculado —</SelectItem>
                {allDeals.map((d) => (
                  <SelectItem key={d.id} value={d.id}>
                    {d.title} — {brl(d.valueCents)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {linkedDeal && (
              <div className="mt-2 rounded-md border border-border p-2 text-xs">
                <p className="font-medium">{linkedDeal.title}</p>
                <p className="text-muted-foreground">{brl(linkedDeal.valueCents)} · {linkedDeal.stageName} · {Math.round(linkedDeal.probabilityBp / 100)}%</p>
                <Link to={recordHref("/dashboard/funil", linkedDeal.id)} className="mt-1 inline-flex items-center gap-1 text-primary hover:underline">
                  Abrir no funil <ExternalLink className="h-3 w-3" aria-hidden="true" />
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
    </aside>
  );
}
