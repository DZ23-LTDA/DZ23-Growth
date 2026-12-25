import { Loader2 } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { MetricValue } from "@/components/ds/MetricValue";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { InlineError } from "@/features/reconciliation/fields";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";
import { useAuthStore } from "@/stores/authStore";

import { financeErrorInfo, type PaymentBatchDetail, type PaymentBatchItem } from "./api";
import { approvalsText, brl, dayBr, dayTimeBr, EDITABLE_STATUSES, METHOD_LABEL, summaryText } from "./format";
import { useApproveBatch, useCancelBatch, useCancelScheduledItem, usePaymentBatch, useRejectBatch, useResolveItem, useSendBatch, useSubmitBatch } from "./hooks";
import { BatchStatusBadge, ItemStatusBadge } from "./StatusBadge";
import { maskTarget } from "./target-check";

export interface BatchApprovalProps {
  /** Lote aberto; `null` = painel fechado. */
  batchId: string | null;
  accountName: (bankAccountId: string) => string;
  onClose: () => void;
  /** Abre o formulário para mudar os itens (o painel fecha; ao salvar, o lote volta a abrir). */
  onEdit: (detail: PaymentBatchDetail) => void;
}

const SENT_STATUSES = ["enviado", "concluido", "parcial", "interrompido"] as const;

/** Decisão pedida ao servidor, para o aviso no painel dizer o que aconteceu. */
type Confirm = "approve" | "pay" | null;
type Reasoning = "reject" | "cancel" | null;

function ConfirmDialog(props: {
  open: boolean;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  pending: boolean;
  error: string | null;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!props.pending) props.onOpenChange(next); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription className="space-y-2">{props.description}</DialogDescription>
        </DialogHeader>
        <InlineError>{props.error}</InlineError>
        <DialogFooter className="gap-2 sm:gap-0">
          <Button type="button" variant="outline" disabled={props.pending} onClick={() => props.onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={props.pending} aria-busy={props.pending} onClick={props.onConfirm}>
            {props.pending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {props.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ResolveItemDialog({ batchId, item, onOpenChange }: { batchId: string; item: PaymentBatchItem | null; onOpenChange: (open: boolean) => void }) {
  const resolve = useResolveItem();
  const [outcome, setOutcome] = useState<"pago" | "nao_pago" | "">("");
  const [code, setCode] = useState("");
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const name = useId();
  if (!item) return null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busyRef.current || !item) return;
    if (!outcome) { setProblem("Diga se o item foi pago ou não."); return; }
    if (outcome === "pago" && code.trim().length === 0) { setProblem("Informe o código do pagamento que aparece no banco."); return; }
    if (reason.trim().length < 3) { setProblem("Diga o motivo (pelo menos 3 letras)."); return; }
    busyRef.current = true;
    setBusy(true);
    setProblem(null);
    try {
      await resolve.mutateAsync({ id: batchId, line: item.line, outcome, reason: reason.trim(), ...(outcome === "pago" ? { providerPaymentId: code.trim() } : {}) });
      toast.success(outcome === "pago" ? "Item marcado como pago." : "Item marcado como não pago.");
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-lg">
        <form onSubmit={(event) => void submit(event)} noValidate className="space-y-4">
          <DialogHeader>
            <DialogTitle>{`Conferir o item ${item.line}`}</DialogTitle>
            <DialogDescription>
              {`${item.description ?? "Item"} · ${brl(item.amountCents)}. O banco não confirmou este pagamento. Olhe o extrato ou o painel do banco e diga o que aconteceu.`}
            </DialogDescription>
          </DialogHeader>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">O que aconteceu com este pagamento?</legend>
            <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name={name} checked={outcome === "pago"} onChange={() => setOutcome("pago")} className="size-4" />Foi pago</label>
            <label className="flex min-h-11 items-center gap-2 text-sm"><input type="radio" name={name} checked={outcome === "nao_pago"} onChange={() => setOutcome("nao_pago")} className="size-4" />Não foi pago</label>
          </fieldset>
          {outcome === "pago" ? (
            <Field label="Código do pagamento no banco"><Input value={code} maxLength={255} autoComplete="off" onChange={(event) => setCode(event.target.value)} /></Field>
          ) : null}
          <Field label="Motivo"><Textarea rows={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></Field>
          <InlineError>{problem}</InlineError>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
            <Button type="submit" disabled={busy} aria-busy={busy}>{busy ? "Salvando…" : "Salvar conferência"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * F3-I6 — painel do lote: total grande, o que a alçada pede, itens com alvo mascarado e as decisões. É onde o dono
 * aprova (inclusive no celular: o painel ocupa a tela inteira em 390 px e os botões de decidir ficam no rodapé, ao
 * alcance do polegar). Quem montou ou alterou os itens não aprova, e quem já aprovou esta versão não aprova de novo:
 * o botão fica desabilitado e a frase do porquê fica à vista. "Pagar agora" só existe com o lote aprovado e repete
 * total e conta antes de enviar. Quem decide de verdade é o servidor; a tela só evita o clique que já sabe que falha.
 */
export function BatchApproval({ batchId, accountName, onClose, onEdit }: BatchApprovalProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const me = useAuthStore((state) => state.user?.id ?? null);
  const query = usePaymentBatch(batchId);
  const approve = useApproveBatch();
  const reject = useRejectBatch();
  const send = useSendBatch();
  const submit = useSubmitBatch();
  const cancel = useCancelBatch();
  const cancelScheduled = useCancelScheduledItem();
  const busyRef = useRef(false);
  const reasonId = useId();
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [reasoning, setReasoning] = useState<Reasoning>(null);
  const [resolving, setResolving] = useState<PaymentBatchItem | null>(null);
  /** F3-FIX16: item cujo pagamento agendado vai ser cancelado no parceiro (pede confirmação e motivo). */
  const [unscheduling, setUnscheduling] = useState<PaymentBatchItem | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dialogProblem, setDialogProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const detail = query.data;
  const open = batchId !== null;

  /** Roda uma ação do servidor com trava de clique duplo; o erro vira aviso no painel e, no 409, recarrega o lote. */
  const run = async (work: () => Promise<void>, options: { dialog?: boolean } = {}) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(true);
    setProblem(null);
    setDialogProblem(null);
    try {
      await work();
    } catch (error) {
      const info = financeErrorInfo(error);
      if (options.dialog) setDialogProblem(info.message);
      else setProblem(info.message);
      if (!options.dialog) { setConfirm(null); setReasoning(null); }
      if (info.status === 409 || info.status === 404) void query.refetch();
    } finally {
      busyRef.current = false;
      setPending(false);
    }
  };

  let body: ReactNode;
  let footer: ReactNode = null;
  let title = "Lote de pagamento";

  if (query.isError && !detail) {
    body = <ScreenState kind="error" headingLevel="h2" description={financeErrorInfo(query.error).message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (!detail) {
    body = <ScreenState kind="loading" headingLevel="h2" title="Carregando o lote…" />;
  } else {
    const { batch } = detail;
    title = `Lote nº ${batch.number}`;
    const total = brl(batch.totalCents);
    const account = accountName(batch.bankAccountId);
    const editable = EDITABLE_STATUSES.includes(batch.status);
    const sentLike = (SENT_STATUSES as readonly string[]).includes(batch.status);
    const awaiting = batch.status === "aguardando_aprovacao";
    const iBuilt = me !== null && batch.itemsUpdatedBy === me;
    const iApproved = me !== null && detail.approvals.some((row) => row.approverId === me && row.decision === "aprovado");
    const approveBlock = iBuilt
      ? "Você montou ou alterou este lote, então outra pessoa precisa aprovar."
      : iApproved ? "Você já aprovou esta versão. A próxima aprovação precisa ser de outra pessoa." : null;
    const canApprove = can("payment_batches", "approve");
    const canCreate = can("payment_batches", "create");
    const canEdit = can("payment_batches", "edit");
    const canDelete = can("payment_batches", "delete");
    const showApprovals = batch.status !== "rascunho" && batch.status !== "cancelado";
    const wipedApprovals = (batch.status === "aguardando_aprovacao" || batch.status === "rascunho") && detail.previousApprovals.some((row) => row.decision === "aprovado");
    const unfinished = detail.items.some((item) => item.status === "pendente" || item.status === "enviando");
    // F3-FIX16: pagamento agendado no parceiro (ou item ainda não enviado de lote já enviado) pode ser cancelado por quem aprova.
    const cancellable = (item: PaymentBatchItem) => item.status === "agendado"
      || (item.status === "pendente" && (batch.status === "enviado" || batch.status === "interrompido"));

    const doApprove = () => void run(async () => {
      const updated = await approve.mutateAsync({ id: batch.id, itemsHash: batch.itemsHash });
      setConfirm(null);
      const missing = updated.batch.requiredApprovals - updated.approvalsCount;
      toast.success(updated.batch.status === "aprovado" ? "Lote aprovado. Já pode pagar." : `Aprovado. Falta ${missing} ${missing === 1 ? "aprovação" : "aprovações"}.`);
    });

    const doPay = () => void run(async () => {
      const result = await send.mutateAsync(batch.id);
      setConfirm(null);
      const text = result.summary ? summaryText(result.summary) : "Enviado ao banco.";
      setSent(text);
      toast.success(text);
    });

    body = (
      <div className="space-y-5">
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">Total do lote</p>
          <MetricValue status="ok" value={batch.totalCents / 100} format="brl" source="soma dos itens do lote" />
          <BatchStatusBadge status={batch.status} />
        </div>

        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Pagamento em</dt>
          <dd>{dayBr(batch.scheduledFor, companyZone)}</dd>
          <dt className="text-muted-foreground">Conta de saída</dt>
          <dd className="break-words">{account}</dd>
          {batch.description ? (<><dt className="text-muted-foreground">Descrição</dt><dd className="break-words">{batch.description}</dd></>) : null}
          <dt className="text-muted-foreground">Itens</dt>
          <dd>{batch.itemsCount === 1 ? "1 item" : `${batch.itemsCount} itens`}</dd>
          {batch.createdByName ? (<><dt className="text-muted-foreground">Criado por</dt><dd className="break-words">{batch.createdByName}</dd></>) : null}
          {batch.itemsUpdatedByName ? (<><dt className="text-muted-foreground">Itens alterados por</dt><dd className="break-words">{batch.itemsUpdatedByName}</dd></>) : null}
        </dl>

        {editable ? <p className="text-sm font-medium">{approvalsText(batch.requiredApprovals)}</p> : null}
        {showApprovals ? <p className="text-sm">{`Aprovações: ${detail.approvalsCount} de ${batch.requiredApprovals}`}</p> : null}

        {wipedApprovals ? (
          <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">As aprovações foram apagadas porque o lote mudou</p>
        ) : null}
        {batch.attentionReason ? <p role="status" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm">{batch.attentionReason}</p> : null}
        {batch.status === "cancelado" && batch.cancelReason ? <p className="text-sm text-muted-foreground">{`Motivo do cancelamento: ${batch.cancelReason}`}</p> : null}
        {sent ? <p role="status" className="rounded-md border border-success/40 bg-success/10 p-3 text-sm font-medium">{sent}</p> : null}
        <InlineError>{problem}</InlineError>

        <div className="space-y-2">
          <h3 className="text-sm font-semibold">Itens do lote</h3>
          <ul aria-label="Itens do lote" className="space-y-2">
            {detail.items.map((item) => (
              <li key={item.id} className="space-y-1 rounded-lg border border-border p-3 text-sm">
                <div className="flex items-start justify-between gap-2">
                  <span className="min-w-0 break-words font-medium">{item.partyName ?? item.description ?? `Parcela ${item.installmentNumber ?? item.line}`}</span>
                  <span className="shrink-0 font-semibold">{brl(item.amountCents)}</span>
                </div>
                <p className="break-words text-muted-foreground">
                  {[item.partyName ? (item.description ?? `Parcela ${item.installmentNumber ?? item.line}`) : null, item.dueDate ? `vence em ${dayBr(item.dueDate, companyZone)}` : null, `${METHOD_LABEL[item.method]} ${maskTarget(item.method, item.target)}`].filter(Boolean).join(" · ")}
                </p>
                {sentLike || item.status !== "pendente" ? <p><ItemStatusBadge status={item.status} /></p> : null}
                {item.failureReason ? <p className="break-words text-muted-foreground">{item.failureReason}</p> : null}
                {item.status === "cancelado" && item.cancelReason ? (
                  <p className="break-words text-muted-foreground">
                    {`Cancelado por ${item.cancelledBy === me ? "você" : "outra pessoa"}${item.cancelledAt ? ` em ${dayTimeBr(item.cancelledAt, companyZone)}` : ""}: ${item.cancelReason}`}
                  </p>
                ) : null}
                {item.status === "verificar" && canApprove ? (
                  <Button type="button" variant="outline" size="sm" aria-label={`Conferir item ${item.line}`} onClick={() => setResolving(item)}>Conferir</Button>
                ) : null}
                {cancellable(item) && canApprove ? (
                  <Button type="button" variant="outline" size="sm" aria-label={`Cancelar pagamento agendado do item ${item.line}`} disabled={pending}
                    onClick={() => { setDialogProblem(null); setUnscheduling(item); }}>Cancelar pagamento agendado</Button>
                ) : null}
              </li>
            ))}
          </ul>
        </div>

        {detail.approvals.length > 0 ? (
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">Decisões</h3>
            <ul className="space-y-1 text-sm text-muted-foreground">
              {detail.approvals.map((row) => (
                <li key={`${row.approverId}-${row.decidedAt}`}>
                  {`${row.decision === "aprovado" ? "Aprovado" : "Recusado"} por ${row.approverId === me ? "você" : (row.approverName ?? "outra pessoa")} em ${dayTimeBr(row.decidedAt, companyZone)}${row.reason ? `: ${row.reason}` : ""}`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {(editable && (canCreate || canDelete)) ? (
          <div className="flex flex-wrap gap-2">
            {canCreate ? <Button type="button" variant="outline" onClick={() => onEdit(detail)}>Mudar itens</Button> : null}
            {canDelete ? <Button type="button" variant="outline" onClick={() => { setDialogProblem(null); setReasoning("cancel"); }}>Cancelar lote</Button> : null}
          </div>
        ) : null}

        {awaiting && canApprove && approveBlock ? <p id={reasonId} className="rounded-md bg-muted p-3 text-sm">{approveBlock}</p> : null}

        <ConfirmDialog
          open={confirm === "approve"}
          title="Aprovar este lote?"
          confirmLabel="Sim, aprovar"
          pending={pending}
          onOpenChange={(next) => { if (!next) setConfirm(null); }}
          onConfirm={doApprove}
          error={dialogProblem}
          description={
            <>
              <span className="block">{`Total ${total}, ${batch.itemsCount === 1 ? "1 item" : `${batch.itemsCount} itens`}, pagamento em ${dayBr(batch.scheduledFor, companyZone)} pela conta ${account}.`}</span>
              <span className="block">Você aprova esta versão do lote. Se alguém mudar os itens depois, a aprovação some e o lote pede de novo.</span>
            </>
          }
        />
        <ConfirmDialog
          open={confirm === "pay"}
          title="Pagar agora?"
          confirmLabel={`Pagar ${total} agora`}
          pending={pending}
          onOpenChange={(next) => { if (!next) setConfirm(null); }}
          onConfirm={doPay}
          error={dialogProblem}
          description={
            <>
              <span className="block">{`Vai pagar ${total} da conta ${account}: ${batch.itemsCount === 1 ? "1 item" : `${batch.itemsCount} itens`}.`}</span>
              <span className="block">Os pagamentos são enviados ao banco e não dá para desfazer por aqui.</span>
            </>
          }
        />
        <ReasonDialog
          open={reasoning === "reject"}
          onOpenChange={(next) => { if (!next) setReasoning(null); }}
          title="Recusar o lote"
          description={<span>{`A recusa é final: o lote nº ${batch.number} não será pago e as contas ficam livres para outro lote.`}</span>}
          minLength={3}
          confirmLabel="Recusar lote"
          pendingLabel="Recusando…"
          pending={pending}
          error={dialogProblem}
          destructive
          onSubmit={(reason) => void run(async () => {
            await reject.mutateAsync({ id: batch.id, reason, itemsHash: batch.itemsHash });
            setReasoning(null);
            toast.success("Lote recusado.");
          }, { dialog: true })}
        />
        <ReasonDialog
          open={reasoning === "cancel"}
          onOpenChange={(next) => { if (!next) setReasoning(null); }}
          title="Cancelar o lote"
          description={<span>{`O lote nº ${batch.number} deixa de existir antes do envio e as contas ficam livres para outro lote.`}</span>}
          minLength={3}
          confirmLabel="Sim, cancelar o lote"
          pendingLabel="Cancelando…"
          pending={pending}
          error={dialogProblem}
          destructive
          onSubmit={(reason) => void run(async () => {
            await cancel.mutateAsync({ id: batch.id, reason });
            setReasoning(null);
            toast.success("Lote cancelado.");
          }, { dialog: true })}
        />
        <ReasonDialog
          key={unscheduling?.id ?? "nenhum-agendado"}
          open={unscheduling !== null}
          onOpenChange={(next) => { if (!next) setUnscheduling(null); }}
          title="Cancelar o pagamento agendado"
          description={unscheduling ? (
            <>
              <span className="block">{`${unscheduling.partyName ?? unscheduling.description ?? `Item ${unscheduling.line}`} · ${brl(unscheduling.amountCents)}, do lote nº ${batch.number}.`}</span>
              <span className="block">{unscheduling.status === "agendado"
                ? "O DZ23 pede ao banco parceiro para cancelar este pagamento. Se o banco já pagou ou está pagando, ele recusa e nada muda aqui."
                : "Este item ainda não foi enviado ao banco: ele sai do lote e não será pago."}</span>
              <span className="block">Cancelado, a conta a pagar fica livre para baixar, renegociar ou entrar em outro lote.</span>
            </>
          ) : null}
          minLength={3}
          confirmLabel="Sim, cancelar o pagamento"
          pendingLabel="Cancelando…"
          pending={pending}
          error={dialogProblem}
          destructive
          onSubmit={(reason) => {
            const target = unscheduling;
            if (!target) return;
            void run(async () => {
              await cancelScheduled.mutateAsync({ id: batch.id, line: target.line, reason });
              setUnscheduling(null);
              toast.success("Pagamento agendado cancelado. A conta ficou livre.");
            }, { dialog: true });
          }}
        />
        <ResolveItemDialog key={resolving?.id ?? "nenhum"} batchId={batch.id} item={resolving} onOpenChange={(next) => { if (!next) setResolving(null); }} />
      </div>
    );

    const actions: ReactNode[] = [];
    if (awaiting && canApprove) {
      actions.push(
        <Button key="reject" type="button" variant="outline" disabled={iBuilt || pending} aria-describedby={iBuilt ? reasonId : undefined} onClick={() => { setDialogProblem(null); setReasoning("reject"); }}>Recusar</Button>,
        <Button key="approve" type="button" className="w-full sm:w-auto" disabled={approveBlock !== null || pending} aria-describedby={approveBlock ? reasonId : undefined} onClick={() => { setDialogProblem(null); setConfirm("approve"); }}>Aprovar</Button>,
      );
    }
    if (batch.status === "rascunho" && canCreate) {
      actions.push(
        <Button key="submit" type="button" className="w-full sm:w-auto" disabled={pending} aria-busy={pending} onClick={() => void run(async () => {
          await submit.mutateAsync(batch.id);
          toast.success("Lote enviado para aprovação.");
        })}>Enviar para aprovação</Button>,
      );
    }
    if (batch.status === "aprovado" && canEdit) {
      actions.push(<Button key="pay" type="button" className="w-full sm:w-auto" disabled={pending} onClick={() => { setDialogProblem(null); setConfirm("pay"); }}>Pagar agora</Button>);
    }
    if (batch.status === "enviado" && canEdit && unfinished) {
      actions.push(<Button key="continue" type="button" className="w-full sm:w-auto" disabled={pending} onClick={() => { setDialogProblem(null); setConfirm("pay"); }}>Continuar o envio</Button>);
    }
    footer = actions.length > 0 ? <>{actions}</> : null;
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={(next) => { if (!next) { setSent(null); setProblem(null); setConfirm(null); setReasoning(null); setUnscheduling(null); onClose(); } }}
      title={title}
      footer={footer}
    >
      {body}
    </SidePanel>
  );
}
