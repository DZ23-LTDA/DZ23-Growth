import { AlertCircle } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { isAvailable } from "@/app/modules/types";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AI_REQUESTS_PATH } from "@/features/connection-actions/api";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useApiKeys, useApiLogs, useWebhooks } from "@/services/hooks/useDeveloper";
import { Stat } from "./developers/_shared";
import { OverviewTab } from "./developers/components/OverviewTab";
import { ApiKeysTab } from "./developers/components/ApiKeysTab";
import { WebhooksTab } from "./developers/components/WebhooksTab";
import { EventsTab } from "./developers/components/EventsTab";
import { LogsTab } from "./developers/components/LogsTab";
import { DocsTab } from "./developers/components/DocsTab";
import { TesterTab } from "./developers/components/TesterTab";
import { SdksTab } from "./developers/components/SdksTab";
import { runtime } from "@/config/runtime";

const DEVELOPER_TABS = [
  "overview",
  "keys",
  "webhooks",
  "events",
  "logs",
  "docs",
  "tester",
  "sdks",
] as const;

type DeveloperTab = (typeof DEVELOPER_TABS)[number];

function normalizeTab(value: string | null): DeveloperTab {
  return DEVELOPER_TABS.includes(value as DeveloperTab) ? (value as DeveloperTab) : "overview";
}

export function DevelopersPage() {
  const companyZone = useCompanyZone();
  usePageTitle("API & Desenvolvedores");
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = normalizeTab(searchParams.get("tab"));
  const apiKeys = useApiKeys();
  const webhooks = useWebhooks();
  const logs = useApiLogs();

  function handleTabChange(value: string) {
    const nextTab = normalizeTab(value);
    const nextParams = new URLSearchParams(searchParams);
    if (nextTab === "overview") {
      nextParams.delete("tab");
    } else {
      nextParams.set("tab", nextTab);
    }
    setSearchParams(nextParams, { replace: true });
  }

  const reqsToday = (logs.data ?? []).filter((l) => {
    const d = new Date(l.createdAt);
    const today = new Date();
    return d.toDateString() === today.toDateString();
  }).length;
  const errors24 = (logs.data ?? []).filter((l) => l.status >= 400).length;
  const lastEvent = (logs.data ?? []).find((l) => l.type === "webhook");

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">API & Desenvolvedores</h1>
        <p className="text-sm text-muted-foreground">
          Gerencie chaves de integração, webhooks, eventos e teste a ligação de outros programas com o DZ23.
        </p>
        {isAvailable("F7") ? <Link to={AI_REQUESTS_PATH} className="inline-flex min-h-11 items-center text-sm font-medium text-primary underline">Pedidos de IA para conferir</Link> : null}
      </div>

      <Alert>
        <AlertCircle className="h-4 w-4" />
        <AlertTitle>{runtime.USE_REST_API ? "Suas chaves e avisos ficam guardados no servidor" : "Modo de demonstração"}</AlertTitle>
        <AlertDescription>
          {runtime.USE_REST_API
            ? "Cada empresa vê só o que é dela e o que se faz aqui fica no histórico de ações. A proteção do acesso, a assinatura dos avisos e o tempo de guarda são cuidados pelo DZ23."
            : "Nada aqui vale de verdade. No sistema publicado, chaves e segredos são criados e guardados só no servidor."}
        </AlertDescription>
      </Alert>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        <Stat title="Chaves ativas" value={(apiKeys.data ?? []).filter((k) => k.active).length} />
        <Stat title="Webhooks ativos" value={(webhooks.data ?? []).filter((w) => w.active).length} />
        <Stat title="Pedidos hoje" value={reqsToday} />
        <Stat title="Pedidos com erro" value={errors24} />
        <Stat title="Último aviso enviado" value={lastEvent ? formatInstant(lastEvent.createdAt, companyZone, "hora-segundos") : "-"} />
      </div>

      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <TabsList className="flex flex-wrap">
          <TabsTrigger value="overview">Visão geral</TabsTrigger>
          <TabsTrigger value="keys">Chaves de integração</TabsTrigger>
          <TabsTrigger value="webhooks">Webhooks</TabsTrigger>
          <TabsTrigger value="events">Eventos</TabsTrigger>
          <TabsTrigger value="logs">Registros</TabsTrigger>
          <TabsTrigger value="docs">Documentação</TabsTrigger>
          <TabsTrigger value="tester">Testador</TabsTrigger>
          <TabsTrigger value="sdks">SDKs</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-4"><OverviewTab /></TabsContent>
        <TabsContent value="keys" className="mt-4"><ApiKeysTab /></TabsContent>
        <TabsContent value="webhooks" className="mt-4"><WebhooksTab /></TabsContent>
        <TabsContent value="events" className="mt-4"><EventsTab /></TabsContent>
        <TabsContent value="logs" className="mt-4"><LogsTab /></TabsContent>
        <TabsContent value="docs" className="mt-4"><DocsTab /></TabsContent>
        <TabsContent value="tester" className="mt-4"><TesterTab /></TabsContent>
        <TabsContent value="sdks" className="mt-4"><SdksTab /></TabsContent>
      </Tabs>
    </div>
  );
}
