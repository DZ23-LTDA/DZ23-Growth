import { useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Wallet } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { friendlyMessage, toastFromApiError } from "@/lib/http/errorMapper";
import { formatInstant } from "@/lib/instante";
import type { PlatformPaymentClosure } from "@/types/platform-admin";

const repo = getPlatformAdminRepository();
const REASON_MIN = 3;
/** O servidor já cancelou e devolveu: não há o que liberar. */
const REPLACED = "BILLING_CHECKOUT_NOT_CURRENT";

/** Pagamento confirmado cujo acesso falhou: o servidor confere na Stripe e libera uma vez só. */
function ReleasePaymentButton({ id }: { id: string }) {
  const queryClient = useQueryClient();
  const release = useMutation({
    mutationFn: () => repo.retryWebhook(id),
    onSuccess: (result) => {
      if (result.ok) {
        toast.success("Acesso liberado.");
        void queryClient.invalidateQueries({ queryKey: ["admin-master"] });
      } else {
        toast.error("O acesso ainda não foi liberado: a causa continua.", { description: result.reason ? `Passe este motivo a quem cuida do servidor: ${result.reason}` : undefined });
      }
    },
    onError: (error) => toastFromApiError(error),
  });
  return (
    <Button size="sm" variant="outline" disabled={release.isPending} onClick={() => release.mutate()}>
      {release.isPending ? "Liberando…" : "Liberar de novo"}
    </Button>
  );
}

function CloseForm({ id, onDone }: { id: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [outcome, setOutcome] = useState<PlatformPaymentClosure["outcome"] | null>(null);
  const [reason, setReason] = useState("");
  const written = reason.trim();
  const close = useMutation({
    mutationFn: (closure: PlatformPaymentClosure) => repo.closeUnreleasedPayment(id, closure),
    onSuccess: () => {
      toast.success("Caso encerrado.");
      void queryClient.invalidateQueries({ queryKey: ["admin-master"] });
      onDone();
    },
  });
  const ready = outcome !== null && written.length >= REASON_MIN && !close.isPending;
  return (
    <DialogContent>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (ready) close.mutate({ outcome, reason: written }); }}>
        <DialogHeader>
          <DialogTitle>Encerrar sem liberar o acesso?</DialogTitle>
          <DialogDescription>Antes, cancele a assinatura e devolva o dinheiro no painel da Stripe. O DZ23 confere lá; encerrar não cancela nem devolve nada.</DialogDescription>
        </DialogHeader>
        {close.isError && <p role="alert" className="text-sm font-medium text-destructive">{friendlyMessage(close.error)}</p>}
        <RadioGroup aria-label="O que aconteceu" value={outcome ?? ""} onValueChange={(value) => setOutcome(value as PlatformPaymentClosure["outcome"])}>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="closure-refunded" value="refunded" />
            <Label htmlFor="closure-refunded" className="font-normal">O dinheiro foi devolvido</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem id="closure-closed" value="closed" />
            <Label htmlFor="closure-closed" className="font-normal">Encerrar por outro motivo</Label>
          </div>
        </RadioGroup>
        <div className="space-y-1.5">
          <Label htmlFor="closure-reason">Motivo</Label>
          <Textarea id="closure-reason" value={reason} maxLength={500} aria-describedby="closure-reason-help" onChange={(event) => setReason(event.target.value)} />
          <p id="closure-reason-help" className="text-xs text-muted-foreground">Fica no histórico, com o seu nome. Sem e-mail, telefone nem documento.</p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={close.isPending} onClick={onDone}>Cancelar</Button>
          <Button type="submit" disabled={!ready}>{close.isPending ? "Encerrando…" : "Encerrar caso"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** Pagamentos da assinatura cujo acesso não saiu: sem prazo, até liberar ou encerrar com motivo. */
export function UnreleasedPayments() {
  const zone = useCompanyZone();
  const [page, setPage] = useState(1);
  const [closing, setClosing] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ["admin-master", "unreleased-payments", page],
    queryFn: () => repo.listUnreleasedPayments(page),
    placeholderData: keepPreviousData,
  });
  const pages = list.data ? Math.max(1, Math.ceil(list.data.total / list.data.pageSize)) : 1;
  // O último da página foi resolvido: volta para a última que existe.
  if (list.data && !list.isPlaceholderData && page > pages) setPage(pages);

  return (
    <Alert>
      <Wallet className="h-4 w-4" />
      <AlertTitle>Pagamentos sem acesso liberado{list.data ? `: ${list.data.total}` : ""}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>O cliente pagou e o acesso não saiu. Libere de novo ou, se o dinheiro foi devolvido, encerre com o motivo. Nenhum sai da lista sozinho.</p>
        {list.isPending && <p role="status">Carregando…</p>}
        {list.isError && (
          <div className="flex flex-wrap items-center gap-2">
            <p>{friendlyMessage(list.error)}</p>
            <Button size="sm" variant="outline" onClick={() => void list.refetch()}>Tentar de novo</Button>
          </div>
        )}
        <ul className="space-y-3">
          {list.data?.items.map((item) => (
            <li key={item.id} className="break-words">
              Recebido em {formatInstant(item.receivedAt, zone, "completo")}. Código: <code>{item.id}</code>
              {item.reason === REPLACED && (
                <p>Pago numa página que outra já tinha substituído. A assinatura foi cancelada e o dinheiro devolvido ao cliente. Confira no painel da Stripe e encerre.</p>
              )}
              <div className="mt-2 flex flex-wrap gap-2">
                {item.reason !== REPLACED && <ReleasePaymentButton id={item.id} />}
                <Button size="sm" variant="ghost" onClick={() => setClosing(item.id)}>Encerrar</Button>
              </div>
            </li>
          ))}
        </ul>
        {pages > 1 && (
          <nav aria-label="Páginas de pagamentos sem acesso" className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Página anterior</Button>
            <span>Página {page} de {pages}</span>
            <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>Próxima página</Button>
          </nav>
        )}
      </AlertDescription>
      <Dialog open={closing !== null} onOpenChange={(open) => { if (!open) setClosing(null); }}>
        {closing && <CloseForm key={closing} id={closing} onDone={() => setClosing(null)} />}
      </Dialog>
    </Alert>
  );
}
