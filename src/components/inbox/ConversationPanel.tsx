import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  Send, Sparkles, MoreVertical, UserPlus, CheckCircle2, MailOpen,
  X, Plus, StickyNote, Zap, FileText, Image as ImageIcon, Volume2, AlertTriangle, RotateCcw,
} from "lucide-react";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent,
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuLabel,
} from "@/components/ui/dropdown-menu";
import {
  Popover, PopoverTrigger, PopoverContent,
} from "@/components/ui/popover";
import { INBOX_PRIORITIES, useInboxStore, type InboxThread, type InboxPriority } from "@/stores/inboxStore";
import { runtime } from "@/config/runtime";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { useAuthStore } from "@/stores/authStore";
import { useTeamStore } from "@/stores/teamStore";
import { BookOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { ApiError } from "@/lib/api";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { useKnowledgeBase } from "@/services/hooks";
import type { KnowledgeArticle } from "@/stores/knowledgeBaseStore";

import { personLabel, tagLabel } from "./inbox-labels";
import { useInboxAssignees } from "./useInboxAssignees";

interface Props { thread: InboxThread }

function fmtTime(iso: string, zone: InstantZone) {
  return formatInstant(iso, zone, "hora");
}

function deliveryLabel(status: InboxThread["messages"][number]["deliveryStatus"]): string {
  return status === "accepted"
    ? "Aceita pelo WhatsApp"
    : status === "queued"
    ? "Na fila"
    : status === "sent"
      ? "Aceita pelo WhatsApp"
      : status === "delivered"
        ? "Entregue"
        : status === "read"
          ? "Lida"
          : status === "failed"
            ? "Falhou"
            : status === "uncertain"
              ? "Envio incerto"
              : "Entrega não confirmada";
}

function safeMediaUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function MessageMedia({ message }: { message: InboxThread["messages"][number] }) {
  const url = safeMediaUrl(message.media?.url);
  if (!message.messageType || message.messageType === "text") return null;
  // F0-D8e: anexo de saída guardado (mediaAssetId) sem URL pública também aparece.
  // F0-D8f: termo neutro para saída ("de saída"): o envio pode ter falhado ou ficado incerto, e o
  // estado de entrega já aparece ao lado do horário; mídia de saída nunca usa "recebida".
  const outbound = message.author === "agent";
  const names = outbound
    ? { image: "Imagem de saída", openImage: "Abrir imagem de saída em tamanho original", audio: "Áudio de saída", document: "Documento de saída" }
    : { image: "Imagem recebida", openImage: "Abrir imagem recebida em tamanho original", audio: "Áudio recebido", document: "Documento recebido" };

  if (message.messageType === "image") {
    return (
      <div className="mb-2 space-y-1">
        {url ? (
          <a href={url} target="_blank" rel="noreferrer" aria-label={names.openImage}>
            <img src={url} alt={message.media?.caption || message.media?.filename || names.image} loading="lazy" className="max-h-64 rounded-md object-contain" />
          </a>
        ) : (
          <span className="inline-flex items-center gap-1.5 font-medium"><ImageIcon className="h-4 w-4" /> {names.image}</span>
        )}
        {message.media?.caption && <p>{message.media.caption}</p>}
      </div>
    );
  }

  if (message.messageType === "audio") {
    return (
      <div className="mb-2 min-w-56">
        {url ? (
          <audio controls preload="metadata" src={url} className="h-10 w-full" aria-label={names.audio} />
        ) : (
          <span className="inline-flex items-center gap-1.5 font-medium"><Volume2 className="h-4 w-4" /> {names.audio}</span>
        )}
      </div>
    );
  }

  if (message.messageType === "document") {
    const label = message.media?.filename || names.document;
    return url ? (
      <a href={url} target="_blank" rel="noreferrer" className="mb-2 inline-flex items-center gap-1.5 underline underline-offset-2">
        <FileText className="h-4 w-4" /> {label}
      </a>
    ) : (
      <span className="mb-2 inline-flex items-center gap-1.5 font-medium"><FileText className="h-4 w-4" /> {label}</span>
    );
  }

  return null;
}

/** FIX-F7-W2B: só existe com o menu aberto; quem decide quem pode receber é o servidor. */
function TransferItems({ thread, disabled, onTransfer }: { thread: InboxThread; disabled: boolean; onTransfer: (person: { id: string; name: string }) => void }) {
  const currentUserId = useAuthStore((s) => s.user?.id);
  const { data, isPending, isError, refetch } = useInboxAssignees(thread.id);
  if (isPending) return <DropdownMenuItem disabled>Carregando pessoas…</DropdownMenuItem>;
  if (isError) {
    return (
      <DropdownMenuItem onSelect={(event) => { event.preventDefault(); void refetch(); }}>
        Não foi possível carregar as pessoas. Tentar de novo
      </DropdownMenuItem>
    );
  }
  const others = (data ?? []).filter((person) => person.id !== currentUserId && person.id !== thread.assignee);
  if (others.length === 0) return <DropdownMenuItem disabled>Ninguém mais pode atender esta conversa agora.</DropdownMenuItem>;
  return (
    <div className="max-h-60 overflow-y-auto">
      {others.map((person) => (
        <DropdownMenuItem key={person.id} disabled={disabled} onClick={() => onTransfer(person)}>{person.name}</DropdownMenuItem>
      ))}
    </div>
  );
}

export function ConversationPanel({ thread }: Props) {
  const companyZone = useCompanyZone();
  const latestMessageRef = useRef<HTMLDivElement>(null);
  const send = useInboxStore((s) => s.sendMessage);
  const resendMessage = useInboxStore((s) => s.resendMessage);
  const addNote = useInboxStore((s) => s.addNote);
  const take = useInboxStore((s) => s.take);
  const transfer = useInboxStore((s) => s.transfer);
  const resolve = useInboxStore((s) => s.resolve);
  const reopen = useInboxStore((s) => s.reopen);
  const markUnread = useInboxStore((s) => s.markUnread);
  const setPriority = useInboxStore((s) => s.setPriority);
  const addTag = useInboxStore((s) => s.addTag);
  const removeTag = useInboxStore((s) => s.removeTag);
  const macros = useInboxStore((s) => s.macros);
  const loadThreads = useInboxStore((s) => s.loadThreads);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const localTeam = useTeamStore((s) => s.members);
  const { members } = useAuditActorNames(runtime.USE_REST_API);
  const people = runtime.USE_REST_API ? members : localTeam;
  const person = (value: string | null) => personLabel(value, { people, currentUserId });
  const { can } = useAccess();
  const canKnowledge = can("sofia");
  const { data: kbArticlesData = [] } = useKnowledgeBase({ enabled: canKnowledge });
  const kbArticles = kbArticlesData as KnowledgeArticle[];
  const publishedKb = kbArticles.filter((a) => a.status === "Publicado");

  const [reply, setReply] = useState("");
  const [note, setNote] = useState("");
  const [newTag, setNewTag] = useState("");
  const [sending, setSending] = useState(false);
  const [operationPending, setOperationPending] = useState(false);
  const [resendingId, setResendingId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // F0-D8f: o temporizador do destaque é limpo ao desmontar (e ao destacar outra mensagem).
  const highlightTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(highlightTimer.current), []);
  const latestMessageId = thread.messages.at(-1)?.id;

  const overdue = thread.status !== "Resolvida" && new Date(thread.slaDueAt).getTime() < Date.now();

  const persistAction = async (action: () => Promise<void>, successMessage?: string) => {
    if (operationPending) return false;
    setOperationPending(true);
    try {
      await action();
      if (successMessage) toast.success(successMessage);
      return true;
    } catch (error) {
      const failure = ApiError.from(error);
      toast.error(failure.message || "Não foi possível salvar a alteração da conversa.");
      // Alguém mexeu antes: mostra como a conversa ficou.
      if (failure.httpStatus === 409) void loadThreads({ silent: true });
      return false;
    } finally {
      setOperationPending(false);
    }
  };

  useLayoutEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      latestMessageRef.current?.scrollIntoView?.({ block: "end" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [thread.id, latestMessageId]);

  const submitReply = async () => {
    const text = reply.trim();
    if (!text || sending) return;
    if (thread.channel !== "WhatsApp") {
      toast.error(`${thread.channel} ainda não envia mensagens por aqui.`);
      return;
    }
    setSending(true);
    const sent = await send(thread.id, text);
    setSending(false);
    if (sent && sent !== "failed") {
      setReply("");
      toast.success(sent === "queued" || sent === "accepted" ? "Mensagem na fila para envio" : sent === "sent" ? "Mensagem aceita pelo WhatsApp" : sent === "delivered" ? "Mensagem entregue" : "Mensagem lida pelo cliente", {
        description: sent === "queued" || sent === "accepted" || sent === "sent" ? "A entrega ainda precisa ser confirmada pelo WhatsApp." : undefined,
      });
      return;
    }

    toast.error(sent === "failed" ? "O WhatsApp recusou o envio; a mensagem não foi entregue." : useInboxStore.getState().error ?? "Mensagem não foi enviada.");
  };

  // F0-D8c (DEC-52): o sistema nunca reenvia sozinho um envio incerto; só este clique explícito,
  // que cria uma nova mensagem no backend (auditada).
  // F0-D8d: mensagem incerta que já ganhou um reenvio não oferece outro.
  // F0-D8e: a original mostra o ESTADO do reenvio (que também pode falhar ou ficar incerto) e
  // leva até ele.
  const resendOf = new Map(thread.messages.flatMap((item) => (item.resendOfMessageId ? [[item.resendOfMessageId, item] as const] : [])));
  const resentOriginals = new Set(resendOf.keys());
  const goToMessage = (messageId: string) => {
    const element = document.getElementById(`inbox-message-${messageId}`);
    if (!element) return;
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(messageId);
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlightedId((current) => (current === messageId ? null : current)), 2_500);
  };
  const resendUncertain = async (messageId: string) => {
    if (resendingId || resentOriginals.has(messageId)) return;
    setResendingId(messageId);
    try {
      const result = await resendMessage(thread.id, messageId);
      if (result) {
        toast.success("Mensagem reenviada como nova mensagem");
        return;
      }
      toast.error(useInboxStore.getState().error ?? "Não foi possível reenviar a mensagem.");
    } finally {
      setResendingId(null);
    }
  };

  return (
    <section className="sofia-surface flex h-full min-h-0 flex-col overflow-hidden rounded-lg">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="truncate text-lg font-semibold">{thread.customer}</p>
            <Badge variant="outline">{thread.channel}</Badge>
            <Badge variant="secondary">{thread.status}</Badge>
            {overdue && <Badge variant="destructive">Prazo vencido</Badge>}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Responsável: {person(thread.assignee)} · Prioridade: {thread.priority}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Select disabled={operationPending} value={thread.priority} onValueChange={(v) => void persistAction(() => setPriority(thread.id, v as InboxPriority))}>
            <SelectTrigger aria-label="Prioridade da conversa" className="h-8 w-28 text-xs"><SelectValue /></SelectTrigger>
            <SelectContent>
              {INBOX_PRIORITIES.map((priority) => <SelectItem key={priority} value={priority}>{priority}</SelectItem>)}
            </SelectContent>
          </Select>
          <Button
            size="sm"
            variant="outline"
            disabled={operationPending || !currentUserId}
            onClick={() => { if (currentUserId) void persistAction(() => take(thread.id, currentUserId), "Você assumiu a conversa"); }}
          >
            <UserPlus className="mr-1 h-3.5 w-3.5" /> Assumir
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label="Mais opções da conversa"><MoreVertical className="h-4 w-4" /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuLabel>Transferir para</DropdownMenuLabel>
              <TransferItems thread={thread} disabled={operationPending} onTransfer={(person) => void persistAction(() => transfer(thread.id, person), `Transferido para ${person.name}`)} />
              <DropdownMenuSeparator />
              {thread.status === "Resolvida" ? (
                <DropdownMenuItem disabled={operationPending} onClick={() => void persistAction(() => reopen(thread.id), "Conversa reaberta")}>
                  Reabrir conversa
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem disabled={operationPending} onClick={() => void persistAction(() => resolve(thread.id), "Marcada como resolvida")}>
                  <CheckCircle2 className="mr-2 h-4 w-4" /> Marcar como resolvida
                </DropdownMenuItem>
              )}
              <DropdownMenuItem disabled={operationPending} onClick={() => void persistAction(() => markUnread(thread.id, true), "Marcada como não lida")}>
                <MailOpen className="mr-2 h-4 w-4" /> Marcar como não lida
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {/* Tags */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-border px-4 py-2">
        {thread.tags.length === 0 && (
          <span className="text-xs text-muted-foreground">Sem etiquetas.</span>
        )}
        {thread.tags.map((t) => (
          <Badge key={t} variant="secondary" className="gap-1 pr-1">
            {tagLabel(t)}
            <button type="button" disabled={operationPending} aria-label={`Remover etiqueta ${tagLabel(t).replace(/^#/u, "")}`} onClick={() => void persistAction(() => removeTag(thread.id, t))} className="rounded-full p-0.5 hover:bg-muted disabled:opacity-50">
              <X className="h-3 w-3" />
            </button>
          </Badge>
        ))}
        <Popover>
          <PopoverTrigger asChild>
            <Button size="sm" variant="ghost" className="h-[24px] px-2 text-xs">
              <Plus className="mr-1 h-3 w-3" /> Etiqueta
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-56 p-2" align="start">
            <div className="flex gap-1">
              <Input
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (newTag.trim()) {
                      const value = newTag;
                      void persistAction(() => addTag(thread.id, value)).then((saved) => { if (saved) setNewTag(""); });
                    }
                  }
                }}
                placeholder="nova etiqueta"
                className="h-8 text-xs"
              />
              <Button
                size="sm"
                onClick={() => { if (newTag.trim()) { const value = newTag; void persistAction(() => addTag(thread.id, value)).then((saved) => { if (saved) setNewTag(""); }); } }}
                disabled={!newTag.trim() || operationPending}
              >
                <Plus className="h-3.5 w-3.5" />
              </Button>
            </div>
          </PopoverContent>
        </Popover>
      </div>

      {/* Messages */}
      <Tabs defaultValue="messages" className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <TabsList className="mx-4 mt-2 grid w-fit grid-cols-2">
          <TabsTrigger value="messages">Mensagens</TabsTrigger>
          <TabsTrigger value="notes">Notas internas</TabsTrigger>
        </TabsList>

        <TabsContent value="messages" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
          <ScrollArea type="always" className="min-h-0 flex-1 px-4 py-3" aria-label="Histórico de mensagens com rolagem">
            <div className="space-y-3">
              {thread.messages.map((m) => (
                <div
                  key={m.id}
                  id={`inbox-message-${m.id}`}
                  data-highlighted={highlightedId === m.id ? "true" : undefined}
                  className={cn(
                    "flex scroll-mt-4 rounded-lg transition-shadow",
                    m.author === "agent" ? "justify-end" : m.author === "system" ? "justify-center" : "justify-start",
                    highlightedId === m.id && "ring-2 ring-amber-500 ring-offset-2 ring-offset-background",
                  )}
                >
                  {m.author === "system" ? (
                    <span className="rounded-full bg-muted px-3 py-1 text-[11px] text-muted-foreground">
                      {m.body} · {fmtTime(m.at, companyZone)}
                    </span>
                  ) : (
                    <div
                      className={cn(
                        "max-w-[75%] rounded-lg px-3 py-2 text-sm leading-5",
                        m.author === "agent"
                          ? "bg-primary text-primary-foreground"
                          : "bg-secondary text-secondary-foreground",
                      )}
                    >
                      <MessageMedia message={m} />
                      <p>{m.body}</p>
                      <p className={cn(
                        "mt-1 text-[10px]",
                        m.author === "agent" ? "text-primary-foreground/70" : "text-muted-foreground",
                      )}>
                        {fmtTime(m.at, companyZone)}{m.author === "agent" ? ` · ${m.deliveryLabel ?? deliveryLabel(m.deliveryStatus)}` : ""}
                        {m.author === "agent" && m.resendOfMessageId ? " · Reenvio" : ""}
                      </p>
                      {/* R-F7-55: por que espera ou falhou, e o que fazer. O envio incerto tem o aviso próprio, logo abaixo. */}
                      {m.author === "agent" && m.reason && (m.deliveryStatus === "queued" || m.deliveryStatus === "failed") && (
                        <p data-testid={`delivery-reason-${m.id}`} className="mt-2 break-words rounded-md bg-background/90 px-2 py-1.5 text-xs text-foreground">
                          {m.reason.message} {m.reason.nextStep}
                        </p>
                      )}
                      {m.author === "agent" && m.deliveryStatus === "uncertain" && resendOf.has(m.id) && (() => {
                        const resend = resendOf.get(m.id)!;
                        const troubled = resend.deliveryStatus === "failed" || resend.deliveryStatus === "uncertain";
                        return (
                          <div
                            data-testid={`resend-state-${m.id}`}
                            role={troubled ? "alert" : undefined}
                            className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-background/90 px-2 py-1.5 text-xs text-foreground"
                          >
                            <AlertTriangle className={cn("h-3.5 w-3.5 shrink-0", troubled ? "text-destructive" : "text-amber-600")} aria-hidden="true" />
                            <span>
                              Envio incerto — reenviada como nova mensagem. <strong>Reenvio: {resend.deliveryLabel ?? deliveryLabel(resend.deliveryStatus)}</strong>
                              {resend.deliveryStatus === "failed" && <> · O reenvio também falhou — fale com o cliente por outro canal</>}
                              {resend.deliveryStatus === "uncertain" && <> · O reenvio também ficou incerto — confira com o cliente</>}
                            </span>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-xs"
                              aria-label="Ir para a mensagem de reenvio"
                              onClick={() => goToMessage(resend.id)}
                            >
                              Ver reenvio
                            </Button>
                          </div>
                        );
                      })()}
                      {m.author === "agent" && m.deliveryStatus === "uncertain" && !resentOriginals.has(m.id) && (
                        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 rounded-md bg-background/90 px-2 py-1.5 text-xs text-foreground">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" aria-hidden="true" />
                          <span>Envio incerto — confira com o cliente antes de reenviar</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            aria-label="Reenviar mensagem de envio incerto"
                            disabled={resendingId !== null}
                            onClick={() => void resendUncertain(m.id)}
                          >
                            <RotateCcw className="mr-1 h-3 w-3" aria-hidden="true" /> Reenviar
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ))}
              <div ref={latestMessageRef} data-testid="latest-message-anchor" aria-hidden="true" />
            </div>
          </ScrollArea>

          <div className="border-t border-border p-3">
            <Textarea
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void submitReply();
                }
              }}
              placeholder="Escreva uma resposta... (Ctrl/Cmd + Enter envia)"
              disabled={sending}
              className="min-h-20 resize-none text-sm"
            />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-2">
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" variant="outline"><BookOpen className="mr-1 h-3.5 w-3.5" /> Base de Conhecimento</Button>
                </PopoverTrigger>
                <PopoverContent className="w-80 p-0" align="start">
                  <div className="max-h-64 overflow-auto p-1">
                    {!canKnowledge ? (
                      <RestrictedNote what="você não vê a Base de Conhecimento" className="p-3" />
                    ) : publishedKb.length === 0 ? (
                      <p className="p-3 text-xs text-muted-foreground">Nenhum artigo publicado.</p>
                    ) : publishedKb.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        className="w-full rounded-md p-2 text-left text-sm hover:bg-muted"
                        onClick={() => {
                          setReply((r) => (r ? `${r}\n${a.content}` : a.content));
                          toast("Artigo inserido");
                        }}
                      >
                        <p className="font-medium">{a.title}</p>
                        <p className="line-clamp-2 text-xs text-muted-foreground">{a.content}</p>
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
              <Popover>
                <PopoverTrigger asChild>
                  <Button size="sm" variant="outline"><Zap className="mr-1 h-3.5 w-3.5" /> Respostas rápidas</Button>
                </PopoverTrigger>
                <PopoverContent className="w-72 p-0" align="start">
                  <div className="max-h-64 overflow-auto p-1">
                    {macros.length === 0 ? (
                      <p className="p-3 text-xs text-muted-foreground">Nenhuma resposta rápida. Cadastre em Contexto do cliente.</p>
                    ) : macros.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className="w-full rounded-md p-2 text-left text-sm hover:bg-muted"
                        onClick={() => setReply((r) => (r ? `${r}\n${m.body}` : m.body))}
                      >
                        <p className="font-medium">{m.title}</p>
                        <p className="line-clamp-2 text-xs text-muted-foreground">{m.body}</p>
                      </button>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
              </div>
              <div className="flex gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    const suggestion = `Olá ${thread.customer.split(" ")[0]}, sobre "${thread.messages[0]?.body?.slice(0, 40) ?? ""}" — posso ajudar com mais detalhes?`;
                    setReply(suggestion);
                    toast("Sugestão gerada");
                  }}
                >
                  <Sparkles className="mr-1 h-3.5 w-3.5" /> Sugerir
                </Button>
                <Button
                  size="sm"
                  disabled={!reply.trim() || sending}
                  onClick={() => void submitReply()}
                >
                  <Send className="mr-1 h-3.5 w-3.5" /> {sending ? "Enviando..." : "Enviar"}
                </Button>
              </div>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="notes" className="mt-0 flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="border-b border-border p-3">
            <Textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Anotação interna (não é enviada ao cliente)..."
              className="min-h-16 resize-none text-sm"
            />
            <div className="mt-2 flex justify-end">
              <Button
                size="sm"
                disabled={!note.trim() || operationPending}
                onClick={() => { const value = note; void persistAction(() => addNote(thread.id, value), "Nota registrada").then((saved) => { if (saved) setNote(""); }); }}
              >
                <StickyNote className="mr-1 h-3.5 w-3.5" /> Adicionar nota
              </Button>
            </div>
          </div>
          <ScrollArea type="always" className="min-h-0 flex-1 px-4 py-3" aria-label="Notas internas com rolagem">
            {thread.notes.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">Nenhuma nota interna.</p>
            ) : (
              <ol className="space-y-2">
                {thread.notes.map((n) => (
                  <li key={n.id} className="rounded-md border border-amber-200 bg-amber-50 p-2 text-sm">
                    <p className="text-xs text-amber-700">{person(n.author)} · {fmtTime(n.at, companyZone)}</p>
                    <p className="mt-1 text-amber-900">{n.body}</p>
                  </li>
                ))}
              </ol>
            )}
          </ScrollArea>
        </TabsContent>
      </Tabs>
    </section>
  );
}
