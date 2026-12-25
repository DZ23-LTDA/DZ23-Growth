import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { MessageSquare, Plus, RefreshCw, Settings2 } from "lucide-react";
import { EmptyState } from "@/components/common/EmptyState";
import { ConversationList } from "@/components/inbox/ConversationList";
import { ConversationPanel } from "@/components/inbox/ConversationPanel";
import { CustomerContextPanel } from "@/components/inbox/CustomerContextPanel";
import { useInboxStore } from "@/stores/inboxStore";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { NewConversationDialog } from "@/components/whatsapp/NewConversationDialog";
import { InboxSettingsDialog } from "@/components/inbox/InboxSettingsDialog";
import { QueueZoneNotice } from "@/components/inbox/QueueZoneNotice";
import { useAuth } from "@/hooks/useAuth";
import { useAccess } from "@/features/access/useAccess";

const INBOX_REFRESH_INTERVAL_MS = 15_000;

/**
 * `initialLoad={false}` (F1-FIX12 item 6): quem monta a caixa já pediu a primeira carga das
 * conversas (a tela de Atendimento); a caixa não repete o pedido e fica só com a atualização
 * periódica.
 */
export function InboxConsole({ initialLoad = true }: { initialLoad?: boolean } = {}) {
  const refreshInFlight = useRef(false);
  const [mobileView, setMobileView] = useState("queue");
  const [newConversationOpen, setNewConversationOpen] = useState(false);
  const threads = useInboxStore((s) => s.threads);
  const activeId = useInboxStore((s) => s.activeId);
  const loading = useInboxStore((s) => s.loading);
  const error = useInboxStore((s) => s.error);
  const partialError = useInboxStore((s) => s.partialError);
  const loadThreads = useInboxStore((s) => s.loadThreads);
  const setActive = useInboxStore((s) => s.setActive);
  const { loading: authLoading, isAuthenticated } = useAuth();
  const { can } = useAccess();
  const canCreate = can("inbox", "create");
  // F1-FIX15 item 4: a administração do atendimento só aparece para quem configura a empresa
  // (fila, equipe, horário, feriado: `settings.edit`) ou cria etiquetas e macros (`inbox.create`).
  const canAdminister = can("settings", "edit") || canCreate;

  const active = threads.find((thread) => thread.id === activeId) ?? threads[0] ?? null;

  const openCreatedConversation = async (conversationId: string) => {
    await loadThreads({ silent: true });
    setActive(conversationId);
    setMobileView("conversation");
  };

  // F1-FIX6 item 10: só quem pode criar na caixa de entrada vê o botão (o servidor decide).
  const newConversationButton = canCreate ? (
    <Button onClick={() => setNewConversationOpen(true)}>
      <Plus className="mr-2 h-4 w-4" /> Nova conversa
    </Button>
  ) : null;

  const newConversationDialog = (
    <NewConversationDialog
      open={newConversationOpen}
      onOpenChange={setNewConversationOpen}
      onCreated={(conversationId) => void openCreatedConversation(conversationId)}
    />
  );

  useEffect(() => {
    if (!initialLoad || authLoading || !isAuthenticated) return;
    void loadThreads();
  }, [authLoading, isAuthenticated, initialLoad, loadThreads]);

  useEffect(() => {
    const refresh = async () => {
      if (refreshInFlight.current) return;
      if (authLoading || !isAuthenticated) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;

      refreshInFlight.current = true;
      try {
        await loadThreads({ silent: true });
      } finally {
        refreshInFlight.current = false;
      }
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    const interval = window.setInterval(() => void refresh(), INBOX_REFRESH_INTERVAL_MS);

    window.addEventListener("focus", refresh);
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);

    return () => {
      window.clearInterval(interval);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [authLoading, isAuthenticated, loadThreads]);

  useEffect(() => {
    if (!activeId && threads[0]) setActive(threads[0].id);
  }, [activeId, threads, setActive]);

  if (loading) {
    return (
      <div aria-label="Carregando conversas" className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)_320px]">
        {[0, 1, 2].map((column) => (
          <div key={column} className="space-y-3 rounded-lg border p-4">
            <Skeleton className="h-9 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        icon={MessageSquare}
        title="Não foi possível carregar as conversas"
        description={error}
        action={(
          <Button onClick={() => void loadThreads()}>
            <RefreshCw className="mr-2 h-4 w-4" /> Tentar novamente
          </Button>
        )}
      />
    );
  }

  if (threads.length === 0) {
    return (
      <>
        <QueueZoneNotice />
        <EmptyState
          icon={MessageSquare}
          title="Sua caixa de conversas está vazia"
          description="Inicie uma conversa agora ou conecte um WhatsApp. A primeira mensagem recebida aparecerá aqui automaticamente."
          action={(
            <div className="flex flex-wrap justify-center gap-2">
              {newConversationButton}
              <Button asChild variant="outline">
                <Link to="/dashboard/whatsapp">
                  <Settings2 className="mr-2 h-4 w-4" /> Configurar WhatsApp
                </Link>
              </Button>
            </div>
          )}
        />
        {newConversationDialog}
      </>
    );
  }

  const selectConversation = (id: string) => {
    setActive(id);
    setMobileView("conversation");
  };

  return (
    <>
      <QueueZoneNotice />
      {partialError && <div role="status" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{partialError}</div>}
      <div className="mb-3 flex flex-wrap justify-end gap-2">
        {canAdminister && <InboxSettingsDialog />}
        {newConversationButton}
      </div>
      <Tabs value={mobileView} onValueChange={setMobileView} className="lg:hidden">
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="queue">Fila</TabsTrigger>
          <TabsTrigger value="conversation" disabled={!active}>Conversa</TabsTrigger>
          <TabsTrigger value="customer" disabled={!active}>Cliente</TabsTrigger>
        </TabsList>
        <TabsContent value="queue" className="h-[calc(100dvh-15rem)] min-h-[28rem] overflow-hidden">
          <ConversationList
            threads={threads}
            activeId={active?.id ?? null}
            onSelect={selectConversation}
          />
        </TabsContent>
        <TabsContent value="conversation" className="h-[calc(100dvh-15rem)] min-h-[28rem] overflow-hidden">
          {active && <ConversationPanel thread={active} />}
        </TabsContent>
        <TabsContent value="customer" className="min-h-[28rem]">
          {active && <CustomerContextPanel thread={active} />}
        </TabsContent>
      </Tabs>

      <div className="hidden min-h-0 gap-4 overflow-hidden lg:grid lg:h-[calc(100dvh-14rem)] lg:max-h-[44rem] lg:grid-cols-[320px_minmax(0,1fr)_320px]">
      <ConversationList
        threads={threads}
        activeId={active?.id ?? null}
        onSelect={setActive}
      />
      {active ? (
        <>
          <ConversationPanel thread={active} />
          <CustomerContextPanel thread={active} />
        </>
      ) : (
        <>
          <div className="sofia-surface flex items-center justify-center rounded-lg p-8 text-sm text-muted-foreground">
            Selecione uma conversa à esquerda.
          </div>
          <div className="sofia-surface hidden rounded-lg lg:block" />
        </>
      )}
      </div>
      {newConversationDialog}
    </>
  );
}
