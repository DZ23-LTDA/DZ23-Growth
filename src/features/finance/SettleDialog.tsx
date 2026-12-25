import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDayField } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper, type IdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type AmountDue, type FinanceDirection, type FinancePaymentMethod, type SettleBody } from "./api";
import { brl, centsToInput, parseMoneyCents, PAYMENT_METHOD_LABELS } from "./format";
import { useAmountDue, useAmountDueMany, useBankAccounts, useSettle } from "./hooks";

export interface SettleTarget {
  installmentId: string;
  description: string;
  dueDate: string;
  openCents: number;
  direction: FinanceDirection;
  expectedBankAccountId: string | null;
  paymentMethod: FinancePaymentMethod | null;
}

export interface SettleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targets: readonly SettleTarget[];
  onDone?: () => void;
}

type Adjustable = "principal" | "fine" | "interest" | "discount";

/**
 * F3-I1 — "Marcar como pago". O servidor calcula multa, juros e desconto da parcela na data escolhida
 * (`amount-due`: calendário bancário, fuso da empresa); a pessoa pode ajustar um a um numa só parcela. Pagamento a
 * menor abate primeiro os juros, depois a multa, depois o valor da parcela (Código Civil, art. 354). Só o que a
 * pessoa mexeu vai no pedido; o resto o servidor calcula de novo na hora de gravar. Com várias parcelas, cada
 * uma é paga com o valor que o servidor calculou, cada qual com a sua chave de idempotência.
 */
export function SettleDialog({ open, onOpenChange, targets, onDone }: SettleDialogProps) {
  if (!open || targets.length === 0) return null;
  return <SettleDialogBody open={open} onOpenChange={onOpenChange} targets={targets} {...(onDone ? { onDone } : {})} />;
}

function SettleDialogBody({ open, onOpenChange, targets, onDone }: SettleDialogProps) {
  const single = targets.length === 1 ? targets[0]! : null;
  const dayField = useBusinessDayField();
  const paidOn = dayField.value;
  const [account, setAccount] = useState<string | null>(null);
  const [method, setMethod] = useState<FinancePaymentMethod | null>(null);
  const [edits, setEdits] = useState<Partial<Record<Adjustable, string>>>({});
  const [accountError, setAccountError] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keepers = useRef(new Map<string, IdempotencyKeeper>());
  // Parcelas já pagas neste lote: se uma falhar, o diálogo fica aberto e repetir paga só as que faltam (mesmas chaves).
  const [paidIds, setPaidIds] = useState<ReadonlySet<string>>(new Set());
  const remaining = targets.filter((target) => !paidIds.has(target.installmentId));

  const { can } = useAccess();
  const accounts = useBankAccounts();
  const settle = useSettle();
  const dueOne = useAmountDue(single?.installmentId ?? null, paidOn, Boolean(single));
  const dueMany = useAmountDueMany(single ? [] : remaining.map((target) => target.installmentId), paidOn);

  const accountId = account ?? single?.expectedBankAccountId ?? targets[0]?.expectedBankAccountId ?? accounts.data?.find((item) => item.isDefault)?.id ?? "";
  const chosenMethod: FinancePaymentMethod = method ?? single?.paymentMethod ?? targets[0]?.paymentMethod ?? "pix";

  const dues: Array<AmountDue | undefined> = single ? [dueOne.data] : dueMany.map((query) => query.data);
  const loading = single ? dueOne.isPending && dueOne.fetchStatus !== "idle" : dueMany.some((query) => query.isPending);
  const loadError = single ? dueOne.error : dueMany.find((query) => query.error)?.error ?? null;
  const ready = dues.every(Boolean) && dues.length > 0;

  const due0 = dues[0];
  const text = (key: Adjustable, base: number) => edits[key] ?? centsToInput(base);
  const fields = single && due0
    ? { principal: text("principal", due0.principalCents), fine: text("fine", due0.fineCents), interest: text("interest", due0.interestCents), discount: text("discount", due0.discountCents) }
    : null;

  const parsed = fields
    ? { principal: parseMoneyCents(fields.principal), fine: parseMoneyCents(fields.fine), interest: parseMoneyCents(fields.interest), discount: parseMoneyCents(fields.discount) }
    : null;
  const invalidField = parsed ? (Object.entries(parsed).find(([, value]) => value === null)?.[0] as Adjustable | undefined) : undefined;
  const totalCents = single
    ? parsed && !invalidField ? parsed.principal! + parsed.fine! + parsed.interest! - parsed.discount! : 0
    : dues.reduce((sum, due) => sum + (due?.totalCents ?? 0), 0);
  const partial = Boolean(single && parsed && parsed.principal !== null && parsed.principal > 0 && parsed.principal < single.openCents);
  const late = dues[0]?.lateDays ?? 0;

  const edit = (key: Adjustable, value: string) => setEdits((current) => ({ ...current, [key]: value }));
  const changeDate = (value: string) => {
    dayField.set(value);
    setEdits({});
  };

  const keeperOf = (installmentId: string) => {
    let keeper = keepers.current.get(installmentId);
    if (!keeper) {
      keeper = createIdempotencyKeeper("baixa");
      keepers.current.set(installmentId, keeper);
    }
    return keeper;
  };

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    if (!accountId) {
      setAccountError("Escolha a conta em que foi pago.");
      return;
    }
    if (invalidField || totalCents < 0) {
      setProblem("Confira os valores: use números em reais, sem valor negativo.");
      return;
    }
    // FUSO-TELAS: o dia que vale é o do relógio da empresa NESTE instante. Se a tela abriu ontem e o dia virou sem a
    // pessoa mexer na data, a tela passa a usar o dia novo (os valores são calculados de novo) e pede para confirmar outra vez.
    const paidOnNow = dayField.current();
    if (!paidOnNow) {
      setProblem("Escolha a data do pagamento.");
      return;
    }
    if (paidOnNow !== paidOn) {
      setProblem("O dia virou. Conferi os valores para hoje; confirme de novo.");
      return;
    }
    setAccountError(undefined);
    busyRef.current = true;
    setBusy(true);
    const paid = new Set(paidIds);
    try {
      for (const target of remaining) {
        const body: Omit<SettleBody, "idempotencyKey"> = { paidOn, bankAccountId: accountId, method: chosenMethod };
        if (single && parsed) {
          if (edits.principal !== undefined) body.principalCents = parsed.principal!;
          if (edits.fine !== undefined) body.fineCents = parsed.fine!;
          if (edits.interest !== undefined) body.interestCents = parsed.interest!;
          if (edits.discount !== undefined) body.discountCents = parsed.discount!;
        }
        const keeper = keeperOf(target.installmentId);
        await settle.mutateAsync({ installmentId: target.installmentId, body: { ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) } });
        keeper.reset();
        paid.add(target.installmentId);
        setPaidIds(new Set(paid));
      }
      toast.success(targets.length === 1 ? "Marcada como paga." : `${targets.length} parcelas marcadas como pagas.`);
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      const info = financeErrorInfo(error, undefined, { idempotent: true });
      const stopped = targets.find((target) => !paid.has(target.installmentId));
      setProblem(paid.size > 0 ? `${paid.size} de ${targets.length} parcelas foram pagas. Parou em "${stopped?.description ?? ""}": ${info.message}` : info.message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const money = (key: Adjustable, label: string, extra?: string) => {
    const errorId = `settle-${key}-erro`;
    return (
      <div className="space-y-1">
        <Field label={label}>
          <Input
            value={fields?.[key] ?? ""}
            inputMode="decimal"
            disabled={busy || !fields}
            aria-invalid={invalidField === key ? true : undefined}
            aria-describedby={describedBy(invalidField === key && errorId)}
            onChange={(event) => edit(key, event.target.value)}
          />
        </Field>
        {extra ? <p className="text-xs text-muted-foreground">{extra}</p> : null}
        <FieldError id={errorId} message={invalidField === key ? "Use um valor em reais, como 12,50." : undefined} />
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Marcar como pago</DialogTitle>
          <DialogDescription>
            {single ? `${single.description} · vence em ${single.dueDate.split("-").reverse().join("/")}` : `${targets.length} parcelas selecionadas. O sistema calcula multa e juros de cada uma.`}
          </DialogDescription>
        </DialogHeader>

        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}

        {paidIds.size > 0 ? (
          <ul aria-label="Resultado por parcela" className="space-y-1 text-sm">
            {targets.map((target) => (
              <li key={target.installmentId} className={paidIds.has(target.installmentId) ? "text-foreground" : "text-danger"}>
                <strong>{target.description}:</strong> {paidIds.has(target.installmentId) ? "paga" : "faltou"}
              </li>
            ))}
          </ul>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Pago em">
            <Input type="date" value={paidOn} disabled={busy} onChange={(event) => changeDate(event.target.value)} />
          </Field>
          <BusinessDayNotice day={dayField.day} className="sm:col-span-2" />
          <Field label="Forma do pagamento">
            <NativeSelect value={chosenMethod} disabled={busy} onChange={(event) => setMethod(event.target.value as FinancePaymentMethod)}>
              {(Object.keys(PAYMENT_METHOD_LABELS) as FinancePaymentMethod[]).map((item) => <option key={item} value={item}>{PAYMENT_METHOD_LABELS[item]}</option>)}
            </NativeSelect>
          </Field>
          <div className="space-y-1 sm:col-span-2">
            {can("bank_accounts") ? <Field label="Conta do pagamento">
              <NativeSelect value={accountId} disabled={busy} aria-invalid={accountError ? true : undefined} aria-describedby={describedBy(accountError && "settle-conta-erro")} onChange={(event) => setAccount(event.target.value)}>
                <option value="">Escolha…</option>
                {(accounts.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </NativeSelect>
            </Field> : <RestrictedField label="Conta do pagamento" what={accountId ? "você não vê as contas bancárias; vale a conta prevista no lançamento" : "você não vê as contas bancárias, e o pagamento precisa de uma"} />}
            <FieldError id="settle-conta-erro" message={accountError} />
          </div>
        </div>

        {loadError ? (
          <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">
            <p>{financeErrorInfo(loadError).message}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => { void dueOne.refetch(); dueMany.forEach((query) => void query.refetch()); }}>Tentar de novo</Button>
          </div>
        ) : !paidOn ? (
          <p role="status" className="text-sm text-muted-foreground">Escolha a data do pagamento para calcular multa e juros.</p>
        ) : loading || !ready ? (
          <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> Calculando multa e juros…</p>
        ) : single ? (
          <div className="space-y-3">
            {late > 0 ? <p className="text-sm font-medium text-danger">{`Atrasada há ${late} ${late === 1 ? "dia" : "dias"}.`}</p> : null}
            <div className="grid gap-3 sm:grid-cols-2">
              {money("principal", "Valor da parcela (R$)")}
              {money("fine", "Multa (R$)")}
              {money("interest", "Juros (R$)")}
              {money("discount", "Desconto (R$)")}
            </div>
            {partial ? <p className="text-sm text-muted-foreground">Pagamento a menor: o sistema abate primeiro os juros, depois a multa, depois o valor da parcela. A parcela segue aberta com o que faltar.</p> : null}
            <p aria-live="polite" className="text-base font-semibold tabular-nums">{`Total a pagar: ${brl(totalCents)}`}</p>
          </div>
        ) : (
          <p aria-live="polite" className="text-base font-semibold tabular-nums">{`${remaining.length} parcelas · Total a pagar: ${brl(totalCents)}`}</p>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="button" disabled={busy || loading || !ready || Boolean(loadError)} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            {paidIds.size > 0 ? `Repetir as que faltam (${remaining.length})` : "Marcar como pago"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
