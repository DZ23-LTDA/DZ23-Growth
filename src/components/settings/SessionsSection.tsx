import { useEffect, useState } from "react";
import { Laptop, LogOut, Smartphone, Tablet, Monitor } from "lucide-react";
import { toast } from "sonner";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/common/SettingsSection";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { EmptyState } from "@/components/common/EmptyState";
import { runtime } from "@/config/runtime";
import { passkeyErrorMessage } from "@/services/auth/passkey-errors";
import { useAuth } from "@/hooks/useAuth";
import { useSettingsExtraStore } from "@/stores/settingsExtraStore";
import type { DeviceSession } from "@/services/auth/auth-api-client";
import type { SessionDeviceKind } from "@/types/settings-extra";

const DEVICE_ICON: Record<SessionDeviceKind, typeof Laptop> = {
  desktop: Laptop,
  mobile: Smartphone,
  tablet: Tablet,
  unknown: Monitor,
};

const INITIAL_VISIBLE_SESSIONS = 8;

interface DisplaySession {
  id: string;
  device: SessionDeviceKind;
  userAgent: string;
  ipAddress: string;
  location?: string;
  lastActiveAt: string;
  current: boolean;
}

function detectDevice(userAgent: string): SessionDeviceKind {
  if (/tablet|ipad/i.test(userAgent)) return "tablet";
  if (/mobile|android|iphone/i.test(userAgent)) return "mobile";
  if (userAgent) return "desktop";
  return "unknown";
}

function mapDeviceSession(session: DeviceSession): DisplaySession {
  const label = session.deviceLabel || session.userAgentHint || "Dispositivo";
  return {
    id: session.sessionId,
    device: detectDevice(label),
    userAgent: label,
    ipAddress: session.ipHint || "IP protegido",
    location: session.ipHint || undefined,
    lastActiveAt: session.lastUsedAt || session.createdAt || new Date().toISOString(),
    current: !!session.current,
  };
}

function timeAgo(iso: string) {
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true, locale: ptBR });
  } catch {
    return "-";
  }
}

export function SessionsSection() {
  const backendRequired = runtime.USE_REST_API;
  const auth = useAuth();
  const { sessions: localSessions, revokeSession: revokeLocalSession, revokeAllOtherSessions } = useSettingsExtraStore();
  const [apiSessions, setApiSessions] = useState<DisplaySession[]>([]);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    if (!backendRequired) return;
    let cancelled = false;
    setLoading(true);
    auth
      .listSessions()
      .then((items) => {
        if (!cancelled) setApiSessions(items.map(mapDeviceSession));
      })
      .catch(() => {
        if (!cancelled) toast.error("Não foi possível carregar as sessoes.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auth, backendRequired]);

  const sessions = (backendRequired ? apiSessions : localSessions).toSorted((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1;
    return new Date(right.lastActiveAt).getTime() - new Date(left.lastActiveAt).getTime();
  });
  const others = sessions.filter((s) => !s.current);
  const visibleSessions = showAll ? sessions : sessions.slice(0, INITIAL_VISIBLE_SESSIONS);
  const hiddenCount = sessions.length - visibleSessions.length;

  async function revoke(id: string) {
    setRevokingId(id);
    try {
      if (backendRequired) {
        await auth.revokeSession(id);
        setApiSessions((current) => current.filter((session) => session.id !== id));
      } else {
        revokeLocalSession(id);
      }
      toast.success("Sessao encerrada");
    } catch {
      toast.error("Não foi possível encerrar a sessao.");
    } finally {
      setRevokingId(null);
    }
  }

  async function revokeOthers() {
    setRevokingId("all");
    try {
      if (backendRequired) {
        const revokedCount = await auth.revokeOtherSessions();
        setApiSessions((current) => current.filter((session) => session.current));
        toast.success(`${revokedCount} ${revokedCount === 1 ? "sessão encerrada" : "sessões encerradas"}`);
      } else {
        revokeAllOtherSessions();
        toast.success("Outras sessoes encerradas");
      }
      setConfirmAll(false);
    } catch (error) {
      setConfirmAll(false);
      toast.error(passkeyErrorMessage(error, "Não foi possível encerrar as outras sessões."));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <SettingsSection
      title="Sessões ativas"
      description="Dispositivos que estão conectados nesta conta. Encerre qualquer sessão suspeita."
      action={
        others.length > 0 ? (
          <Button variant="outline" size="sm" disabled={loading || revokingId === "all"} onClick={() => setConfirmAll(true)}>
            <LogOut className="mr-1.5 h-3.5 w-3.5" /> Encerrar outras sessões
          </Button>
        ) : undefined
      }
    >
      {loading ? (
        <EmptyState title="Carregando sessoes" description="Buscando os dispositivos autenticados na API." />
      ) : sessions.length === 0 ? (
        <EmptyState title="Nenhuma sessão ativa" description="Você não está autenticado em nenhum outro dispositivo." />
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{sessions.length} {sessions.length === 1 ? "sessão ativa" : "sessões ativas"}</span>
            <span>A sessão atual aparece primeiro; as demais estão em ordem de atividade.</span>
          </div>
          <ul className="divide-y divide-border rounded-md border border-border">
          {visibleSessions.map((s) => {
            const Icon = DEVICE_ICON[s.device];
            return (
              <li key={s.id} className="flex items-center gap-3 px-3 py-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-md bg-muted text-muted-foreground">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium text-foreground">{s.userAgent}</p>
                    {s.current && <Badge variant="secondary">Este dispositivo</Badge>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {s.location ?? s.ipAddress} · ativo {timeAgo(s.lastActiveAt)}
                  </p>
                </div>
                {!s.current && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!!revokingId}
                    onClick={() => void revoke(s.id)}
                  >
                    Encerrar
                  </Button>
                )}
              </li>
            );
          })}
          </ul>
          {sessions.length > INITIAL_VISIBLE_SESSIONS ? (
            <Button variant="outline" size="sm" className="w-full" onClick={() => setShowAll((current) => !current)}>
              {showAll ? "Mostrar menos" : `Mostrar todas (${hiddenCount} ocultas)`}
            </Button>
          ) : null}
        </div>
      )}

      <ConfirmDialog
        open={confirmAll}
        onOpenChange={setConfirmAll}
        title="Encerrar todas as outras sessões?"
        description="Você seguirá conectado neste dispositivo. Todos os demais serão desconectados."
        destructive
        confirmLabel="Encerrar demais"
        onConfirm={() => void revokeOthers()}
      />
    </SettingsSection>
  );
}
