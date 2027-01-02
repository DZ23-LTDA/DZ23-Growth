import { useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { draftSignature } from "@/features/drafts/useDraftForm";
import { awaitingDay, useBusinessDayField } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type CreateRecurrenceBody, type FinanceDirection, type FinancePaymentMethod, type RecurrenceEnd, type RecurrenceFrequency } from "./api";
import { FREQUENCY_LABELS, parseMoneyCents, PAYMENT_METHOD_LABELS } from "./format";
import { useCategories, useCostCenters, useCreateRecurrence } from "./hooks";
import { isValidIsoDate } from "../../../backend/shared/src/recurrence";

export interface RecurrenceFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type EndMode = RecurrenceEnd["mode"];

/**
 * F3-I1 — "Nova conta fixa": o valor, a categoria e a frequência. O servidor cria a conta de cada período sozinho
 * (com a antecedência padrão) e para quando a regra de término mandar. Para um valor que muda, lance a conta
 * comum; aqui o valor é o mesmo em todo período.
 */
export function RecurrenceForm({ open, onOpenChange }: RecurrenceFormProps) {
  if (!open) return null;
  return <RecurrenceFormBody open={open} onOpenChange={onOpenChange} />;
}

function RecurrenceFormBody({ open, onOpenChange }: RecurrenceFormProps) {
  const { can } = useAccess();
  const canReceive = can("finance_receivables", "create");
  const canPay = can("finance_payables", "create");
  const [direction, setDirection] = useState<FinanceDirection>(canPay ? "pagar" : "receber");
  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [costCenterId, setCostCenterId] = useState("");
  const [frequency, setFrequency] = useState<RecurrenceFrequency>("mensal");
  const startField = useBusinessDayField();
  const [endMode, setEndMode] = useState<EndMode>("sem_fim");
  const [endCount, setEndCount] = useState("12");
  const [endDate, setEndDate] = useState("");
  const [method, setMethod] = useState<FinancePaymentMethod | "">("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const keeper = useRef(createIdempotencyKeeper("conta-fixa"));
  const categories = useCategories();
  const costCenters = useCostCenters();
  const create = useCreateRecurrence();

  const wanted = direction === "receber" ? "receita" : "despesa";

  const submit = async () => {
    if (busyRef.current) return;
    setProblem(null);
    // FUSO-TELAS: sem escolha da pessoa, o 1º vencimento é o dia da empresa neste instante (tela aberta desde ontem).
    const startDate = startField.current();
    const found: Record<string, string> = {};
    const cents = parseMoneyCents(amount);
    if (!description.trim()) found.description = "Escreva a descrição.";
    if (cents === null || cents <= 0) found.amount = "Informe um valor maior que zero.";
    if (!categoryId) found.categoryId = "Escolha a categoria.";
    if (!isValidIsoDate(startDate)) found.startDate = "Informe o 1º vencimento.";
    if (endMode === "n_vezes" && !/^\d{1,3}$/u.test(endCount.trim())) found.endCount = "Informe quantas vezes (de 1 a 999).";
    if (endMode === "ate_data" && !isValidIsoDate(endDate)) found.endDate = "Informe a data final.";
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const end: RecurrenceEnd = endMode === "sem_fim" ? { mode: "sem_fim" } : endMode === "n_vezes" ? { mode: "n_vezes", count: Number(endCount) } : { mode: "ate_data", date: endDate };
    const body: Omit<CreateRecurrenceBody, "idempotencyKey"> = {
      direction,
      description: description.trim(),
      frequency,
      ...(frequency === "mensal" ? { dayOfMonth: Number(startDate.slice(8, 10)) } : {}),
      startDate,
      end,
      template: {
        allocations: [{ categoryId, ...(costCenterId ? { costCenterId } : {}), amountCents: cents! }],
        ...(method ? { paymentMethod: method } : {}),
      },
    };
    busyRef.current = true;
    setBusy(true);
    try {
      await create.mutateAsync({ ...body, idempotencyKey: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      toast.success("Conta fixa criada. O sistema lança a de cada período sozinho.");
      onOpenChange(false);
    } catch (error) {
      setProblem(financeErrorInfo(error, undefined, { idempotent: true }).message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancelar</Button>
      <Button type="button" disabled={busy || awaitingDay(startField.day, startField.value)} onClick={() => void submit()}>
        {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar conta fixa
      </Button>
    </>
  );

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Nova conta fixa" footer={footer}>
      <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">{problem}</p> : null}
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Tipo</legend>
          <div className="grid grid-cols-2 gap-2 sm:max-w-sm">
            {([["pagar", "A pagar", canPay], ["receber", "A receber", canReceive]] as const).map(([value, label, allowed]) => (
              <label key={value} className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:disabled]:opacity-50 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                <input type="radio" className="sr-only" name="conta-fixa-tipo" disabled={!allowed} checked={direction === value} onChange={() => { setDirection(value); setCategoryId(""); }} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="space-y-1">
          <Field label="Descrição"><Input value={description} maxLength={300} aria-invalid={errors.description ? true : undefined} onChange={(event) => setDescription(event.target.value)} /></Field>
          <FieldError id="fixa-desc-erro" message={errors.description} />
        </div>
        <div className="space-y-1">
          <Field label="Valor (R$)"><Input value={amount} inputMode="decimal" placeholder="0,00" aria-invalid={errors.amount ? true : undefined} onChange={(event) => setAmount(event.target.value)} /></Field>
          <FieldError id="fixa-valor-erro" message={errors.amount} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Field label="Categoria">
              <NativeSelect value={categoryId} aria-invalid={errors.categoryId ? true : undefined} onChange={(event) => setCategoryId(event.target.value)}>
                <option value="">Escolha…</option>
                {(categories.data ?? []).filter((item) => item.kind === wanted).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </NativeSelect>
            </Field>
            <FieldError id="fixa-cat-erro" message={errors.categoryId} />
          </div>
          <Field label="Centro de custo">
            <NativeSelect value={costCenterId} onChange={(event) => setCostCenterId(event.target.value)}>
              <option value="">Sem centro de custo</option>
              {(costCenters.data ?? []).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>
          </Field>
          <Field label="Repetir">
            <NativeSelect value={frequency} onChange={(event) => setFrequency(event.target.value as RecurrenceFrequency)}>
              {(Object.keys(FREQUENCY_LABELS) as RecurrenceFrequency[]).map((item) => <option key={item} value={item}>{FREQUENCY_LABELS[item]}</option>)}
            </NativeSelect>
          </Field>
          <div className="space-y-1">
            <Field label="1º vencimento"><Input type="date" value={startField.value} aria-invalid={errors.startDate ? true : undefined} onChange={(event) => startField.set(event.target.value)} /></Field>
          <BusinessDayNotice day={startField.day} />
            <FieldError id="fixa-data-erro" message={errors.startDate} />
          </div>
          <Field label="Terminar">
            <NativeSelect value={endMode} onChange={(event) => setEndMode(event.target.value as EndMode)}>
              <option value="sem_fim">Nunca (até eu encerrar)</option>
              <option value="n_vezes">Depois de N vezes</option>
              <option value="ate_data">Em uma data</option>
            </NativeSelect>
          </Field>
          {endMode === "n_vezes" ? (
            <div className="space-y-1">
              <Field label="Quantas vezes"><Input value={endCount} inputMode="numeric" aria-invalid={errors.endCount ? true : undefined} onChange={(event) => setEndCount(event.target.value)} /></Field>
              <FieldError id="fixa-vezes-erro" message={errors.endCount} />
            </div>
          ) : null}
          {endMode === "ate_data" ? (
            <div className="space-y-1">
              <Field label="Data final"><Input type="date" value={endDate} aria-invalid={errors.endDate ? true : undefined} onChange={(event) => setEndDate(event.target.value)} /></Field>
              <FieldError id="fixa-fim-erro" message={errors.endDate} />
            </div>
          ) : null}
          <Field label="Forma de pagamento">
            <NativeSelect value={method} onChange={(event) => setMethod(event.target.value as FinancePaymentMethod | "")}>
              <option value="">A definir</option>
              {(Object.keys(PAYMENT_METHOD_LABELS) as FinancePaymentMethod[]).map((item) => <option key={item} value={item}>{PAYMENT_METHOD_LABELS[item]}</option>)}
            </NativeSelect>
          </Field>
        </div>
      </form>
    </SidePanel>
  );
}
