import { useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FieldError } from "@/features/catalog/fields";
import { draftSignature } from "@/features/drafts/useDraftForm";
import { awaitingDay, useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type FinanceDirection } from "./api";
import { notifyChargeOutcomes } from "./charge-notices";
import { brl, dateBr, parseSignedCents } from "./format";
import { useRenegotiate } from "./hooks";
import { InstallmentsEditor } from "./InstallmentsEditor";
import {
  emptyTitleForm,
  gapMessage,
  installmentLinesFrom,
  installmentsGapCents,
  planInstallments,
  reseedDays,
  type InstallmentLine,
  type TitleFormValues,
} from "./title-form.schema";

export interface RenegotiateTarget {
  installmentId: string;
  description: string;
  dueDate: string;
  openCents: number;
  partyId: string | null;
  direction: FinanceDirection;
}

export interface RenegotiateDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: readonly RenegotiateTarget[];
  onDone?: () => void;
}

/**
 * F3-I1 — "Renegociar": junta parcelas em aberto da MESMA pessoa em um acordo novo (juros ou desconto, novas
 * parcelas). As parcelas antigas ficam como "renegociadas" e deixam de contar; o servidor cancela as
 * cobranças delas. Exige poder aprovar. Valores em centavos inteiros; a soma das novas parcelas tem de bater.
 */
export function RenegotiateDialog({ open, onOpenChange, items, onDone }: RenegotiateDialogProps) {
  if (!open || items.length === 0) return null;
  return <RenegotiateBody open={open} onOpenChange={onOpenChange} items={items} {...(onDone ? { onDone } : {})} />;
}

const RENEGOTIATE_SEEDED_DAYS = ["firstDueDate"] as const;

function RenegotiateBody({ open, onOpenChange, items, onDone }: RenegotiateDialogProps) {
  const day = useBusinessDay();
  const today = day.today;
  const [values, setValues] = useState<TitleFormValues>(() => ({ ...emptyTitleForm(items[0]!.direction, { today, fineBp: 0, interestMonthlyBp: 0 }), installmentCount: "2" }));
  // FUSO-TELAS: o 1º vencimento nasce com o "hoje" da empresa: espera o fuso e segue a virada do dia.
  useSeedDays(day, setValues, RENEGOTIATE_SEEDED_DAYS);
  const [adjustment, setAdjustment] = useState("");
  const [reason, setReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keeper = useRef(createIdempotencyKeeper("renegociacao"));
  const renegotiate = useRenegotiate();

  const openCents = items.reduce((sum, item) => sum + item.openCents, 0);
  const adjustmentCents = parseSignedCents(adjustment);
  const newTotal = adjustmentCents === null ? null : openCents + adjustmentCents;
  const samePerson = items.every((item) => item.partyId === items[0]!.partyId && item.partyId !== null && item.direction === items[0]!.direction);
  const plan = useMemo(() => planInstallments(values, newTotal ?? 0), [values, newTotal]);
  const gap = values.customInstallments && newTotal !== null ? gapMessage(installmentsGapCents(newTotal, plan)) : null;

  const patch = (next: Partial<TitleFormValues>) => setValues((current) => ({ ...current, ...next }));
  const onLineChange = (key: string, next: Partial<InstallmentLine>) => setValues((current) => ({ ...current, installments: current.installments.map((line) => (line.key === key ? { ...line, ...next } : line)) }));

  const confirm = async () => {
    if (busyRef.current) return;
    setProblem(null);
    // FUSO-TELAS: o dia que vale é o do relógio da empresa neste instante (tela aberta desde ontem).
    const submitted = reseedDays(values, day.today, day.todayNow(), RENEGOTIATE_SEEDED_DAYS);
    if (submitted !== values) setValues(submitted);
    const finalPlan = submitted === values ? plan : planInstallments(submitted, newTotal ?? 0);
    const found: Record<string, string> = {};
    if (!samePerson) found.items = "Só dá para renegociar parcelas da mesma pessoa e do mesmo tipo (todas a receber ou todas a pagar).";
    if (adjustmentCents === null) found.adjustment = "Use um valor em reais, como 25,00 ou -10,00.";
    if (newTotal !== null && newTotal <= 0) found.adjustment = "O desconto não pode zerar nem passar do valor em aberto.";
    if (reason.trim().length < 3) found.reason = "Explique o motivo (pelo menos 3 letras).";
    if (finalPlan.length === 0 || finalPlan.some((item) => !/^\d{4}-\d{2}-\d{2}$/u.test(item.dueDate) || item.amountCents <= 0)) found.installments = "Confira o número de parcelas e o 1º vencimento.";
    else {
      // FIX-F6-W6: confere o plano que VAI ser enviado; o dia ter virado não dispensa a soma das parcelas.
      const finalGap = submitted.customInstallments && newTotal !== null ? gapMessage(installmentsGapCents(newTotal, finalPlan)) : null;
      if (finalGap) found.installments = finalGap;
    }
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const installments = finalPlan.map(({ dueDate, amountCents }) => ({ dueDate, amountCents }));
      const body = { installmentIds: items.map((item) => item.installmentId), adjustmentCents: adjustmentCents!, reason: reason.trim(), installments };
      const result = await renegotiate.mutateAsync({ ...body, idempotencyKey: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      notifyChargeOutcomes(result.charges, "Renegociação feita. As parcelas antigas ficaram como renegociadas.");
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error, undefined, { idempotent: true }).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Renegociar</DialogTitle>
          <DialogDescription>
            As parcelas escolhidas viram um acordo novo. As antigas ficam como renegociadas e as cobranças delas são canceladas.
          </DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        {errors.items ? <p role="alert" className="text-sm font-medium text-danger">{errors.items}</p> : null}

        <ul aria-label="Parcelas que entram no acordo" className="divide-y divide-border rounded-md border border-border text-sm">
          {items.map((item) => (
            <li key={item.installmentId} className="flex justify-between gap-2 px-3 py-2">
              <span className="min-w-0 truncate">{item.description} · {dateBr(item.dueDate)}</span>
              <span className="shrink-0 tabular-nums">{brl(item.openCents)}</span>
            </li>
          ))}
        </ul>
        <p className="text-sm font-medium tabular-nums">{`Em aberto: ${brl(openCents)}`}</p>

        <div className="space-y-1">
          <Field label="Juros ou desconto (R$)">
            <Input value={adjustment} inputMode="decimal" placeholder="Ex.: 25,00 de juros ou -10,00 de desconto" disabled={busy} aria-invalid={errors.adjustment ? true : undefined} onChange={(event) => setAdjustment(event.target.value)} />
          </Field>
          <FieldError id="renegociar-ajuste-erro" message={errors.adjustment} />
          {newTotal !== null && newTotal > 0 ? <p className="text-sm font-semibold tabular-nums" aria-live="polite">{`Novo total: ${brl(newTotal)}`}</p> : null}
        </div>

        <InstallmentsEditor
          values={values}
          totalCents={newTotal ?? 0}
          plan={plan}
          errors={errors}
          disabled={busy}
          onChange={patch}
          onEditInstallments={() => patch({ customInstallments: true, installments: installmentLinesFrom(plan) })}
          onAutomatic={() => patch({ customInstallments: false, installments: [] })}
          onLineChange={onLineChange}
        />
        <BusinessDayNotice day={day} />
        <FieldError id="renegociar-parcelas-erro" message={errors.installments} />

        <div className="space-y-1">
          <Field label="Motivo">
            <Textarea value={reason} rows={2} maxLength={500} disabled={busy} aria-invalid={errors.reason ? true : undefined} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <FieldError id="renegociar-motivo-erro" message={errors.reason} />
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={busy || awaitingDay(day, values.firstDueDate)} onClick={() => void confirm()}>
            {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Renegociar
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
