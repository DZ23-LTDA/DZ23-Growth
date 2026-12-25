import { Loader2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type MandateView } from "./api";
import { CopyField } from "./CopyField";
import { brl, dayBr, FREQUENCY_LABEL, MANDATE_STATUS_LABEL, NOTICE_LABEL, parseMoneyCents } from "./format";
import { useCancelMandate, useContractMandate, useRequestMandate } from "./hooks";
import { PixQrCode } from "./PixQrCode";
import { toastNotify } from "./toast-notify";

export interface PixMandateCardProps {
  contractId: string;
  /** O servidor só aceita contrato ativo; com `false` o cartão explica e não deixa pedir. */
  contractActive?: boolean;
}

const PENDING_TEXT = "Pronto, aguardando credencial";
const DEAD: ReadonlySet<MandateView["status"]> = new Set(["cancelada", "recusada", "expirada", "falhou"]);

/**
 * F3-I4 — cartão do Pix Automático na tela do contrato (montado pela tela de contratos): pedir a autorização ao
 * cliente (QR e Pix copia e cola para ele autorizar uma vez no app do banco), ver a situação e cancelar.
 * "Aguardando confirmação do banco" (sem resposta ainda) não é erro. Sem provedor: "Pronto, aguardando
 * credencial". Ver exige `charges.view`; pedir, `charges.create`; cancelar, `charges.delete`.
 */
export function PixMandateCard(props: PixMandateCardProps) {
  const { can } = useAccess();
  if (!can("charges", "view")) return null;
  return <PixMandateCardBody {...props} canCreate={can("charges", "create")} canCancel={can("charges", "delete")} />;
}

function PixMandateCardBody({ contractId, contractActive = true, canCreate, canCancel }: PixMandateCardProps & { canCreate: boolean; canCancel: boolean }) {
  const headingId = useId();
  const mandate = useContractMandate(contractId);
  const request = useRequestMandate(contractId);
  const keeper = useRef(createIdempotencyKeeper("mandato"));
  const busyRef = useRef(false);
  const [maxText, setMaxText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);

  const current = mandate.data ?? null;
  const live = current !== null && !DEAD.has(current.status);

  const ask = async () => {
    if (busyRef.current) return;
    setProblem(null);
    let maxAmountCents: number | undefined;
    if (maxText.trim()) {
      const cents = parseMoneyCents(maxText);
      if (cents === null || cents <= 0) {
        setProblem("Informe um valor máximo válido, por exemplo 500,00, ou deixe em branco.");
        return;
      }
      maxAmountCents = cents;
    }
    busyRef.current = true;
    try {
      await request.mutateAsync({ ...(maxAmountCents !== undefined ? { maxAmountCents } : {}), idempotencyKey: keeper.current.keyFor(`${contractId}|${maxAmountCents ?? 0}`) });
      keeper.current.reset();
    } catch (error) {
      const info = financeErrorInfo(error);
      setProblem(info.providerPending ? `${PENDING_TEXT}: o banco do Pix Automático ainda não foi conectado, então nada foi pedido. Conecte em Configurações › Integrações.` : info.message);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <section aria-labelledby={headingId} className="space-y-3 rounded-lg border border-border bg-card p-4">
      <h3 id={headingId} className="text-base font-semibold">Pix Automático</h3>

      {mandate.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando…</p> : null}
      {mandate.isError ? (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-danger">{financeErrorInfo(mandate.error).message}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void mandate.refetch()}>Tentar de novo</Button>
        </div>
      ) : null}

      {problem ? (
        <p role={problem.startsWith(PENDING_TEXT) ? "status" : "alert"} className={problem.startsWith(PENDING_TEXT) ? "rounded-md border border-border bg-muted p-3 text-sm" : "rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger"}>
          {problem}
        </p>
      ) : null}

      {mandate.isSuccess && current ? <MandateStatus mandate={current} canCancel={canCancel && live} onCancel={() => setCancelOpen(true)} /> : null}

      {mandate.isSuccess && !live ? (
        <div className="space-y-3">
          {current === null ? <p className="text-sm text-muted-foreground">O cliente autoriza uma vez no app do banco e as cobranças deste contrato saem sozinhas, no vencimento de cada parcela.</p> : null}
          {!contractActive ? <p className="text-sm text-muted-foreground">Só contrato ativo pede Pix Automático. Ative o contrato primeiro.</p> : null}
          {canCreate ? (
            <>
              <Field label="Valor máximo por cobrança (opcional)">
                <Input inputMode="decimal" placeholder="Ex.: 500,00" value={maxText} disabled={request.isPending} onChange={(event) => setMaxText(event.target.value)} />
              </Field>
              <p className="text-xs text-muted-foreground">Se uma parcela passar desse valor, ela não é cobrada sozinha e você é avisado.</p>
              <Button type="button" disabled={!contractActive || request.isPending} onClick={() => void ask()}>
                {request.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
                Pedir autorização ao cliente
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      {current ? <CancelMandateDialog open={cancelOpen} onOpenChange={setCancelOpen} contractId={contractId} mandateId={current.id} /> : null}
    </section>
  );
}

function MandateStatus({ mandate, canCancel, onCancel }: { mandate: MandateView; canCancel: boolean; onCancel: () => void }) {
  const companyZone = useCompanyZone();
  const dead = DEAD.has(mandate.status);
  const neutral = mandate.status === "criando" || mandate.status === "aguardando_autorizacao" || mandate.status === "ativa";
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${neutral ? "border-border bg-muted text-foreground" : "border-warning/40 bg-warning/10 text-foreground"}`}>
          {MANDATE_STATUS_LABEL[mandate.status]}
        </span>
        {mandate.simulated ? <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-xs">De teste (simulador)</span> : null}
      </div>

      {mandate.status === "criando" ? <p className="text-sm text-muted-foreground">O banco ainda não confirmou o pedido. Isso pode levar alguns minutos; nada é pedido em dobro.</p> : null}
      {mandate.status === "ativa" ? (
        <ul className="space-y-1 text-sm">
          <li>{FREQUENCY_LABEL[mandate.frequency]}, a partir de {dayBr(mandate.startDate, companyZone)}</li>
          {mandate.authorizedAt ? <li>Autorizado em {dayBr(mandate.authorizedAt, companyZone)}</li> : null}
          {mandate.maxAmountCents ? <li>Valor máximo por cobrança: {brl(mandate.maxAmountCents)}</li> : null}
        </ul>
      ) : null}
      {mandate.status === "aguardando_autorizacao" && mandate.authorizationPayload ? (
        <div className="space-y-3">
          <p className="text-sm text-muted-foreground">Mande ao cliente o código abaixo (ou o QR). Ele abre o app do banco, escolhe Pix Automático e autoriza.</p>
          <div className="flex justify-center rounded-md bg-muted/40 p-3"><PixQrCode value={mandate.authorizationPayload} /></div>
          <CopyField notify={toastNotify} label="Código de autorização (Pix copia e cola)" value={mandate.authorizationPayload} copyName="Copiar código de autorização" copiedMessage="Código de autorização copiado." rows={4} />
        </div>
      ) : null}
      {dead ? (
        <p className="text-sm text-muted-foreground">
          {mandate.status === "falhou" ? (mandate.failureMessage ?? "O banco não criou a autorização.") : null}
          {mandate.status === "cancelada" ? `Cancelado${mandate.cancelReason ? `: ${mandate.cancelReason}` : ""}.` : null}
          {mandate.status === "recusada" ? "O cliente recusou a autorização no app do banco. Você pode pedir de novo." : null}
          {mandate.status === "expirada" ? "O cliente não autorizou a tempo. Peça de novo." : null}
        </p>
      ) : null}

      {mandate.notices.length > 0 ? (
        <ul className="space-y-2" aria-label="Avisos do Pix Automático">
          {mandate.notices.map((notice) => (
            <li key={`${notice.installmentId}-${notice.code}`} className="rounded-md border border-warning/40 bg-warning/5 p-2 text-sm">
              <span className="block">{notice.message || NOTICE_LABEL[notice.code]}</span>
              <span className="block text-muted-foreground">
                {notice.dueDate ? `Parcela de ${dayBr(notice.dueDate, companyZone)}` : "Parcela"}
                {notice.amountCents !== null ? ` · ${brl(notice.amountCents)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {canCancel ? <Button type="button" variant="outline" className="text-danger" onClick={onCancel}>Cancelar autorização</Button> : null}
    </div>
  );
}

function CancelMandateDialog({ open, onOpenChange, contractId, mandateId }: { open: boolean; onOpenChange: (open: boolean) => void; contractId: string; mandateId: string }) {
  const cancel = useCancelMandate(contractId);
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const busyRef = useRef(false);
  const ready = reason.trim().length >= 3;

  const confirm = async () => {
    if (busyRef.current || !ready) return;
    busyRef.current = true;
    setProblem(null);
    try {
      await cancel.mutateAsync({ id: mandateId, reason: reason.trim() });
      toast.success("Autorização cancelada.");
      setReason("");
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!cancel.isPending) onOpenChange(next); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Cancelar o Pix Automático?</AlertDialogTitle>
          <AlertDialogDescription>As próximas parcelas deste contrato deixam de ser cobradas sozinhas. Você pode pedir uma autorização nova depois.</AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <Field label="Motivo">
          <Textarea value={reason} rows={3} maxLength={500} disabled={cancel.isPending} onChange={(event) => setReason(event.target.value)} />
        </Field>
        <AlertDialogFooter>
          <Button type="button" variant="ghost" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={!ready || cancel.isPending} onClick={() => void confirm()}>
            {cancel.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Cancelar autorização
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
