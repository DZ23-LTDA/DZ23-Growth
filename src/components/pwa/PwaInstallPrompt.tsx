import { useEffect, useState } from "react";
import { Download, X } from "lucide-react";

import { Button } from "@/components/ui/button";

interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const DISMISSED_AT_KEY = "dz23:pwa-install-dismissed-at";
const DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Navegação privada ou site com armazenamento bloqueado lança erro ao ler ou
// gravar; o convite segue funcionando, só não lembra o "Agora não".
function readDismissedAt(): number {
  try {
    return Number(window.localStorage.getItem(DISMISSED_AT_KEY) ?? 0);
  } catch {
    return 0;
  }
}

function rememberDismissal(): void {
  try {
    window.localStorage.setItem(DISMISSED_AT_KEY, String(Date.now()));
  } catch {
    /* armazenamento indisponível */
  }
}

export function PwaInstallPrompt() {
  const [event, setEvent] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    const standalone = window.matchMedia?.("(display-mode: standalone)").matches
      || (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standalone) return;

    const dismissedAt = readDismissedAt();
    if (Date.now() - dismissedAt < DISMISS_TTL_MS) return;

    const handlePrompt = (browserEvent: Event) => {
      browserEvent.preventDefault();
      setEvent(browserEvent as InstallPromptEvent);
    };
    const handleInstalled = () => setEvent(null);
    window.addEventListener("beforeinstallprompt", handlePrompt);
    window.addEventListener("appinstalled", handleInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handlePrompt);
      window.removeEventListener("appinstalled", handleInstalled);
    };
  }, []);

  if (!event) return null;

  const dismiss = () => {
    rememberDismissal();
    setEvent(null);
  };

  return (
    <aside
      aria-label="Instalar aplicativo DZ23"
      className="fixed bottom-[calc(5.5rem+env(safe-area-inset-bottom))] right-5 md:bottom-5 z-50 w-[calc(100%-2.5rem)] max-w-sm rounded-2xl border border-border/80 bg-card p-4 shadow-2xl"
    >
      <button
        type="button"
        className="absolute right-3 top-3 rounded-full p-1 text-muted-foreground hover:bg-muted"
        onClick={dismiss}
        aria-label="Fechar convite de instalação"
      >
        <X className="h-4 w-4" />
      </button>
      <div className="flex gap-3 pr-6">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-sky-500 text-white shadow-sm">
          <Download className="h-5 w-5" />
        </div>
        <div>
          <p className="font-semibold">Instalar DZ23</p>
          <p className="mt-0.5 text-sm leading-5 text-muted-foreground">
            Acesse mais rápido no celular ou computador, como um aplicativo.
          </p>
        </div>
      </div>
      <div className="mt-4 flex items-center gap-2 pl-14">
        <Button
          size="sm"
          className="rounded-xl"
          onClick={async () => {
            await event.prompt();
            const choice = await event.userChoice;
            if (choice.outcome === "dismissed") {
              rememberDismissal();
            }
            setEvent(null);
          }}
        >
          Instalar
        </Button>
        <Button size="sm" variant="ghost" className="rounded-xl" onClick={dismiss}>
          Agora não
        </Button>
      </div>
    </aside>
  );
}
