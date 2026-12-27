import { Loader2, Search } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";

import { financeErrorInfo, type ChargeListItem, type UnappliedPayment, type UnappliedResolution } from "./api";
import { brl, dayBr, RESOLUTION_OPTIONS, UNAPPLIED_REASON_LABEL } from "./format";
import { useChargeableInstallments, useCharges, useResolveUnapplied, useUnappliedPayments } from "./hooks";

/**
 * F3-I4 — "Pagamentos que não acharam título": dinheiro que o banco confirmou e que não deu baixa em nenhuma
 * parcela (a parcela já estava paga, foi cancelada, o valor passou…). Cada um se resolve de um de três jeitos:
 * aplicar em outra parcela do cliente, marcar como devolvido ou deixar como crédito. Só quem aprova
 * recebimentos vê e resolve (o servidor também confere).
 */
export function UnappliedPayments() {
  const { can } = useAccess();
  const allowed = can("finance_receivables", "approve");
  const list = useUnappliedPayments(allowed);
  const charges = useCharges({}, allowed && can("charges", "view"));
  const [resolving, setResolving] = useState<UnappliedPayment | null>(null);
  const kind = useScreenState(list, { isEmpty: (data) => (data as UnappliedPayment[]).length === 0 });

  if (!allowed) {
    return (
      <ScreenState
        kind="forbidden"
        headingLevel="h2"
        title="Só quem aprova recebimentos resolve estes pagamentos"
        description="Peça a quem aprova os recebimentos da empresa. A liberação fica em Configurações › Usuários e perfis."
      />
    );
  }
  if (kind === "loading") return <ScreenState kind="loading" headingLevel="h2" title="Carregando os pagamentos…" />;
  if (kind === "forbidden") return <ScreenState kind="forbidden" headingLevel="h2" description="O seu perfil não vê estes pagamentos. Peça a quem aprova os recebimentos." />;
  if (kind === "error" || kind === "offline") return <ScreenState kind={kind} headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void list.refetch() }} />;
  if (kind === "empty") {
    return (
      <ScreenState
        kind="empty"
        headingLevel="h2"
        title="Nenhum pagamento sem título"
        description="Quando um pagamento chegar e não achar a parcela dele, aparece aqui para você decidir o que fazer."
      />
    );
  }

  const items = list.data ?? [];
  return (
    <section aria-labelledby="sem-titulo-titulo" className="space-y-3">
      <div>
        <h2 id="sem-titulo-titulo" className="text-lg font-semibold">Pagamentos que não acharam título</h2>
        <p className="text-sm text-muted-foreground">O banco confirmou o dinheiro, mas ele não deu baixa em nenhuma parcela. Escolha o que fazer com cada um.</p>
      </div>
      {kind === "stale" ? <ScreenState kind="stale" action={{ label: "Atualizar", onClick: () => void list.refetch() }} /> : null}
      <ul className="space-y-3">
        {items.map((payment) => (
          <li key={payment.id}>
            <PaymentCard payment={payment} charge={charges.data?.items.find((charge) => charge.id === payment.chargeId)} onResolve={() => setResolving(payment)} />
          </li>
        ))}
      </ul>
      <ResolveDialog payment={resolving} onClose={() => setResolving(null)} />
    </section>
  );
}

function PaymentCard({ payment, charge, onResolve }: { payment: UnappliedPayment; charge: ChargeListItem | undefined; onResolve: () => void }) {
  const companyZone = useCompanyZone();
  const titleId = useId();
  return (
    <article aria-labelledby={titleId} className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1">
        <h3 id={titleId} className="text-base font-semibold">{brl(payment.amountCents)}</h3>
        <p className="text-sm text-muted-foreground">Recebido em {dayBr(payment.paidOn, companyZone)}</p>
        <p className="text-sm">{UNAPPLIED_REASON_LABEL[payment.reason] ?? "Motivo não identificado"}</p>
        {charge ? <p className="break-words text-sm">Veio da cobrança de {charge.payer.name}: {charge.description}, parcela {charge.installmentNumber} de {charge.installmentsCount}</p> : null}
      </div>
      <Button type="button" onClick={onResolve}>Resolver</Button>
    </article>
  );
}

function ResolveDialog({ payment, onClose }: { payment: UnappliedPayment | null; onClose: () => void }) {
  if (!payment) return null;
  return <ResolveDialogBody payment={payment} onClose={onClose} />;
}

function ResolveDialogBody({ payment, onClose }: { payment: UnappliedPayment; onClose: () => void }) {
  const companyZone = useCompanyZone();
  const resolve = useResolveUnapplied();
  const busyRef = useRef(false);
  const [resolution, setResolution] = useState<UnappliedResolution | null>(null);
  const [picked, setInstallmentId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [note, setNote] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const applying = resolution === "aplicar_em_outra_parcela";
  const options = useChargeableInstallments(search, applying);
  // A parcela da cobrança que recebeu o dinheiro vem sugerida, se ainda está em aberto. Quem confirma é a pessoa.
  const suggested = options.data?.find((item) => item.installmentId === payment.installmentId);
  const installmentId = picked ?? suggested?.installmentId ?? null;
  const choices = suggested ? [suggested, ...(options.data ?? []).filter((item) => item !== suggested)] : options.data ?? [];
  const ready = resolution !== null && (!applying || installmentId !== null);

  const confirm = async () => {
    if (busyRef.current || !resolution || !ready) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const text = note.trim();
      await resolve.mutateAsync({ id: payment.id, resolution, ...(applying && installmentId ? { installmentId } : {}), ...(text ? { note: text } : {}) });
      toast.success("Pagamento resolvido.");
      onClose();
    } catch (error) {
      setProblem(financeErrorInfo(error).message);
    } finally {
      busyRef.current = false;
    }
  };

  const busy = resolve.isPending;
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Resolver pagamento</DialogTitle>
          <DialogDescription>{`${brl(payment.amountCents)} recebidos em ${dayBr(payment.paidOn, companyZone)}. ${UNAPPLIED_REASON_LABEL[payment.reason] ?? ""}.`}</DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">O que fazer com este dinheiro</legend>
          {RESOLUTION_OPTIONS.map((option) => (
            <label key={option.value} className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
              <input type="radio" name="resolucao" className="mt-1 size-4 accent-primary" checked={resolution === option.value} disabled={busy} onChange={() => setResolution(option.value)} />
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{option.title}</span>
                <span className="block text-muted-foreground">{option.help}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {applying ? (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Qual parcela recebe</legend>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
              <Input type="search" aria-label="Buscar parcela" placeholder="Cliente ou descrição" value={search} className="pl-8" onChange={(event) => setSearch(event.target.value)} />
            </div>
            {options.isPending ? <p role="status" className="text-sm text-muted-foreground">Buscando parcelas em aberto…</p> : null}
            {options.isSuccess && (options.data ?? []).length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma parcela a receber em aberto.</p> : null}
            <div className="max-h-48 space-y-2 overflow-y-auto pr-1">
              {choices.map((item) => (
                <label key={item.installmentId} className="flex cursor-pointer items-start gap-3 rounded-md border border-border p-3 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                  <input type="radio" name="parcela-destino" className="mt-1 size-4 accent-primary" checked={installmentId === item.installmentId} onChange={() => setInstallmentId(item.installmentId)} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{item.partyName ?? "Sem cliente"} · {item.description}</span>
                    <span className="block text-muted-foreground">Parcela {item.number}/{item.installments} · vence {dayBr(item.dueDate, companyZone)} · {brl(item.openCents)}</span>
                    {item === suggested ? <span className="block text-muted-foreground">Sugerida: é a parcela desta cobrança</span> : null}
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        ) : null}
        <Field label="Observação (opcional)">
          <Textarea value={note} rows={2} maxLength={500} disabled={busy} onChange={(event) => setNote(event.target.value)} />
        </Field>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Voltar</Button>
          <Button type="button" disabled={!ready || busy} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Confirmar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

