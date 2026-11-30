import { useEffect, useState } from "react";
import { Download, HardDrive, RefreshCw, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SettingsSection } from "@/components/common/SettingsSection";

export function PwaSection() {
  const [installed, setInstalled] = useState(false);
  const [swActive, setSwActive] = useState(false);
  const [cacheMb, setCacheMb] = useState<number | null>(null);

  useEffect(() => {
    const isStandalone =
      window.matchMedia?.("(display-mode: standalone)").matches ||
      // iOS
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    setInstalled(!!isStandalone);

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then((regs) => {
        setSwActive(regs.some((r) => r.active !== null));
      });
    }

    if ("storage" in navigator && navigator.storage.estimate) {
      navigator.storage
        .estimate()
        .then((est) => setCacheMb(est.usage ? Math.round(est.usage / (1024 * 1024)) : 0))
        .catch(() => undefined);
    }
  }, []);

  async function checkForUpdates() {
    if (!("serviceWorker" in navigator)) return;
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((r) => r.update()));
    toast.success("Verificação concluída", {
      description: "Se houver uma nova versão, ela será aplicada na próxima navegação.",
    });
  }

  async function clearCache() {
    if ("caches" in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
    toast.success("Cache do app limpo");
  }

  return (
    <SettingsSection
      title="App instalável (PWA)"
      description="Configure a experiência de app instalado no celular ou desktop."
    >
      <dl className="grid gap-4 sm:grid-cols-3">
        <StatusTile
          icon={Smartphone}
          label="Instalação"
          value={installed ? "Instalado" : "Navegador"}
          tone={installed ? "success" : "neutral"}
        />
        <StatusTile
          icon={RefreshCw}
          label="Service Worker"
          value={swActive ? "Ativo" : "Inativo"}
          tone={swActive ? "success" : "neutral"}
        />
        <StatusTile
          icon={HardDrive}
          label="Cache do app"
          value={cacheMb === null ? "—" : `${cacheMb} MB`}
          tone="info"
        />
      </dl>

      <div className="flex flex-wrap gap-2 border-t border-border pt-4">
        <Button size="sm" variant="outline" onClick={checkForUpdates}>
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Verificar atualização
        </Button>
        <Button size="sm" variant="ghost" onClick={clearCache}>
          <HardDrive className="mr-1.5 h-3.5 w-3.5" /> Limpar cache
        </Button>
        {!installed && (
          <p className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
            <Download className="h-3.5 w-3.5" />
            Use o menu do navegador para instalar.
          </p>
        )}
      </div>
    </SettingsSection>
  );
}

function StatusTile({
  icon: Icon,
  label,
  value,
  tone,
}: {
  icon: typeof Smartphone;
  label: string;
  value: string;
  tone: "success" | "neutral" | "info";
}) {
  const toneMap = {
    success: "bg-emerald-50 text-emerald-700 ring-emerald-200",
    neutral: "bg-muted text-muted-foreground ring-border",
    info: "bg-primary/10 text-primary ring-primary/20",
  } as const;
  return (
    <div className="rounded-md border border-border bg-card p-3">
      <div className="flex items-center gap-2">
        <div className={`flex h-8 w-8 items-center justify-center rounded-md ring-1 ${toneMap[tone]}`}>
          <Icon className="h-4 w-4" />
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="text-sm font-medium text-foreground">{value}</dd>
        </div>
      </div>
      <Badge variant="outline" className="mt-2 text-[10px] uppercase">Preparado</Badge>
    </div>
  );
}
