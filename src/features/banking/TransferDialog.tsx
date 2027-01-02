import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { FieldError, FieldWarning, NativeSelect } from "@/features/catalog/fields";
import { awaitingDay, type BusinessDay } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { bankingErrorInfo, type BalanceRow, type BankAccount } from "./api";
import { formatCents, parseMoneyInput } from "./format";
import { useCreateTransfer } from "./hooks";

export interface TransferDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Contas ativas que a pessoa pode usar. */
  accounts: readonly BankAccount[];
  /** Saldo de hoje por conta (para mostrar o saldo e avisar quando fica negativo). */
  balances?: readonly BalanceRow[];
  /** "Hoje" da empresa (AAAA-MM-DD). */
  today: string;
  /** Dia da empresa ainda sem resposta: com a data vazia, transferir espera por ele. */
  day?: BusinessDay | undefined;
  /** Conta de origem já escolhida (vindo do cartão da conta). */
  fromAccountId?: string;
  onDone?: () => void;
}

const DEFAULT_DESCRIPTION = "Transferência entre contas";

/**
 * F3-I2 — transferência entre duas contas da empresa (atalho N T). O servidor grava a saída e a
 * entrada juntas e nunca a mesma conta nos dois lados; a tela barra antes. Saldo da origem aparece
 * ao escolher a conta, com aviso (sem bloquear) quando a transferência o deixa negativo.
 */
export function TransferDialog({ open, onOpenChange, accounts, balances = [], today, day, fromAccountId, onDone }: TransferDialogProps) {
  const baseId = useId().replace(/:/gu, "");
  const ids = { from: `${baseId}-origem`, to: `${baseId}-destino`, amount: `${baseId}-valor`, date: `${baseId}-data`, text: `${baseId}-descricao` };
  const [from, setFrom] = useState(fromAccountId ?? "");
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const seededDay = useRef(today);
  const [description, setDescription] = useState(DEFAULT_DESCRIPTION);
  const [errors, setErrors] = useState<Partial<Record<"from" | "to" | "amount" | "date" | "description", string>>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const submitting = useRef(false);
  const keeper = useRef(createIdempotencyKeeper("transferencia"));
  const transfer = useCreateTransfer();

  // Cada abertura começa do zero.
  useEffect(() => {
    if (!open) return;
    setFrom(fromAccountId ?? "");
    setTo("");
    setAmount("");
    setDate(today);
    seededDay.current = today;
    setDescription(DEFAULT_DESCRIPTION);
    setErrors({});
    setProblem(null);
    submitting.current = false;
    keeper.current.reset();
    // `today` só semeia a data na abertura; a virada do dia (efeito abaixo) não apaga o que a pessoa digitou.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, fromAccountId]);

  // FUSO-TELAS: a data que ainda é a sugerida segue o dia da empresa (fuso que chega depois, ou dia que vira com a tela aberta).
  useEffect(() => {
    setDate((current) => (current === seededDay.current ? today : current));
    seededDay.current = today;
  }, [today]);

  const sameAccount = from !== "" && from === to;
  const needsTwo = accounts.length < 2;
  const blocked = sameAccount || needsTwo;
  const blockedId = `${baseId}-bloqueio`;
  const blockedText = needsTwo ? "Para transferir, cadastre pelo menos duas contas." : sameAccount ? "Escolha contas diferentes." : null;

  const parsed = parseMoneyInput(amount, { positive: true });
  const fromBalance = balances.find((row) => row.bankAccountId === from)?.balanceCents;
  const goesNegative = "cents" in parsed && fromBalance !== undefined && parsed.cents > fromBalance;
  const nameOf = (id: string) => accounts.find((account) => account.id === id)?.name ?? "conta";

  const focus = (id: string) => document.getElementById(id)?.focus();

  const confirm = async () => {
    if (submitting.current || blocked) return;
    setProblem(null);
    const found: typeof errors = {};
    if (!from) found.from = "Escolha a conta de origem.";
    if (!to) found.to = "Escolha a conta de destino.";
    if ("error" in parsed) found.amount = parsed.error;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) found.date = "Informe a data.";
    if (description.trim() === "") found.description = "Digite uma descrição.";
    setErrors(found);
    const firstField = (["from", "to", "amount", "date", "description"] as const).find((key) => found[key]);
    if (firstField) return focus(ids[firstField === "description" ? "text" : firstField]);
    if (!("cents" in parsed)) return;

    const input = { fromAccountId: from, toAccountId: to, amountCents: parsed.cents, transferDate: date, description: description.trim() };
    submitting.current = true;
    try {
      const key = keeper.current.keyFor(JSON.stringify(input));
      await transfer.mutateAsync({ transfer: input, key });
      keeper.current.reset();
      toast.success(`Transferência feita: ${formatCents(parsed.cents)} de ${nameOf(from)} para ${nameOf(to)}.`);
      onDone?.();
      onOpenChange(false);
    } catch (error) {
      setProblem(bankingErrorInfo(error).message);
    } finally {
      submitting.current = false;
    }
  };

  const busy = transfer.isPending;
  const waitingDay = day !== undefined && awaitingDay(day, date);

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Transferir entre contas</DialogTitle>
          <DialogDescription>O dinheiro sai de uma conta e entra na outra no mesmo dia, sem mexer em receitas nem despesas.</DialogDescription>
        </DialogHeader>

        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void confirm();
          }}
        >
          {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}

          <div className="space-y-1">
            <Field label="Sai da conta" id={ids.from}>
              <NativeSelect id={ids.from} value={from} aria-invalid={errors.from ? true : undefined} aria-describedby={errors.from ? `${ids.from}-erro` : undefined} onChange={(event) => setFrom(event.target.value)}>
                <option value="">Escolha a conta</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
              </NativeSelect>
            </Field>
            {fromBalance !== undefined ? <p className="text-xs text-muted-foreground">Saldo hoje: {formatCents(fromBalance)}</p> : null}
            <FieldError id={`${ids.from}-erro`} message={errors.from} />
          </div>

          <div className="space-y-1">
            <Field label="Entra na conta" id={ids.to}>
              <NativeSelect id={ids.to} value={to} aria-invalid={errors.to ? true : undefined} aria-describedby={errors.to ? `${ids.to}-erro` : undefined} onChange={(event) => setTo(event.target.value)}>
                <option value="">Escolha a conta</option>
                {accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
              </NativeSelect>
            </Field>
            <FieldError id={`${ids.to}-erro`} message={errors.to} />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Field label="Valor" id={ids.amount}>
                <Input
                  id={ids.amount}
                  value={amount}
                  inputMode="decimal"
                  autoComplete="off"
                  placeholder="0,00"
                  aria-invalid={errors.amount ? true : undefined}
                  aria-describedby={errors.amount ? `${ids.amount}-erro` : undefined}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </Field>
              <FieldError id={`${ids.amount}-erro`} message={errors.amount} />
            </div>
            <div className="space-y-1">
              <Field label="Data" id={ids.date}>
                <Input
                  id={ids.date}
                  type="date"
                  value={date}
                  aria-invalid={errors.date ? true : undefined}
                  aria-describedby={errors.date ? `${ids.date}-erro` : undefined}
                  onChange={(event) => setDate(event.target.value)}
                />
              </Field>
              <FieldError id={`${ids.date}-erro`} message={errors.date} />
            </div>
          </div>

          <div className="space-y-1">
            <Field label="Descrição" id={ids.text}>
              <Input
                id={ids.text}
                value={description}
                maxLength={300}
                autoComplete="off"
                aria-invalid={errors.description ? true : undefined}
                aria-describedby={errors.description ? `${ids.text}-erro` : undefined}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <FieldError id={`${ids.text}-erro`} message={errors.description} />
          </div>

          {goesNegative ? <FieldWarning id={`${ids.amount}-aviso`}>A conta de origem vai ficar com saldo negativo.</FieldWarning> : null}
          {day ? <BusinessDayNotice day={day} /> : null}
          {blockedText ? <p id={blockedId} className="text-sm font-medium text-danger">{blockedText}</p> : null}

          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancelar</Button>
            <Button type="submit" disabled={busy || blocked || waitingDay} aria-describedby={blockedText ? blockedId : undefined}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Transferir
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
