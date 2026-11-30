import { useEffect, useRef, useState } from "react";
import { Headphones } from "lucide-react";
import { SectionHeader } from "@/components/common/SectionHeader";
import { InboxConsole } from "@/components/inbox/InboxConsole";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useInboxStore } from "@/stores/inboxStore";
import { usePageTitle } from "@/hooks/usePageTitle";
import { InboxApiClient, type InboxQuality } from "@/services/inbox-api-client";
import { useWorkspace } from "@/providers/useWorkspace";

export function InboxPage() {
  usePageTitle("Atendimento");
  const threads = useInboxStore((s) => s.threads);
  const open = threads.filter((t) => t.status !== "Resolvida").length;
  const [awaitingFirstConversation, setAwaitingFirstConversation] = useState(false);
  const completionStarted = useRef(false);
  const [quality, setQuality] = useState<InboxQuality>();
  const { ready: workspaceReady, preferences, updatePreferences } = useWorkspace();

  useEffect(() => {
    let active = true;
    void InboxApiClient.quality().then((result) => { if (active) setQuality(result); }).catch(() => undefined);
    return () => { active = false; };
  }, []);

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
      <SectionHeader
        eyebrow="Omnichannel"
        title="Atendimento"
        description="Console operacional para atendimento humano em múltiplos canais com contexto de CRM."
        action={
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
      {quality && (
        <div className="grid gap-2 rounded-md border bg-card p-3 text-sm sm:grid-cols-3" aria-label="Qualidade do atendimento">
          <span><strong>{quality.resolved}</strong> resolvidas de {quality.volume}</span>
          <span><strong>{quality.slaBreaches}</strong> violações de SLA</span>
          <span>CSAT <strong>{quality.csatAverage ?? "sem respostas"}</strong> · NPS <strong>{quality.nps ?? "sem respostas"}</strong></span>
        </div>
      )}
      <InboxConsole />
    </div>
  );
}
