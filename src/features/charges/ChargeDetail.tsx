import { CalendarClock, Loader2, Plus, RefreshCw, XCircle } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { SidePanel } from "@/components/ds/SidePanel";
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

import { financeErrorInfo, type ChargeLeftover, type ChargeListItem } from "./api";
import { ChargeShare } from "./ChargeShare";
import { DunningTimeline } from "./DunningTimeline";
import { brl, changeOnTheWay, creationInDoubt, dayBr, dayTimeBr, KIND_LABEL, leftoverNote, needsAttention, paidInReview, SENDING_LABEL, sendingNote, sendingToShow, STATUS_LABEL, statusNote } from "./format";
import { useCancelCharge, useInstallmentDunning, useReissueCharge, useRefreshCharge } from "./hooks";
import { ResponsibleLine, SendingBadge } from "./SendingInfo";
import { StatusBadge } from "./StatusBadge";

export interface ChargeDetailProps {
  charge: ChargeListItem | null;
  onClose: () => void;
  /** Abre "Cobrar" já com a parcela, quando a cobrança não chegou a ser gerada. */
  onCreateAgain?: (installmentId: string) => void;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="text-sm font-medium text-foreground sm:text-right">{children}</dd>
    </div>
  );
}

/**
 * F3-I4 — detalhe da cobrança em painel lateral: situação em palavras, valor e vencimento, meios de pagar com
 * "Copiar" (enquanto ativa), valores recebidos com a tarifa do provedor (quando o servidor informa), linha do
 * tempo (gerada, vista, enviada, paga, baixada) e os lembretes da parcela. Ações por perfil: "Atualizar
 * situação" (ver), "Mudar o vencimento" (editar) e "Cancelar cobrança" (excluir, pede o motivo).
 */
export function ChargeDetail({ charge, onClose, onCreateAgain }: ChargeDetailProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reissueOpen, setReissueOpen] = useState(false);
  const [leftover, setLeftover] = useState<ChargeLeftover | null>(null);
  const refresh = useRefreshCharge();

  if (!charge) return <SidePanel open={false} onOpenChange={() => undefined} title="Cobrança">{null}</SidePanel>;

  const live = charge.status === "ativa";
  const watching = live || charge.status === "criando";
  const canEdit = can("charges", "edit");
  const note = statusNote(charge);
  const pending = sendingToShow(charge);
  const onTheWay = changeOnTheWay(charge);
  const doubt = creationInDoubt(charge);
  const canCreate = can("charges", "create");
  const createAgain = charge.needsAction && !charge.leftovers?.length && !watching && !doubt && canCreate ? onCreateAgain : undefined;

  const updateStatus = async () => {
    try {
      const next = await refresh.mutateAsync(charge.id);
      if (next.status === "paga") toast.success("Pagamento confirmado pelo banco.");
      else if (paidInReview(next)) toast.info("O cliente já pagou esta cobrança. Resolva o pagamento em Pagamentos sem título.");
      else if (doubt && next.sending?.state === "enviado") toast.info("O pagamento desta cobrança já foi resolvido.");
      else if (doubt) toast.success("Conferido no banco: nenhuma cobrança ficou valendo. Já pode gerar de novo.");
      else toast.success(`Situação atualizada: ${STATUS_LABEL[next.status]}.`);
    } catch (error) {
      toast.error(financeErrorInfo(error).message);
    }
  };

  const footer = (
    <div className="flex flex-wrap gap-2">
      {createAgain ? (
        <Button type="button" onClick={() => createAgain(charge.installmentId)}>
          <Plus aria-hidden="true" />
          Gerar de novo
        </Button>
      ) : null}
      {watching || (doubt && canCreate) ? (
        <Button type="button" variant="outline" disabled={refresh.isPending} onClick={() => void updateStatus()}>
          {refresh.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
          {doubt ? "Conferir no banco" : "Atualizar situação"}
        </Button>
      ) : null}
      {(live || charge.status === "expirada") && canEdit ? (
        <Button type="button" variant="outline" disabled={onTheWay} onClick={() => setReissueOpen(true)}>
          <CalendarClock aria-hidden="true" />
          Mudar o vencimento
        </Button>
      ) : null}
      {live && can("charges", "delete") ? (
        <Button type="button" variant="outline" className="text-danger" disabled={onTheWay} onClick={() => setCancelOpen(true)}>
          <XCircle aria-hidden="true" />
          Cancelar cobrança
        </Button>
      ) : null}
    </div>
  );

  const paidCents = charge.paidCents ?? charge.amountCents;
  const fee = charge.providerFeeCents ?? null;
  const net = charge.netCents ?? null;

  return (
    <>
      <SidePanel open onOpenChange={(next) => { if (!next) onClose(); }} title={`Cobrança · ${KIND_LABEL[charge.kind]}`} footer={footer}>
        <div className="space-y-6">
          <section className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge status={charge.status} />
              {pending ? <SendingBadge state={pending.state} /> : null}
              {charge.simulated ? <span className="rounded-md border border-border bg-muted px-2 py-0.5 text-xs">De teste (simulador)</span> : null}
            </div>
            {/* Com hora marcada para conferir, a frase da espera já diz tudo. */}
            {note && !pending?.nextCheckAt ? <p className="text-sm text-muted-foreground">{note}</p> : null}
            {pending ? <p className="text-sm">{sendingNote(charge, companyZone)}</p> : null}
            {pending && needsAttention(charge) ? <ResponsibleLine id={pending.responsibleId} /> : null}
            {charge.leftovers?.map((item) => (
              <div key={item.providerChargeId} role="status" aria-label="Segunda cobrança no banco" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
                <p>{leftoverNote(item)}</p>
                {item.state === "viva" && can("charges", "delete") ? (
                  <Button type="button" size="sm" variant="outline" onClick={() => setLeftover(item)}>
                    <XCircle aria-hidden="true" />
                    Cancelar a que sobrou
                  </Button>
                ) : null}
              </div>
            ))}
            {charge.status === "cancelada" && charge.cancelledAt ? <p className="text-sm">Cancelada em {dayBr(charge.cancelledAt, companyZone)}</p> : null}
            {charge.status === "paga" ? <p className="text-sm">Pagamento recebido em {dayBr(charge.paidAt, companyZone)}</p> : null}
            <dl className="space-y-2">
              <Row label="Cliente">{charge.payer.name}</Row>
              <Row label="Descrição">{charge.description}</Row>
              <Row label="Parcela">{charge.installmentNumber} de {charge.installmentsCount}</Row>
              <Row label="Valor">{brl(charge.amountCents)}</Row>
              <Row label="Vencimento">{dayBr(charge.dueDate, companyZone)}</Row>
              {charge.sending ? <Row label="Envio ao banco">{SENDING_LABEL[charge.sending.state]} em {dayTimeBr(charge.sending.since, companyZone)}</Row> : null}
              {charge.maxInstallments ? <Row label="Cartão">até {charge.maxInstallments}x</Row> : null}
            </dl>
          </section>

          {charge.status === "paga" ? (
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">Valores recebidos</h3>
              <div role="group" aria-label="Valores recebidos" className="rounded-md border border-border p-3">
                <dl className="space-y-2">
                  <Row label="Valor pago">{brl(paidCents)}</Row>
                  {fee !== null ? <Row label="Tarifa do provedor">{fee > 0 ? `− ${brl(fee)}` : brl(0)}</Row> : null}
                  {net !== null ? <Row label="Líquido na conta">{brl(net)}</Row> : null}
                </dl>
              </div>
              {fee !== null && fee > 0 ? <p className="text-xs text-muted-foreground">A tarifa vira uma despesa automática na conta que recebeu.</p> : null}
            </section>
          ) : null}

          {live ? (
            <section className="space-y-2" aria-label="Como o cliente paga">
              <h3 className="text-sm font-semibold">Como o cliente paga</h3>
              <ChargeShare charge={charge} />
            </section>
          ) : null}

          <Timeline charge={charge} />
          <DunningTimeline installmentId={charge.installmentId} canEdit={canEdit} />
        </div>
      </SidePanel>

      <CancelDialog open={cancelOpen} onOpenChange={setCancelOpen} chargeId={charge.id} onDone={onClose} />
      <CancelDialog open={leftover !== null} onOpenChange={(open) => { if (!open) setLeftover(null); }} chargeId={leftover?.chargeId ?? charge.id} leftoverId={leftover?.providerChargeId} onDone={onClose} />
      <ReissueDialog open={reissueOpen} onOpenChange={setReissueOpen} chargeId={charge.id} currentDue={charge.dueDate} onDone={onClose} />
    </>
  );
}

/* ---------------------------------- linha do tempo ---------------------------------- */

function Timeline({ charge }: { charge: ChargeListItem }) {
  const companyZone = useCompanyZone();
  const dunning = useInstallmentDunning(charge.installmentId);
  const sent = (dunning.data?.messages ?? []).filter((message) => message.status === "enviada" && message.sentAt).map((message) => message.sentAt as string).sort()[0];
  const settled = charge.status === "paga" && dunning.data?.status === "paga";

  const steps: Array<{ key: string; label: string; when?: string | null; note?: string }> = [{ key: "gerada", label: "Gerada", when: charge.createdAt }];
  if (charge.viewedAt) steps.push({ key: "vista", label: "Vista pelo cliente", when: charge.viewedAt });
  if (sent) steps.push({ key: "enviada", label: "Enviada", when: sent, note: "pelos lembretes" });
  if (charge.status === "paga") steps.push({ key: "paga", label: "Paga", when: charge.paidAt });
  if (settled) steps.push({ key: "baixada", label: "Baixada na parcela" });
  if (charge.status === "cancelada") steps.push({ key: "cancelada", label: "Cancelada", when: charge.cancelledAt });
  if (charge.status === "expirada") steps.push({ key: "expirada", label: "Expirou", when: charge.expiresAt });
  if (charge.status === "falhou") steps.push({ key: "falhou", label: "Não gerada" });

  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">Linha do tempo</h3>
      <ol aria-label="Linha do tempo" className="space-y-2 border-l border-border pl-4">
        {steps.map((step) => (
          <li key={step.key} className="text-sm">
            <span className="font-medium">{step.label}</span>
            {step.when ? <span className="ml-2 text-muted-foreground">{dayTimeBr(step.when, companyZone)}</span> : null}
            {step.note ? <span className="ml-2 text-xs text-muted-foreground">{step.note}</span> : null}
          </li>
        ))}
        {dunning.isSuccess && !sent && charge.status !== "paga" && charge.status !== "cancelada" ? <li className="text-sm text-muted-foreground">Ainda não enviada</li> : null}
      </ol>
    </section>
  );
}

/* ---------------------------------- cancelar ---------------------------------- */

/** `leftoverId`: cancela a segunda cobrança da mesma parcela, e não esta. */
function CancelDialog({ open, onOpenChange, chargeId, leftoverId, onDone }: { open: boolean; onOpenChange: (open: boolean) => void; chargeId: string; leftoverId?: string | undefined; onDone: () => void }) {
  const cancel = useCancelCharge();
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const busyRef = useRef(false);
  const ready = reason.trim().length >= 3;

  const confirm = async () => {
    if (busyRef.current || !ready) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const result = await cancel.mutateAsync({ id: chargeId, reason: reason.trim(), ...(leftoverId ? { leftoverId } : {}) });
      if (leftoverId) {
        if (result.leftovers?.some((item) => item.providerChargeId === leftoverId)) toast.info("O cancelamento está sendo enviado ao banco. Acompanhe pela lista.");
        else toast.success("A segunda cobrança foi cancelada no banco.");
      } else if (result.sending?.state === "enviando") toast.info("O cancelamento está sendo enviado ao banco. Acompanhe pela lista.");
      else toast.success("Cobrança cancelada.");
      setReason("");
      onOpenChange(false);
      onDone();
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
          <AlertDialogTitle>{leftoverId ? "Cancelar a cobrança que sobrou?" : "Cancelar esta cobrança?"}</AlertDialogTitle>
          <AlertDialogDescription>{leftoverId ? "Só a segunda cobrança desta parcela deixa de valer no banco. A cobrança principal, se houver, continua como está. O motivo fica no histórico." : "O link e o código de pagamento deixam de valer. A parcela continua em aberto no Financeiro. O motivo fica no histórico."}</AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <Field label="Motivo">
          <Textarea value={reason} rows={3} maxLength={500} disabled={cancel.isPending} onChange={(event) => setReason(event.target.value)} />
        </Field>
        <AlertDialogFooter>
          <Button type="button" variant="ghost" disabled={cancel.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" variant="destructive" disabled={!ready || cancel.isPending} onClick={() => void confirm()}>
            {cancel.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {leftoverId ? "Cancelar a que sobrou" : "Cancelar cobrança"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/* ---------------------------------- novo vencimento ---------------------------------- */

function ReissueDialog({ open, onOpenChange, chargeId, currentDue, onDone }: { open: boolean; onOpenChange: (open: boolean) => void; chargeId: string; currentDue: string | null; onDone: () => void }) {
  const reissue = useReissueCharge();
  const [dueDate, setDueDate] = useState(currentDue ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const keeper = useRef(createIdempotencyKeeper("reemissao"));
  const busyRef = useRef(false);
  const ready = /^\d{4}-\d{2}-\d{2}$/u.test(dueDate);

  const confirm = async () => {
    if (busyRef.current || !ready) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const result = await reissue.mutateAsync({ id: chargeId, dueDate, idempotencyKey: keeper.current.keyFor(`${chargeId}|${dueDate}`) });
      keeper.current.reset();
      if (result.sending?.state === "enviando") toast.info("O novo vencimento está sendo enviado ao banco. Acompanhe pela lista.");
      else toast.success("Nova cobrança gerada com o novo vencimento. A anterior foi cancelada.");
      onOpenChange(false);
      onDone();
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!reissue.isPending) onOpenChange(next); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Mudar o vencimento</AlertDialogTitle>
          <AlertDialogDescription>Geramos uma cobrança nova com a data escolhida e cancelamos a atual. O cliente passa a usar o link novo. Dia sem expediente vai para o próximo dia útil.</AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <Field label="Novo vencimento">
          <Input type="date" value={dueDate} disabled={reissue.isPending} onChange={(event) => setDueDate(event.target.value)} />
        </Field>
        <AlertDialogFooter>
          <Button type="button" variant="ghost" disabled={reissue.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={!ready || reissue.isPending} onClick={() => void confirm()}>
            {reissue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Gerar de novo
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
