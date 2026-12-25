import { useEffect, useMemo, useState } from "react";
import { Download, RotateCcw, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SettingsSection } from "@/components/common/SettingsSection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { PrivacyApiClient, type ErasureRequest, type RetentionPolicy } from "@/services/privacy-api-client";
import { useBusinessDay } from "@/hooks/useBusinessDay";

const CATEGORY_LABELS: Record<string, string> = {
  expired_sessions: "Sessões expiradas",
  revoked_sessions: "Sessões revogadas",
  session_audit: "Auditoria de sessões",
  critical_security_audit: "Auditoria crítica de segurança",
  sofia_memory_public: "Memória pública da Sofia",
  sofia_memory_internal: "Memória interna da Sofia",
  sofia_memory_confidential: "Memória confidencial da Sofia",
  sofia_memory_restricted: "Memória restrita da Sofia",
};

export function PrivacySection() {
  // FUSO-TELAS: o dia do nome do arquivo e a data da previsão de revisão são os do relógio da EMPRESA, não os do computador.
  const day = useBusinessDay();
  const [policy, setPolicy] = useState<RetentionPolicy | null>(null);
  const [requests, setRequests] = useState<ErasureRequest[]>([]);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmRequest, setConfirmRequest] = useState(false);
  const pending = useMemo(() => requests.find((item) => item.status === "pending_review"), [requests]);

  useEffect(() => {
    let active = true;
    Promise.all([PrivacyApiClient.retentionPolicy(), PrivacyApiClient.listErasureRequests()])
      .then(([nextPolicy, nextRequests]) => { if (active) { setPolicy(nextPolicy); setRequests(nextRequests); } })
      .catch(() => toast.error("Não foi possível carregar as configurações de privacidade."));
    return () => { active = false; };
  }, []);

  async function downloadExport() {
    setBusy(true);
    try {
      const data = await PrivacyApiClient.exportPersonalData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      const today = day.todayNow();
      link.download = today === "" ? "dz23-dados-pessoais.json" : `dz23-dados-pessoais-${today}.json`;
      link.click();
      URL.revokeObjectURL(url);
      toast.success("Exportação LGPD gerada com segurança.");
    } catch { toast.error("Não foi possível gerar sua exportação."); }
    finally { setBusy(false); }
  }

  async function requestErasure() {
    setBusy(true);
    try {
      const created = await PrivacyApiClient.requestErasure(reason);
      setRequests((current) => [created, ...current.filter((item) => item.id !== created.id)]);
      setReason("");
      setConfirmRequest(false);
      toast.success("Solicitação registrada para revisão.");
    } catch { toast.error("Não foi possível registrar a solicitação."); }
    finally { setBusy(false); }
  }

  async function cancelErasure() {
    if (!pending) return;
    setBusy(true);
    try {
      await PrivacyApiClient.cancelErasure(pending.id);
      setRequests((current) => current.map((item) => item.id === pending.id ? { ...item, status: "cancelled", resolvedAt: new Date().toISOString() } : item));
      toast.success("Solicitação cancelada.");
    } catch { toast.error("Não foi possível cancelar a solicitação."); }
    finally { setBusy(false); }
  }

  return <div className="space-y-5">
    <SettingsSection title="Seus dados pessoais" description="Baixe uma cópia estruturada dos dados pessoais vinculados à sua conta. Tokens, hashes e segredos nunca entram no arquivo.">
      <Button disabled={busy} onClick={() => void downloadExport()}><Download className="mr-2 h-4 w-4" />Baixar meus dados</Button>
    </SettingsSection>
    <SettingsSection title="Política de retenção" description="Prazos efetivos aplicados pelo DZ23 às sessões, auditorias e memórias da Sofia.">
      <div className="grid gap-2 sm:grid-cols-2">{policy?.categories.map((item) => <div key={item.category} className="flex items-center justify-between rounded-md border p-3 text-sm"><span>{CATEGORY_LABELS[item.category] ?? item.category}</span><Badge variant="secondary">{item.retentionDays} dias</Badge></div>)}</div>
    </SettingsSection>
    <SettingsSection title="Exclusão de dados" description="A solicitação entra em revisão para respeitar obrigações legais, contratuais, financeiras e de segurança antes da exclusão definitiva.">
      {pending ? <div className="rounded-md border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950"><div className="flex flex-wrap items-center justify-between gap-3"><div><p className="font-medium">Solicitação em revisão</p><p>Previsão interna de revisão: {day.timeZone === null ? "—" : new Intl.DateTimeFormat("pt-BR", { timeZone: day.timeZone }).format(new Date(pending.reviewDueAt))}.</p></div><Button variant="outline" disabled={busy} onClick={() => void cancelErasure()}><RotateCcw className="mr-2 h-4 w-4" />Cancelar solicitação</Button></div></div> : <div className="space-y-3"><div className="space-y-1.5"><Label htmlFor="privacy-reason">Motivo opcional</Label><Textarea id="privacy-reason" maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Conte-nos o contexto para facilitar a revisão." /></div><Button variant="destructive" disabled={busy} onClick={() => setConfirmRequest(true)}><Trash2 className="mr-2 h-4 w-4" />Solicitar exclusão</Button></div>}
    </SettingsSection>
    <ConfirmDialog open={confirmRequest} onOpenChange={setConfirmRequest} title="Solicitar exclusão dos dados?" description="A conta não será apagada imediatamente. Uma revisão auditável verificará retenções obrigatórias e o escopo elegível para exclusão." destructive confirmLabel="Confirmar solicitação" onConfirm={() => void requestErasure()} />
  </div>;
}
