import { useMemo, useState } from "react";
import { Search, Filter, CircleDot } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { InboxThread } from "@/stores/inboxStore";
import { useServiceSettingsStore } from "@/stores/serviceSettingsStore";

import { tagLabel } from "./inbox-labels";

const PRIORITY_RANK: Record<string, number> = { Alta: 0, "Média": 1, Baixa: 2 };

function latestActivityFirst(a: InboxThread, b: InboxThread) {
  return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
}

interface Props {
  threads: InboxThread[];
  activeId: string | null;
  onSelect: (id: string) => void;
}

function formatRel(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return "agora";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function slaBadge(iso: string, status: string) {
  if (status === "Resolvida") return null;
  const diff = new Date(iso).getTime() - Date.now();
  if (diff < 0) return <Badge variant="destructive" className="h-5 px-1.5 text-[10px]">Prazo vencido</Badge>;
  if (diff < 60 * 60_000) return <Badge className="h-5 bg-amber-500 px-1.5 text-[10px] text-white hover:bg-amber-500">Vence em menos de 1 h</Badge>;
  return null;
}

export function ConversationList({ threads, activeId, onSelect }: Props) {
  const [q, setQ] = useState("");
  const [channel, setChannel] = useState<string>("all");
  const [status, setStatus] = useState<string>("all");
  const [onlyUnread, setOnlyUnread] = useState(false);
  const density = useServiceSettingsStore((s) => s.density);
  const showPreview = useServiceSettingsStore((s) => s.showPreview);
  const showSlaBadges = useServiceSettingsStore((s) => s.showSlaBadges);
  const queueOrder = useServiceSettingsStore((s) => s.queueOrder);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    const list = threads.filter((t) => {
      if (channel !== "all" && t.channel !== channel) return false;
      if (status !== "all" && t.status !== status) return false;
      if (onlyUnread && !t.unread) return false;
      if (term) {
        const hay = `${t.customer} ${t.tags.join(" ")} ${t.messages.at(-1)?.body ?? ""}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });
    if (queueOrder === "priority") {
      list.sort((a, b) => (
        (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9)
        || latestActivityFirst(a, b)
      ));
    } else if (queueOrder === "sla") {
      list.sort((a, b) => (
        new Date(a.slaDueAt).getTime() - new Date(b.slaDueAt).getTime()
        || latestActivityFirst(a, b)
      ));
    } else if (queueOrder === "recent") {
      list.sort(latestActivityFirst);
    } else {
      list.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    }
    return list;
  }, [threads, q, channel, status, onlyUnread, queueOrder]);

  return (
    <section className="sofia-surface flex h-full min-h-0 flex-col overflow-hidden rounded-lg">
      <div className="space-y-2 border-b border-border p-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Buscar por cliente, etiqueta ou mensagem"
            className="h-8 pl-8 text-sm"
          />
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Select value={channel} onValueChange={setChannel}>
            <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Canal" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos os canais</SelectItem>
              <SelectItem value="WhatsApp">WhatsApp</SelectItem>
              <SelectItem value="Chat">Chat</SelectItem>
            </SelectContent>
          </Select>
          <Select value={status} onValueChange={setStatus}>
            <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Situação" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todas as situações</SelectItem>
              <SelectItem value="Aberta">Aberta</SelectItem>
              <SelectItem value="Aguardando">Aguardando</SelectItem>
              <SelectItem value="Em atendimento">Em atendimento</SelectItem>
              <SelectItem value="Resolvida">Resolvida</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <button
          type="button"
          onClick={() => setOnlyUnread((v) => !v)}
          className={cn(
            "flex w-full items-center justify-center gap-1 rounded-md border border-border py-1 text-xs transition-colors",
            onlyUnread ? "bg-primary text-primary-foreground" : "hover:bg-muted",
          )}
        >
          <Filter className="h-3 w-3" />
          {onlyUnread ? "Somente não lidas" : "Mostrar todas"}
        </button>
      </div>
      <ScrollArea type="always" className="min-h-0 flex-1" aria-label="Lista de conversas com rolagem">
        <div className="space-y-1 p-2">
          {filtered.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-muted-foreground">
              Nenhuma conversa com estes filtros.
            </p>
          ) : filtered.map((t) => {
            const last = t.messages.at(-1);
            const isActive = t.id === activeId;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onSelect(t.id)}
                className={cn(
                  "w-full rounded-md border text-left transition-colors",
                  density === "compact" ? "p-2" : "p-2.5",
                  isActive ? "border-primary bg-primary/5" : "border-transparent hover:bg-muted",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {t.unread && <CircleDot className="h-3 w-3 shrink-0 text-primary" />}
                    <p className="truncate text-sm font-semibold">{t.customer}</p>
                  </div>
                  <span className="shrink-0 text-[10px] text-muted-foreground">{formatRel(t.updatedAt)}</span>
                </div>
                {showPreview && (
                  <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                    {last?.author === "agent" ? "Você: " : ""}{last?.body ?? "—"}
                  </p>
                )}
                <div className={cn("flex flex-wrap items-center gap-1", density === "compact" ? "mt-1" : "mt-1.5")}>
                  <Badge variant="outline" className="h-5 px-1.5 text-[10px]">{t.channel}</Badge>
                  <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{t.status}</Badge>
                  {showSlaBadges && slaBadge(t.slaDueAt, t.status)}
                  {t.tags.slice(0, 2).map((tag) => (
                    <Badge key={tag} variant="outline" className="h-5 px-1.5 text-[10px]">{tagLabel(tag)}</Badge>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      </ScrollArea>
    </section>
  );
}
