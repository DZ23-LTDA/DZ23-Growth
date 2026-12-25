import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useCompanyZone } from "@/contexts/company-zone";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { formatInstant } from "@/lib/instante";
import type { PlatformSecondFactorRequest } from "@/types/platform-admin";

const QUERY_KEY = ["admin-master", "second-factor-requests"];
const repo = getPlatformAdminRepository();

/** Pedidos de quem não reconhece o segundo fator da própria conta. Sem pedido aberto, não ocupa a tela. */
export function SecondFactorRequests() {
  const zone = useCompanyZone();
  const queryClient = useQueryClient();
  const requests = useQuery({ queryKey: QUERY_KEY, queryFn: () => repo.listSecondFactorRequests(), staleTime: 60_000 });
  const [releasing, setReleasing] = useState<PlatformSecondFactorRequest | null>(null);
  const [busy, setBusy] = useState(false);

  async function resolve(request: PlatformSecondFactorRequest, decision: "release" | "refuse") {
    setBusy(true);
    try {
      await repo.resolveSecondFactorRequest(request.id, decision);
      toast.success(decision === "release" ? "Verificação desligada e sessões encerradas." : "Pedido recusado. Nada mudou na conta.");
    } catch {
      toast.error("Não foi possível resolver o pedido. Atualize a lista e tente de novo.");
    } finally {
      setBusy(false);
      setReleasing(null);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
  }

  if (requests.isError) {
    return <Alert variant="destructive"><AlertDescription>Falha ao carregar os pedidos sobre a verificação em duas etapas.</AlertDescription></Alert>;
  }
  if (!requests.data?.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Pedidos sobre a verificação em duas etapas</CardTitle>
        <CardDescription>
          Estas pessoas não reconhecem a verificação ligada na própria conta. Confirme por outro meio quem está pedindo antes de desligar.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y divide-border">
          {requests.data.map((request) => (
            <li key={request.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-medium">{request.name || request.email}</p>
                <p className="break-all text-xs text-muted-foreground">{request.email}</p>
                <p className="text-xs text-muted-foreground">
                  {request.emailVerified ? "E-mail comprovado" : "E-mail não comprovado"}
                  {" · "}{request.origin === "login" ? "pedido ao entrar" : "pedido na redefinição de senha"}
                  {" · "}{formatInstant(request.createdAt, zone, "completo")}
                </p>
              </div>
              <div className="flex gap-2">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void resolve(request, "refuse")}>Recusar</Button>
                <Button size="sm" variant="destructive" disabled={busy} onClick={() => setReleasing(request)}>Desligar verificação</Button>
              </div>
            </li>
          ))}
        </ul>
      </CardContent>
      <ConfirmDialog
        open={releasing !== null}
        onOpenChange={(open) => { if (!open) setReleasing(null); }}
        title="Desligar a verificação em duas etapas?"
        description={`A conta ${releasing?.email ?? ""} passa a entrar sem o código e todas as sessões dela são encerradas.`}
        confirmLabel="Desligar verificação"
        onConfirm={() => { if (releasing) void resolve(releasing, "release"); }}
      />
    </Card>
  );
}
