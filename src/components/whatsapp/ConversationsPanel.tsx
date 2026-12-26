import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import {
  FileText,
  MessageCircle,
  Paperclip,
  Search,
  Send,
  Smile,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant, type InstantZone } from "@/lib/instante";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { EmptyState } from "@/components/common/EmptyState";
import { personLabel } from "@/components/inbox/inbox-labels";
import { runtime } from "@/config/runtime";
import { useAuditActorNames } from "@/features/audit/useAuditActorNames";
import { cn } from "@/lib/utils";
import { useWhatsappStore } from "@/stores/whatsappStore";
import { useWhatsAppProvidersStore } from "@/stores/whatsappProvidersStore";
import { isWithinMetaWindow } from "@/types/whatsapp-provider";
import type { WaConversation, WaMessage, WaMessageStatus } from "@/types/sofia";
import { observabilityService } from "@/services/observability.service";
import { WhatsAppMediaApiClient } from "@/services/whatsapp-media.service";
import { useTenant } from "@/hooks/useTenant";

const EMOJI_GROUPS: { label: string; emojis: string[] }[] = [
  { label: "Sorrisos", emojis: ["😀", "😁", "😂", "🤣", "😊", "😍", "😘", "😎", "🤔", "😅", "🙂", "😉"] },
  { label: "Gestos", emojis: ["👍", "👎", "👏", "🙏", "👌", "🤝", "💪", "✌️", "👋", "🫶", "🤞", "🙌"] },
  { label: "Coração", emojis: ["❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "💖", "💝", "💔", "❣️"] },
  { label: "Objetos", emojis: ["✅", "❌", "⚠️", "📌", "📎", "📞", "📧", "💬", "🔔", "⭐", "🔥", "💡"] },
];

const BACKEND_INBOX_REFRESH_MS = 12_000;

function relativeTime(iso: string, zone: InstantZone): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "agora";
  if (min < 60) return `${min}min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  return formatInstant(iso, zone, "data");
}

/** Separador da conversa: "Hoje" e "Ontem" contam no dia da empresa, como a hora de cada mensagem. */
function dayLabel(iso: string, zone: InstantZone): string {
  const day = formatInstant(iso, zone, "data");
  if (day === formatInstant(new Date(), zone, "data")) return "Hoje";
  if (day === formatInstant(Date.now() - 86_400_000, zone, "data")) return "Ontem";
  return formatInstant(iso, zone, "extenso");
}
function StatusTicks({ status }: { status: WaMessage["status"] }) {
  if (status === "queued") return <span className="ml-1 text-[10px] text-white/70" aria-label="Status: queued">⌛</span>;
  if (status === "failed") return <span className="ml-1 text-[10px] text-red-100" aria-label="Status: failed">!</span>;
  const color = status === "read" ? "text-sky-500" : "text-white/70";
  return (
    <span className={cn("ml-1 inline-flex text-[10px]", color)} aria-label={`Status: ${status}`}>
      {status === "sent" ? "✓" : "✓✓"}
    </span>
  );
}

const UNNAMED_COLLEAGUE = "Pessoa da equipe";

function assigneeLabel(conversation: WaConversation, people: ReadonlyArray<{ id: string; name: string }>): string {
  if (conversation.assignedTo === "sofia") return "Sofia IA";
  if (conversation.assignedTo === "me") return "Atribuída a mim";
  if (conversation.assignedTo !== "colleague") return "Não atribuída";
  const name = personLabel(conversation.assigneeActorId, { people, empty: UNNAMED_COLLEAGUE });
  return `Atribuída a ${name === UNNAMED_COLLEAGUE ? "outra pessoa da equipe" : name}`;
}

type FilterTab = "all" | "unread" | "mine" | "sofia";

interface Pending {
  file: File;
  dataUrl: string;
  isImage: boolean;
}

interface Props {
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewConversation: () => void;
  fallbackProvider?: "meta_whatsapp" | "evolution";
}

export function ConversationsPanel({ selectedId, onSelect, onNewConversation, fallbackProvider }: Props) {
  const companyZone = useCompanyZone();
  const companyId = useTenant().tenant.company.id;
  const backendMode = runtime.USE_REST_API;
  const conversations = useWhatsappStore((s) => s.conversations);
  const loading = useWhatsappStore((s) => s.loading);
  const error = useWhatsappStore((s) => s.error);
  const loadConversations = useWhatsappStore((s) => s.loadConversations);
  const sendMessage = useWhatsappStore((s) => s.sendMessage);
  const receiveMessage = useWhatsappStore((s) => s.receiveMessage);
  const markRead = useWhatsappStore((s) => s.markConversationRead);
  const quickReplies = useWhatsappStore((s) => s.quickReplies);
  const { members } = useAuditActorNames(backendMode);

  const [search, setSearch] = useState("");
  const [body, setBody] = useState("");
  const [tab, setTab] = useState<FilterTab>("all");
  const [pending, setPending] = useState<Pending | null>(null);
  const [sending, setSending] = useState(false);
  const [typingId, setTypingId] = useState<string | null>(null);
  const [evaluations, setEvaluations] = useState<Record<string, -1 | 1>>({});
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshInFlight = useRef(false);
  const messagesViewport = useRef<HTMLDivElement | null>(null);
  const previousConversationId = useRef<string | null>(null);
  const isNearLatestMessage = useRef(true);

  const evaluateResponse = async (message: WaMessage, score: -1 | 1) => {
    if (!selected) return;
    try {
      await observabilityService.evaluateSofiaResponse({
        messageId: message.id,
        score,
      });
      setEvaluations((current) => ({ ...current, [message.id]: score }));
      toast.success(score === 1 ? "Resposta marcada como útil" : "Resposta marcada para melhoria");
    } catch (evaluationError) {
      toast.error(evaluationError instanceof Error ? evaluationError.message : "Não foi possível salvar a avaliação");
    }
  };

  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  useEffect(() => {
    if (!backendMode) return;

    const refresh = async () => {
      if (refreshInFlight.current) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

      refreshInFlight.current = true;
      try {
        await loadConversations({ silent: true });
      } finally {
        refreshInFlight.current = false;
      }
    };

    const interval = window.setInterval(() => {
      void refresh();
    }, BACKEND_INBOX_REFRESH_MS);

    window.addEventListener("focus", refresh);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
    };
  }, [backendMode, loadConversations]);

  useEffect(() => {
    return () => {
      if (typingTimer.current) clearTimeout(typingTimer.current);
    };
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    let list = [...conversations];
    if (tab === "unread") list = list.filter((c) => c.unreadCount > 0);
    else if (tab === "mine") list = list.filter((c) => c.assignedTo === "me");
    else if (tab === "sofia") list = list.filter((c) => c.assignedTo === "sofia");
    list.sort((a, b) => new Date(b.lastMessageAt).getTime() - new Date(a.lastMessageAt).getTime());
    if (!q) return list;
    return list.filter(
      (c) =>
        c.contactName.toLowerCase().includes(q) ||
        c.phoneNumber.replace(/\D/g, "").includes(q.replace(/\D/g, "")),
    );
  }, [conversations, search, tab]);

  const selected: WaConversation | undefined = conversations.find((c) => c.id === selectedId);
  const emptyTitle = loading ? "Carregando conversas" : error ? "WhatsApp indisponível" : "Nenhuma conversa";
  const emptyDescription = loading
    ? "Buscando conversas reais no backend DZ23."
    : error
      ? error
      : search
        ? "Nenhum resultado para sua busca."
        : tab !== "all"
          ? "Nenhuma conversa neste filtro."
          : "Inicie uma conversa para ver aqui.";

  // Provider ativo da tenant (Evolution ou Meta Cloud). Nenhum envio real é feito.
  const activeConnection = useWhatsAppProvidersStore((s) =>
    s.connections.find((c) => c.id === s.activeConnectionId) ?? null,
  );
  const activeProvider = activeConnection?.provider ?? null;
  const provider = selected?.provider
    ?? fallbackProvider
    ?? (activeProvider === "meta_cloud" ? "meta_whatsapp" : activeProvider);
  const lastInboundAt = selected
    ? [...selected.messages].reverse().find((m) => m.direction === "in")?.createdAt
    : undefined;
  const withinWindow = provider !== "meta_whatsapp" || isWithinMetaWindow(lastInboundAt);

  const grouped = useMemo(() => {
    if (!selected) return [] as { day: string; items: WaMessage[] }[];
    const out: { day: string; items: WaMessage[] }[] = [];
    for (const m of selected.messages) {
      const label = dayLabel(m.createdAt, companyZone);
      const last = out[out.length - 1];
      if (last && last.day === label) last.items.push(m);
      else out.push({ day: label, items: [m] });
    }
    return out;
  }, [selected, companyZone]);

  const lastMessageId = selected?.messages.at(-1)?.id ?? null;

  useLayoutEffect(() => {
    const viewport = messagesViewport.current;
    if (!viewport || !selectedId) return;
    const conversationChanged = previousConversationId.current !== selectedId;
    previousConversationId.current = selectedId;
    if (!conversationChanged && !isNearLatestMessage.current) return;
    viewport.scrollTop = viewport.scrollHeight;
    isNearLatestMessage.current = true;
  }, [lastMessageId, selectedId]);

  useEffect(() => {
    if (selectedId || filtered.length === 0) return;
    onSelect(filtered[0].id);
  }, [filtered, onSelect, selectedId]);

  const handleSelect = (id: string) => {
    onSelect(id);
    markRead(id);
  };

  const triggerTypingReply = (convId: string, replyBody: string) => {
    setTypingId(convId);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => {
      receiveMessage(convId, replyBody);
      setTypingId((curr) => (curr === convId ? null : curr));
    }, 1400);
  };

  const send = async () => {
    if (!selected || sending) return;
    const text = body.trim();
    if (!text && !pending) return;
    let sent: WaMessageStatus | false = false;
    setSending(true);
    try {
      if (pending) {
        const uploaded = backendMode ? await WhatsAppMediaApiClient.upload(companyId, pending.file) : undefined;
        sent = await sendMessage(selected.id, text, pending.isImage ? "image" : "file", {
          mediaName: pending.file.name,
          mediaDataUrl: pending.dataUrl,
          mediaMime: pending.file.type || "application/octet-stream",
          ...(uploaded ? { mediaAssetId: uploaded.assetId } : {}),
        });
        if (sent) setPending(null);
      } else {
        sent = await sendMessage(selected.id, text);
      }
    } catch (uploadError) {
      toast.error(uploadError instanceof Error ? uploadError.message : "Não foi possível preparar o anexo.");
      return;
    } finally {
      setSending(false);
    }
    if (!sent) {
      toast.error(useWhatsappStore.getState().error ?? error ?? "Mensagem não foi enviada.");
      return;
    }
    setBody("");
    if (sent === "queued") {
      toast.success("Mensagem enfileirada para envio", {
        description: "O provedor ainda precisa aceitar e entregar a mensagem.",
      });
    } else if (sent === "sent") {
      toast.success("Mensagem aceita pelo provedor", {
        description: "A entrega ao cliente ainda não foi confirmada.",
      });
    } else if (sent === "delivered" || sent === "read") {
      toast.success(sent === "read" ? "Mensagem lida pelo cliente" : "Mensagem entregue ao cliente");
    } else if (sent === "failed") {
      toast.error("O provedor recusou a mensagem.");
    }
    if (!backendMode && selected.assignedTo === "sofia") {
      triggerTypingReply(selected.id, "Recebido! Vou verificar e já te respondo. 🤖");
    }
  };

  const applyQuickReply = async (convId: string, message: string) => {
    setBody("");
    const sent = await sendMessage(convId, message);
    if (!sent) {
      toast.error(useWhatsappStore.getState().error ?? error ?? "Resposta rápida não foi enviada.");
      return;
    }
    if (sent === "queued") {
      toast.success("Resposta enfileirada para envio", {
        description: "O provedor ainda precisa aceitar e entregar a mensagem.",
      });
    } else if (sent === "sent") {
      toast.success("Resposta aceita pelo provedor", {
        description: "A entrega ao cliente ainda não foi confirmada.",
      });
    } else if (sent === "delivered" || sent === "read") {
      toast.success(sent === "read" ? "Resposta lida pelo cliente" : "Resposta entregue ao cliente");
    } else if (sent === "failed") {
      toast.error("O provedor recusou a resposta.");
    }
    if (!backendMode) {
      triggerTypingReply(convId, "Obrigada pela mensagem! 😊");
    }
  };

  const insertEmoji = (emoji: string) => {
    const el = textareaRef.current;
    if (!el) {
      setBody((b) => b + emoji);
      return;
    }
    const start = el.selectionStart ?? body.length;
    const end = el.selectionEnd ?? body.length;
    const next = body.slice(0, start) + emoji + body.slice(end);
    setBody(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + emoji.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      setPending({ file, dataUrl, isImage: file.type.startsWith("image/") });
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      {/* Conversation list */}
      <aside className="sofia-surface flex h-[560px] min-w-0 flex-col rounded-lg">
        <div className="border-b border-border p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-9 pl-8"
              placeholder="Buscar por nome ou número"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <Tabs value={tab} onValueChange={(v) => setTab(v as FilterTab)} className="mt-2">
            <TabsList className="grid h-8 w-full grid-cols-4 p-0.5">
              <TabsTrigger value="all" className="text-[11px]">Todas</TabsTrigger>
              <TabsTrigger value="unread" className="text-[11px]">Não lidas</TabsTrigger>
              <TabsTrigger value="mine" className="text-[11px]">Minhas</TabsTrigger>
              <TabsTrigger value="sofia" className="text-[11px]">Sofia IA</TabsTrigger>
            </TabsList>
          </Tabs>
          <Button size="sm" className="mt-2 w-full gap-2" onClick={onNewConversation}>
            <MessageCircle className="h-4 w-4" /> Nova conversa
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {filtered.length === 0 ? (
            <div className="p-4">
              <EmptyState
                icon={MessageCircle}
                title={emptyTitle}
                description={emptyDescription}
              />
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {filtered.map((c) => {
                const last = c.messages.at(-1);
                const active = c.id === selectedId;
                const preview = last
                  ? last.type === "image"
                    ? "📷 Imagem"
                    : last.type === "file"
                      ? `📎 ${last.mediaName ?? "Arquivo"}`
                      : last.body
                  : c.phoneNumber;
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => handleSelect(c.id)}
                      className={cn(
                        "w-full px-3 py-3 text-left transition-colors hover:bg-muted/60",
                        active && "bg-primary/5",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="truncate text-sm font-semibold">{c.contactName}</p>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {relativeTime(c.lastMessageAt, companyZone)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="truncate text-xs text-muted-foreground">{preview}</p>
                        {c.unreadCount > 0 && (
                          <Badge className="h-5 min-w-5 justify-center bg-emerald-600 px-1.5 text-[10px] text-white hover:bg-emerald-600">
                            {c.unreadCount}
                          </Badge>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Conversation panel */}
      <section className="sofia-surface flex h-[560px] min-w-0 flex-col rounded-lg">
        {!selected ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={MessageCircle}
              title="Selecione uma conversa"
              description="Escolha uma conversa à esquerda ou inicie uma nova com qualquer número."
            />
          </div>
        ) : (
          <>
            <header className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold">{selected.contactName}</p>
                <p className="truncate text-xs text-muted-foreground">{selected.phoneNumber}</p>
              </div>
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Badge variant="outline" className="text-[10px]">
                  {provider === "meta_whatsapp" ? "Meta Cloud" : provider === "evolution" ? "Evolution" : "Canal não identificado"}
                </Badge>
                <Badge variant="outline" className="text-[10px]">
                  {assigneeLabel(selected, members)}
                </Badge>
              </div>
            </header>

            <div
              ref={messagesViewport}
              className="flex-1 space-y-2 overflow-y-auto bg-muted/30 p-4"
              onScroll={(event) => {
                const viewport = event.currentTarget;
                isNearLatestMessage.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 96;
              }}
            >
              {selected.messages.length === 0 ? (
                <p className="mt-8 text-center text-xs text-muted-foreground">
                  Nenhuma mensagem ainda — diga olá!
                </p>
              ) : (
                grouped.map((group) => (
                  <div key={group.day} className="space-y-2">
                    <div className="flex justify-center">
                      <span className="rounded-full bg-background px-3 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground shadow-sm">
                        {group.day}
                      </span>
                    </div>
                    {group.items.map((m) => (
                      <div
                        key={m.id}
                        className={cn(
                          "max-w-[78%] rounded-lg px-3 py-2 text-sm shadow-sm",
                          m.direction === "out"
                            ? "ml-auto bg-emerald-600 text-white"
                            : "bg-white text-foreground",
                        )}
                      >
                        {m.type === "image" && m.mediaDataUrl && (
                          <img
                            src={m.mediaDataUrl}
                            alt={m.mediaName ?? "Imagem enviada"}
                            className="mb-1 max-h-48 rounded-md object-cover"
                          />
                        )}
                        {m.type === "file" && (
                          <div
                            className={cn(
                              "mb-1 flex items-center gap-2 rounded-md px-2 py-1.5 text-xs",
                              m.direction === "out" ? "bg-emerald-700/40" : "bg-muted",
                            )}
                          >
                            <FileText className="h-4 w-4 shrink-0" />
                            <span className="truncate">{m.mediaName ?? "Arquivo"}</span>
                          </div>
                        )}
                        {m.body && <p className="break-words whitespace-pre-wrap leading-snug [overflow-wrap:anywhere]">{m.body}</p>}
                        <p
                          className={cn(
                            "mt-1 flex items-center justify-end text-[10px]",
                            m.direction === "out" ? "text-white/80" : "text-muted-foreground",
                          )}
                        >
                          {formatInstant(m.createdAt, companyZone, "hora")}
                          {m.direction === "out" && <StatusTicks status={m.status} />}
                        </p>
                        {m.direction === "out" && selected.assignedTo === "sofia" && (
                          <div className="mt-1 flex justify-end gap-1" aria-label="Avaliar resposta da Sofia">
                            <button type="button" aria-label="Resposta útil" title="Resposta útil" className={cn("rounded p-1 hover:bg-white/20", evaluations[m.id] === 1 && "bg-white/25")} onClick={() => void evaluateResponse(m, 1)}><ThumbsUp className="h-3 w-3" /></button>
                            <button type="button" aria-label="Resposta precisa melhorar" title="Resposta precisa melhorar" className={cn("rounded p-1 hover:bg-white/20", evaluations[m.id] === -1 && "bg-white/25")} onClick={() => void evaluateResponse(m, -1)}><ThumbsDown className="h-3 w-3" /></button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                ))
              )}
              {typingId === selected.id && (
                <div
                  className="flex max-w-[78%] items-center gap-1.5 rounded-lg bg-white px-3 py-2 text-sm text-muted-foreground shadow-sm"
                  aria-live="polite"
                >
                  <span className="text-xs">digitando</span>
                  <span className="flex gap-0.5">
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.3s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground [animation-delay:-0.15s]" />
                    <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted-foreground" />
                  </span>
                </div>
              )}
            </div>

            <div className="border-t border-border p-3">
              {!withinWindow && (
                <div className="mb-2 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
                  <span className="mt-0.5">⚠</span>
                  <div>
                    <p className="font-medium">Fora da janela de 24h (Meta Cloud)</p>
                    <p>
                      Envio livre bloqueado. Use um template aprovado em{" "}
                      <a href="/dashboard/configuracoes/integracoes/meta_whatsapp" className="underline">
                        Integrações › WhatsApp oficial (Meta)
                      </a>
                      .
                    </p>
                  </div>
                </div>
              )}
              {pending && (
                <div className="mb-2 flex items-center gap-2 rounded-md border border-border bg-muted/40 p-2">
                  {pending.isImage ? (
                    <img
                      src={pending.dataUrl}
                      alt={pending.file.name}
                      className="h-12 w-12 rounded object-cover"
                    />
                  ) : (
                    <div className="flex h-12 w-12 items-center justify-center rounded bg-background">
                      <FileText className="h-5 w-5 text-muted-foreground" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{pending.file.name}</p>
                    <p className="text-[10px] text-muted-foreground">
                      {(pending.file.size / 1024).toFixed(1)} KB · preview local
                    </p>
                  </div>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-7 w-7"
                    onClick={() => setPending(null)}
                    aria-label="Remover anexo"
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              )}
              <Textarea
                ref={textareaRef}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (withinWindow) send();
                  }
                }}
                placeholder='Mensagem — digite "/" para usar respostas rápidas'
                className="min-h-16 resize-none"
              />
              {body.startsWith("/") && quickReplies.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {quickReplies
                    .filter((q) => q.shortcut.toLowerCase().startsWith(body.toLowerCase()))
                    .map((q) => (
                      <button
                        key={q.id}
                        type="button"
                        onClick={() => applyQuickReply(selected.id, q.message)}
                        className="rounded-md border border-border bg-background px-2 py-1 text-xs hover:bg-muted"
                      >
                        <span className="font-mono text-primary">{q.shortcut}</span>{" "}
                        <span className="text-muted-foreground">— {q.message.slice(0, 36)}…</span>
                      </button>
                    ))}
                </div>
              )}
              <div className="mt-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        className="h-8 w-8"
                        aria-label="Inserir emoji"
                      >
                        <Smile className="h-4 w-4" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="w-72 p-2">
                      <div className="space-y-2">
                        {EMOJI_GROUPS.map((group) => (
                          <div key={group.label}>
                            <p className="mb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                              {group.label}
                            </p>
                            <div className="grid grid-cols-8 gap-0.5">
                              {group.emojis.map((e) => (
                                <button
                                  key={e}
                                  type="button"
                                  onClick={() => insertEmoji(e)}
                                  className="rounded p-1 text-lg leading-none hover:bg-muted"
                                  aria-label={`Emoji ${e}`}
                                >
                                  {e}
                                </button>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="h-8 w-8"
                    aria-label="Anexar arquivo"
                    disabled={sending}
                    onClick={() => fileRef.current?.click()}
                  >
                    <Paperclip className="h-4 w-4" />
                  </Button>
                  <input
                    ref={fileRef}
                    type="file"
                    className="hidden"
                    onChange={onPickFile}
                    disabled={sending}
                    accept="image/png,image/jpeg,image/webp,application/pdf,.docx,.xlsx,.csv"
                  />
                  <p className="ml-1 hidden text-[10px] text-muted-foreground md:block">
                    Enter envia · Shift+Enter quebra linha
                  </p>
                </div>
                <Button
                  size="sm"
                  className="gap-2"
                  onClick={send}
                  disabled={sending || (!body.trim() && !pending) || !withinWindow}
                >
                  <Send className="h-3.5 w-3.5" /> {sending ? "Enviando..." : "Enviar"}
                </Button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
