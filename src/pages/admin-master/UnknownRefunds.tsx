import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Undo2 } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useCompanyZone } from "@/contexts/company-zone";
import { getPlatformAdminRepository } from "@/features/platform-admin/PlatformAdminRepository";
import { friendlyMessage } from "@/lib/http/errorMapper";
import { formatInstant } from "@/lib/instante";

const repo = getPlatformAdminRepository();
const REASON_MIN = 3;
const PROVIDER: Record<string, string> = { stripe: "Stripe", parceiro_asaas: "Asaas", pix_bcb: "Pix" };
const brl = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function CloseForm({ id, onDone }: { id: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [reason, setReason] = useState("");
  const written = reason.trim();
  const close = useMutation({
    mutationFn: () => repo.closeUnknownRefund(id, written),
    onSuccess: () => {
      toast.success("Estorno encerrado.");
      void queryClient.invalidateQueries({ queryKey: ["admin-master"] });
      onDone();
    },
  });
  const ready = written.length >= REASON_MIN && !close.isPending;
  return (
    <DialogContent>
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (ready) close.mutate(); }}>
        <DialogHeader>
          <DialogTitle>Encerrar este estorno?</DialogTitle>
          <DialogDescription>Antes, procure a cobrança no site do provedor e avise a empresa dona dela, se for cliente do DZ23. Encerrar não devolve nem lança dinheiro.</DialogDescription>
        </DialogHeader>
        {close.isError && <p role="alert" className="text-sm font-medium text-destructive">{friendlyMessage(close.error)}</p>}
        <div className="space-y-1.5">
          <Label htmlFor="unknown-refund-reason">O que foi feito</Label>
          <Textarea id="unknown-refund-reason" value={reason} maxLength={500} aria-describedby="unknown-refund-reason-help" onChange={(event) => setReason(event.target.value)} />
          <p id="unknown-refund-reason-help" className="text-xs text-muted-foreground">Fica no histórico, com o seu nome. Sem e-mail, telefone nem documento.</p>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={close.isPending} onClick={onDone}>Cancelar</Button>
          <Button type="submit" disabled={!ready}>{close.isPending ? "Encerrando…" : "Encerrar estorno"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/** REQ-F3-020: estornos avisados de cobranças que o DZ23 não conhece. Sem prazo: só saem encerrados com motivo. */
export function UnknownRefunds() {
  const zone = useCompanyZone();
  const [closing, setClosing] = useState<string | null>(null);
  const list = useQuery({ queryKey: ["admin-master", "unknown-refunds"], queryFn: () => repo.listUnknownRefunds() });
  const hidden = list.data ? list.data.total - list.data.items.length : 0;
  return (
    <Alert>
      <Undo2 className="h-4 w-4" />
      <AlertTitle>Estornos de cobrança desconhecida{list.data ? `: ${list.data.total}` : ""}</AlertTitle>
      <AlertDescription className="space-y-3">
        <p>O provedor devolveu dinheiro de uma cobrança que não está no DZ23. Procure o código no site do provedor e encerre com o que foi feito.</p>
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
              {PROVIDER[item.provider] ?? item.provider}, {item.refundTotalCents === null ? "valor não informado" : brl(item.refundTotalCents)}, avisado em{" "}
              {formatInstant(item.receivedAt, zone, "completo")}. Cobrança: <code>{item.providerChargeId}</code>. Aviso: <code>{item.eventId}</code>
              <div className="mt-2"><Button size="sm" variant="outline" aria-label={`Encerrar o estorno da cobrança ${item.providerChargeId}`} onClick={() => setClosing(item.id)}>Encerrar</Button></div>
            </li>
          ))}
        </ul>
        {hidden > 0 && <p>Mais {hidden} {hidden === 1 ? "aparece" : "aparecem"} quando estes forem encerrados.</p>}
      </AlertDescription>
      <Dialog open={closing !== null} onOpenChange={(open) => { if (!open) setClosing(null); }}>
        {closing && <CloseForm key={closing} id={closing} onDone={() => setClosing(null)} />}
      </Dialog>
    </Alert>
  );
}
