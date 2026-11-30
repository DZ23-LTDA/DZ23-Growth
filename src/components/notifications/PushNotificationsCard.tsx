import { useEffect, useState } from "react";
import { Bell, BellOff, BellRing, CheckCircle2, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { logError } from "@/lib/logger";
import { api, apiRequest } from "@/lib/api";
import {
  getCurrentSubscription,
  getPermission,
  isPushSupported,
  requestPermission,
  subscribeToPush,
  unsubscribeFromPush,
  type PushPermission,
} from "@/lib/push";

const DISMISS_KEY = "sofia.push.banner.dismissed";

type Props = {
  variant?: "banner" | "card";
  className?: string;
};

export function PushNotificationsCard({ variant = "banner", className }: Props) {
  const [permission, setPermission] = useState<PushPermission>("default");
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(
    () => typeof window !== "undefined" && localStorage.getItem(DISMISS_KEY) === "1",
  );

  useEffect(() => {
    setPermission(getPermission());
    if (isPushSupported()) {
      getCurrentSubscription().then((s) => setSubscribed(!!s)).catch(() => undefined);
    }
  }, []);

  async function enable() {
    if (!isPushSupported()) {
      toast.error("Seu navegador não suporta notificações push.");
      return;
    }
    setBusy(true);
    try {
      const perm = await requestPermission();
      setPermission(perm);
      if (perm !== "granted") {
        toast.error("Permissão negada. Você pode ativar nas configurações do navegador.");
        return;
      }
      const config = await api.get<{ data: { publicKey: string | null } }>("/api/push/config", {
        retry: false,
        skipGlobalErrorHandler: true,
      });
      if (!config.data.publicKey) {
        toast.error("Notificações ainda não estão configuradas para esta instalação.");
        return;
      }
      const sub = await subscribeToPush(config.data.publicKey);
      if (!sub) {
        toast.error("Não foi possível registrar este dispositivo.");
        return;
      }
      const json = sub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) {
        throw new Error("PUSH_SUBSCRIPTION_INVALID");
      }
      await api.post("/api/push/subscriptions", {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      }, { retry: false, skipGlobalErrorHandler: true });
      await api.post("/api/push/test", undefined, {
        retry: false,
        skipGlobalErrorHandler: true,
      });
      setSubscribed(true);
      toast.success("Notificações ativadas", {
        description: "Este dispositivo foi registrado e recebeu um teste real do DZ23.",
      });
    } catch (err) {
      logError("push", err);
      toast.error("Falha ao ativar notificações.");
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    try {
      const current = await getCurrentSubscription();
      if (current) {
        await apiRequest("/api/push/subscriptions", {
          method: "DELETE",
          body: { endpoint: current.endpoint },
          retry: false,
          skipGlobalErrorHandler: true,
        });
      }
      await unsubscribeFromPush();
      setSubscribed(false);
      toast.success("Notificações desativadas");
    } finally {
      setBusy(false);
    }
  }

  function dismiss() {
    localStorage.setItem(DISMISS_KEY, "1");
    setDismissed(true);
  }

  if (!isPushSupported()) return null;
  if (variant === "banner" && (dismissed || subscribed || permission === "denied")) return null;

  const granted = permission === "granted";

  return (
    <Card
      className={cn(
        "relative overflow-hidden border-border/60 bg-card/70 backdrop-blur transition-all",
        "duration-300 ease-out hover:shadow-md",
        variant === "banner" ? "mb-4 p-4" : "p-5",
        className,
      )}
    >
      <div className="flex items-start gap-4">
        <div
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-full transition-colors",
            granted ? "bg-emerald-100 text-emerald-700" : "bg-primary/10 text-primary",
          )}
        >
          {granted ? <CheckCircle2 className="h-5 w-5" /> : <BellRing className="h-5 w-5" />}
        </div>

        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold tracking-tight">
            {subscribed ? "Dispositivo registrado" : "Testar notificações neste dispositivo"}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {subscribed
              ? "O servidor confirmou o cadastro e entregou a notificação de teste."
              : "Registre este navegador e confirme a entrega de uma notificação de teste real do DZ23."}
          </p>

          <div className="mt-3 flex flex-wrap gap-2">
            {subscribed ? (
              <Button size="sm" variant="outline" onClick={disable} disabled={busy}>
                <BellOff className="mr-1.5 h-3.5 w-3.5" />
                Desativar
              </Button>
            ) : (
              <Button size="sm" onClick={enable} disabled={busy}>
                <Bell className="mr-1.5 h-3.5 w-3.5" />
                {busy ? "Testando…" : "Registrar e testar"}
              </Button>
            )}
            {variant === "banner" && !subscribed && (
              <Button size="sm" variant="ghost" onClick={dismiss}>
                Agora não
              </Button>
            )}
          </div>
        </div>

        {variant === "banner" && (
          <button
            type="button"
            onClick={dismiss}
            aria-label="Fechar"
            className="absolute right-2 top-2 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </Card>
  );
}
