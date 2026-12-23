import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { Headphones } from "lucide-react";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { InboxConsole } from "@/components/inbox/InboxConsole";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useInboxStore } from "@/stores/inboxStore";
import { usePageTitle } from "@/hooks/usePageTitle";
import { InboxApiClient } from "@/services/inbox-api-client";
import { useWorkspace } from "@/providers/useWorkspace";
import { runtime } from "@/config/runtime";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useTenant } from "@/hooks/useTenant";
import { ApiError } from "@/lib/http/ApiError";
import type { InboxThread } from "@/stores/inboxStore";

/**
 * F1-FIX12 item 6: o estado da carga das conversas (store) no formato que o `ScreenBody` lê.
 * Carregando até a primeira carga terminar; 403 → sem permissão; erro sem nenhuma conversa →
 * erro com "Tentar de novo"; com conversas, a tela fica pronta (a store guarda as últimas).
 */
function storeThreadsState(input: {
  threads: InboxThread[];
  loading: boolean;
  settled: boolean;
  forbidden: boolean;
  error: string | null;
  retry: () => Promise<void>;
}): UseQueryResult<unknown> {
  const failure = input.forbidden
    ? new ApiError({ code: "forbidden", httpStatus: 403, message: "Sem permissão para ver o atendimento." })
    : input.error && input.threads.length === 0 && !input.loading
      ? new Error(input.error)
      : null;
  const ready = !input.loading && input.settled && failure === null;
  return {
    data: ready ? input.threads : undefined,
    error: failure,
    isError: failure !== null,
    isPlaceholderData: false,
    dataUpdatedAt: 0,
    refetch: input.retry,
  } as unknown as UseQueryResult<unknown>;
}

export function InboxPage() {
  usePageTitle("Atendimento");
  const threads = useInboxStore((s) => s.threads);
  const open = threads.filter((t) => t.status !== "Resolvida").length;
  const loading = useInboxStore((s) => s.loading);
  const setActive = useInboxStore((s) => s.setActive);
  // A lista só "terminou de carregar" depois de uma carga de verdade: antes dela `loading` também
  // é falso e a conversa pedida pareceria inexistente.
  const [loadSettled, setLoadSettled] = useState(false);
  const sawLoading = useRef(false);
  useEffect(() => {
    if (loading) sawLoading.current = true;
    else if (sawLoading.current) setLoadSettled(true);
  }, [loading]);

  // F1-G3: a paleta abre a conversa achada na busca (`?registro=<id da conversa>`).
  useRecordFromUrl({
    records: threads,
    ready: !loading && (threads.length > 0 || loadSettled || !runtime.USE_REST_API),
    onOpen: (thread) => setActive(thread.id),
  });
  const [awaitingFirstConversation, setAwaitingFirstConversation] = useState(false);
  const completionStarted = useRef(false);
  const { ready: workspaceReady, preferences, updatePreferences } = useWorkspace();
  // F1-B7/F1-FIX9/F1-FIX12 item 6: a carga das conversas da store é a fonte ÚNICA do estado da tela —
  // sem segunda consulta (eram 2 GETs por abertura e uma falha só dela trocava a caixa inteira pela
  // tela de erro mesmo com conversas na store). A página pede a primeira carga (uma vez por
  // abertura; a caixa não repete, `initialLoad={false}`, e segue só com a atualização periódica).
  // Erro só vira a tela de erro quando não há nenhuma conversa confirmada; com conversas, a store
  // mantém as últimas e a caixa continua (aviso de atualização indisponível).
  const forbidden = useInboxStore((s) => s.forbidden);
  const loadError = useInboxStore((s) => s.error);
  const loadThreads = useInboxStore((s) => s.loadThreads);
  const hadThreadsOnOpen = useRef(threads.length > 0);
  useEffect(() => {
    // Com conversas já na store, a carga é silenciosa: a caixa continua na tela enquanto atualiza.
    void loadThreads(hadThreadsOnOpen.current ? { silent: true } : undefined);
  }, [loadThreads]);
  const threadsState = useMemo(() => storeThreadsState({
    threads,
    loading,
    settled: loadSettled || threads.length > 0 || !runtime.USE_REST_API,
    forbidden: Boolean(forbidden),
    error: loadError,
    retry: () => loadThreads(),
  }), [threads, loading, loadSettled, forbidden, loadError, loadThreads]);
  const companyId = useTenant().tenant.company.id;
  const qualityQuery = useQuery({
    queryKey: ["inbox", "quality", companyId],
    queryFn: () => InboxApiClient.quality(),
  });
  const quality = qualityQuery.data;

  useEffect(() => {
    if (!workspaceReady) return;
    const onboarding = preferences.initialOnboarding;
    const waiting = Boolean(onboarding && !onboarding.completedAt && onboarding.activationStatus === "conversation_pending");
    setAwaitingFirstConversation(waiting);
    if (!waiting || threads.length === 0 || completionStarted.current) return;
    completionStarted.current = true;
    updatePreferences({
      initialOnboarding: {
        ...onboarding!,
        completedAt: new Date().toISOString(),
        activationStatus: "complete",
      },
    });
    setAwaitingFirstConversation(false);
  }, [preferences, threads.length, updatePreferences, workspaceReady]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Atendimento"
        description="Conversas de todos os canais num só lugar, com o histórico do cliente ao lado."
        actions={
          <div className="flex items-center gap-2 rounded-md border bg-card px-3 py-2 text-sm" aria-live="polite">
            <Headphones className="h-4 w-4 text-primary" />
            <span><strong>{open}</strong> em atendimento · {threads.length} no total</span>
          </div>
        }
      />
      {awaitingFirstConversation && (
        <Alert>
          <AlertTitle>Última etapa: receba a primeira conversa</AlertTitle>
          <AlertDescription>
            Envie uma mensagem para o WhatsApp conectado. Quando ela aparecer aqui, a configuração inicial será concluída automaticamente.
          </AlertDescription>
        </Alert>
      )}
      <ScreenBody
        query={threadsState}
        loadingTitle="Carregando o atendimento…"
        // A caixa recarrega sozinha: conversa que chegou depois da primeira carga também conta.
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        keepContentWhenEmpty
        empty={{
          title: "Nenhuma conversa ainda",
          description: "Conecte o WhatsApp da empresa para receber as conversas aqui, ou comece uma conversa pelo botão Nova conversa.",
          action: { label: "Conectar WhatsApp", to: "/dashboard/configuracoes/integracoes" },
        }}
      >
        {qualityQuery.isError && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-card p-3 text-sm text-muted-foreground" role="status">
            <span>Indicadores de qualidade indisponíveis agora.</span>
            <Button size="sm" variant="ghost" onClick={() => void qualityQuery.refetch()}>Atualizar indicadores</Button>
          </div>
        )}
        {quality && quality.volume > 0 && (
          <div className="grid gap-2 rounded-md border bg-card p-3 text-sm sm:grid-cols-3" aria-label="Qualidade do atendimento">
            <span><strong>{quality.resolved}</strong> resolvidas de {quality.volume}</span>
            <span><strong>{quality.slaBreaches}</strong> respostas fora do prazo</span>
            <span>Nota dos clientes <strong>{quality.csatAverage ?? "sem respostas"}</strong> · Indicação <strong>{quality.nps ?? "sem respostas"}</strong></span>
          </div>
        )}
        <InboxConsole initialLoad={false} />
      </ScreenBody>
    </div>
  );
}
