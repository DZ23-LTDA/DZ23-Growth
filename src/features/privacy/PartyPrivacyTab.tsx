import { Download, FilePlus2, ShieldOff } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { exportPersonalData, type Party } from "@/features/parties/api";
import { formatDateBR } from "@/features/parties/format";

import { AnonymizeDialog } from "./AnonymizeDialog";
import { CloseRequestDialog, type CloseOutcome } from "./CloseRequestDialog";
import { DueStatus } from "./DueStatus";
import { ERASE_PENDING_TEXT, TYPE_LABELS, isAnonymizingRequest, isEraseRunning, isOpenRequest, privacyErrorMessage, statusLabel, type SubjectRequest } from "./api";
import { EraseDoubts } from "./EraseDoubts";
import { useAnonymizeParty, useSubjectRequests } from "./hooks";
import { LegalHoldNotice } from "./LegalHoldNotice";
import { PartyLegalHolds } from "./PartyLegalHolds";
import { SubjectRequestForm } from "./SubjectRequestForm";

export interface PartyPrivacyTabProps {
  party: Pick<Party, "id" | "name">;
  anonymized: boolean;
}

function downloadJson(data: unknown, fileName: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * F2-H4 — aba "Privacidade" da ficha da pessoa: pedidos do titular (LGPD art. 18) com protocolo e
 * prazo, "Registrar pedido", "Baixar dados do titular" (JSON) e "Anonimizar" — este só a partir de
 * um pedido em aberto de anonimização ou eliminação, com a confirmação forte do `AnonymizeDialog`.
 * Cada ação aparece só para quem tem a ação em `privacy_requests` (o servidor confere de novo).
 */
export function PartyPrivacyTab({ party, anonymized }: PartyPrivacyTabProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canView = can("privacy_requests", "view");
  const canCreate = can("privacy_requests", "create");
  const canApprove = can("privacy_requests", "approve");
  const requests = useSubjectRequests({ partyId: party.id, page: 1, pageSize: 50 }, canView);
  const [registering, setRegistering] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [anonymizeTarget, setAnonymizeTarget] = useState<SubjectRequest | null>(null);
  const [closeTarget, setCloseTarget] = useState<{ request: SubjectRequest; outcome: CloseOutcome } | null>(null);
  const resume = useAnonymizeParty();
  const items = requests.data?.items ?? [];
  const canAnonymizeHere = canApprove && !anonymized;
  const hasEligible = items.some(isAnonymizingRequest);

  const runExport = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const data = await exportPersonalData(party.id);
      downloadJson(data, `dados-do-titular-${party.id}.json`);
      toast.success("Arquivo baixado", { description: "Ele contém dados pessoais: guarde em local seguro e entregue só ao titular." });
    } catch (error) {
      toast.error("Não foi possível baixar os dados do titular", { description: privacyErrorMessage(error, "Tente de novo em instantes.") });
    } finally {
      setExporting(false);
    }
  };

  // SEG-13: repetir o mesmo pedido só retoma o que falta apagar.
  const tryAgain = (request: SubjectRequest) => resume.mutate({ partyId: party.id, requestId: request.id }, {
    onSuccess: (result) => {
      if (result.request?.erasePending) toast.warning("Ainda incompleto", { description: "A memória da Sofia ou os arquivos ainda não responderam. O sistema tenta de novo sozinho." });
      else if (result.request?.pendingDoubts) toast.warning("Falta a sua decisão", { description: "Decida um por um os itens em dúvida do pedido." });
      else toast.success("Apagamento concluído", { description: `Pedido ${request.protocol} concluído.` });
    },
    onError: (error) => toast.error("Não foi possível tentar agora", { description: privacyErrorMessage(error, "Tente de novo em instantes.") }),
  });

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Pedidos da pessoa sobre os dados dela (LGPD). Cada pedido recebe um protocolo e precisa de resposta em até 15 dias.
      </p>

      {(canCreate && !registering) || (canApprove && !anonymized) ? (
        <div className="flex flex-wrap gap-2">
          {canCreate && !registering ? (
            <Button type="button" size="sm" onClick={() => setRegistering(true)}>
              <FilePlus2 className="mr-1.5 size-4" aria-hidden="true" />
              Registrar pedido
            </Button>
          ) : null}
          {canApprove && !anonymized ? (
            <Button type="button" size="sm" variant="outline" disabled={exporting} onClick={() => void runExport()}>
              <Download className="mr-1.5 size-4" aria-hidden="true" />
              Baixar dados do titular
            </Button>
          ) : null}
        </div>
      ) : null}

      {registering ? (
        <section aria-label="Registrar pedido do titular" className="rounded-lg border border-border p-3">
          <SubjectRequestForm partyId={party.id} defaultRequesterName={party.name} onCancel={() => setRegistering(false)} />
        </section>
      ) : null}

      <section className="space-y-2" aria-labelledby={`privacidade-${party.id}`}>
        <h3 id={`privacidade-${party.id}`} className="text-sm font-semibold text-foreground">Pedidos deste titular</h3>
        {!canView ? (
          <p className="text-sm text-muted-foreground">Seu perfil não inclui ver os pedidos de privacidade. Peça a quem administra a empresa.</p>
        ) : requests.isPending ? (
          <ScreenState kind="loading" title="Carregando os pedidos…" />
        ) : requests.isError ? (
          <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os pedidos"
            description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void requests.refetch() }} />
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nenhum pedido deste titular ainda.</p>
        ) : (
          <ul aria-label="Pedidos deste titular" className="space-y-2">
            {items.map((request) => {
              const open = isOpenRequest(request);
              return (
                <li key={request.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="font-medium tabular-nums text-foreground">{request.protocol}</span>
                    <span className="text-muted-foreground">{statusLabel(request)}</span>
                  </div>
                  <p className="text-foreground">{TYPE_LABELS[request.type]} · aberto em {formatDateBR(request.openedAt, companyZone)}</p>
                  <p><DueStatus request={request} /></p>
                  {request.response ? <p className="break-words text-muted-foreground">Resposta: {request.response}</p> : null}
                  {request.legalHold ? <LegalHoldNotice request={request} canApprove={canApprove} /> : request.erasePending ? (
                    <div className="space-y-2">
                      <p className="text-foreground">{ERASE_PENDING_TEXT}</p>
                      {canApprove ? (
                        <Button type="button" size="sm" variant="outline" disabled={resume.isPending} aria-label={`Tentar agora ${request.protocol}`} onClick={() => tryAgain(request)}>
                          {resume.isPending ? "Tentando…" : "Tentar agora"}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                  {request.legalHold ? null : <EraseDoubts request={request} canApprove={canApprove} />}
                  {canApprove && open && !isEraseRunning(request) && !request.legalHold ? (
                    <div className="flex flex-wrap gap-2">
                      {canAnonymizeHere && isAnonymizingRequest(request) ? (
                        <Button type="button" size="sm" variant="destructive" aria-label={`Anonimizar pelo pedido ${request.protocol}`} onClick={() => setAnonymizeTarget(request)}>
                          <ShieldOff className="mr-1.5 size-4" aria-hidden="true" />
                          Anonimizar
                        </Button>
                      ) : null}
                      <Button type="button" size="sm" variant="outline" aria-label={`Concluir ${request.protocol}`} onClick={() => setCloseTarget({ request, outcome: "complete" })}>
                        Concluir
                      </Button>
                      <Button type="button" size="sm" variant="outline" aria-label={`Recusar ${request.protocol}`} onClick={() => setCloseTarget({ request, outcome: "refuse" })}>
                        Recusar
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {canView && canAnonymizeHere && requests.isSuccess && !hasEligible ? (
          <p className="text-sm text-muted-foreground">
            Para anonimizar este cadastro, registre antes um pedido de anonimização ou eliminação.
          </p>
        ) : null}
      </section>

      {canApprove ? <PartyLegalHolds partyId={party.id} /> : null}

      {anonymizeTarget ? (
        <AnonymizeDialog
          open
          onOpenChange={(next) => { if (!next) setAnonymizeTarget(null); }}
          party={party}
          request={anonymizeTarget}
        />
      ) : null}
      {closeTarget ? (
        <CloseRequestDialog
          open
          onOpenChange={(next) => { if (!next) setCloseTarget(null); }}
          request={closeTarget.request}
          outcome={closeTarget.outcome}
        />
      ) : null}
    </div>
  );
}
