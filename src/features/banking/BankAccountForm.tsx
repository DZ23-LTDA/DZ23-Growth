import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";

import { DiscardChangesDialog } from "@/components/ds/DiscardChangesDialog";
import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { awaitingDay, type BusinessDay } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { bankingErrorInfo, type BankAccount, type BankAccountCreateBody, type BankAccountPatchBody } from "./api";
import { BankPicker } from "./BankPicker";
import { useCreateBankAccount, useUpdateBankAccount } from "./hooks";
import {
  ACCOUNT_KIND_LABELS,
  BANK_ACCOUNT_KINDS,
  centsToInput,
  kindHasBankData,
  parseMoneyInput,
  type BankAccountKind,
} from "./format";

export interface BankAccountFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Conta a editar; `null` = nova. */
  account: BankAccount | null;
  /** "Hoje" da empresa (AAAA-MM-DD): data de abertura padrão da conta nova. */
  today: string;
  /** Dia da empresa ainda sem resposta: com a data vazia, salvar espera por ele. */
  day?: BusinessDay | undefined;
  onSaved?: (account: BankAccount) => void;
}

interface Values {
  name: string;
  kind: BankAccountKind;
  bankCode: string;
  branch: string;
  accountNumber: string;
  openingBalance: string;
  openingDate: string;
  isDefault: boolean;
}

type Errors = Partial<Record<"name" | "openingBalance" | "openingDate", string>>;

function initialValues(account: BankAccount | null, today: string): Values {
  return {
    name: account?.name ?? "",
    kind: account?.kind ?? "corrente",
    bankCode: account?.bankCode ?? "",
    branch: account?.branch ?? "",
    accountNumber: account?.accountNumber ?? "",
    openingBalance: centsToInput(account?.openingBalanceCents ?? 0),
    openingDate: account?.openingDate ?? today,
    isDefault: account?.isDefault ?? false,
  };
}

const orNull = (text: string): string | null => (text.trim() === "" ? null : text.trim());

/**
 * Leitura do que foi digitado → corpo do servidor. Conta nova leva tudo; edição leva só o que mudou
 * (o servidor recusa corpo vazio e confere a abertura só quando ela muda).
 */
function toBody(values: Values, openingBalanceCents: number, original: BankAccount | null): BankAccountCreateBody | BankAccountPatchBody {
  const bankData = kindHasBankData(values.kind);
  const next = {
    name: values.name.trim(),
    kind: values.kind,
    bankCode: bankData ? orNull(values.bankCode) : null,
    branch: bankData ? orNull(values.branch) : null,
    accountNumber: bankData ? orNull(values.accountNumber) : null,
    openingBalanceCents,
    openingDate: values.openingDate,
    isDefault: values.isDefault,
  };
  if (!original) {
    const body: BankAccountCreateBody = { name: next.name, kind: next.kind, openingBalanceCents, openingDate: next.openingDate, isDefault: next.isDefault };
    if (next.bankCode) body.bankCode = next.bankCode;
    if (next.branch) body.branch = next.branch;
    if (next.accountNumber) body.accountNumber = next.accountNumber;
    return body;
  }
  const patch: BankAccountPatchBody = {};
  if (next.name !== original.name) patch.name = next.name;
  if (next.kind !== original.kind) patch.kind = next.kind;
  if (next.bankCode !== original.bankCode) patch.bankCode = next.bankCode;
  if (next.branch !== original.branch) patch.branch = next.branch;
  if (next.accountNumber !== original.accountNumber) patch.accountNumber = next.accountNumber;
  if (next.openingBalanceCents !== original.openingBalanceCents) patch.openingBalanceCents = next.openingBalanceCents;
  if (next.openingDate !== original.openingDate) patch.openingDate = next.openingDate;
  if (next.isDefault !== original.isDefault) patch.isDefault = next.isDefault;
  return patch;
}

/**
 * F3-I2 — conta nova ou edição, num painel lateral: nome, tipo, banco (com busca por nome), agência,
 * número, saldo inicial e data de abertura. A abertura não passa do primeiro lançamento: o servidor
 * recusa (`BANK_ACCOUNT_OPENING_AFTER_ENTRIES`) e a tela diz até que dia dá.
 */
export function BankAccountForm({ open, onOpenChange, account, today, day, onSaved }: BankAccountFormProps) {
  const baseId = useId().replace(/:/gu, "");
  const ids = {
    name: `${baseId}-nome`, kind: `${baseId}-tipo`, bank: `${baseId}-banco`, branch: `${baseId}-agencia`, number: `${baseId}-numero`,
    balance: `${baseId}-saldo`, date: `${baseId}-abertura`, main: `${baseId}-principal`,
  };
  const initial = useMemo(() => initialValues(account, today), [account, today]);
  const [values, setValues] = useState<Values>(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const submitting = useRef(false);
  const keeper = useRef(createIdempotencyKeeper("conta-bancaria"));
  const create = useCreateBankAccount();
  const update = useUpdateBankAccount();
  const busy = create.isPending || update.isPending;

  // Cada abertura (ou outra conta) começa do zero. A data de hoje chegar depois (saldos carregaram) não apaga o que
  // já foi digitado: só a conta nova ainda intocada ganha a data certa.
  const startedWith = useRef(initial);
  useEffect(() => {
    if (!open) return;
    startedWith.current = initial;
    setValues(initial);
    setErrors({});
    setProblem(null);
    setConfirmDiscard(false);
    submitting.current = false;
    keeper.current.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reinicia só ao abrir ou trocar de conta; `initial` muda com `today`
  }, [open, account?.id]);

  useEffect(() => {
    if (!open || account || initial.openingDate === startedWith.current.openingDate) return;
    setValues((current) => (current.openingDate === startedWith.current.openingDate ? { ...current, openingDate: initial.openingDate } : current));
    startedWith.current = initial;
  }, [open, account, initial]);

  const dirty = JSON.stringify(values) !== JSON.stringify(initial);
  const set = <K extends keyof Values>(key: K, value: Values[K]) => setValues((current) => ({ ...current, [key]: value }));
  const requestClose = () => {
    if (busy) return;
    if (dirty) setConfirmDiscard(true);
    else onOpenChange(false);
  };

  const focus = (id: string) => document.getElementById(id)?.focus();

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current) return;
    setProblem(null);
    const found: Errors = {};
    if (values.name.trim() === "") found.name = "Digite o nome da conta.";
    const money = parseMoneyInput(values.openingBalance, { allowNegative: true, allowEmpty: true });
    if ("error" in money) found.openingBalance = money.error;
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(values.openingDate)) found.openingDate = "Informe a data de abertura.";
    setErrors(found);
    if (found.name) return focus(ids.name);
    if (found.openingBalance) return focus(ids.balance);
    if (found.openingDate) return focus(ids.date);
    if (!("cents" in money)) return;

    const body = toBody(values, money.cents, account);
    submitting.current = true;
    try {
      let saved: BankAccount;
      if (account) {
        if (Object.keys(body).length === 0) {
          onOpenChange(false);
          return;
        }
        saved = await update.mutateAsync({ id: account.id, patch: body as BankAccountPatchBody });
      } else {
        const key = keeper.current.keyFor(JSON.stringify(body));
        saved = await create.mutateAsync({ body: body as BankAccountCreateBody, key });
        keeper.current.reset();
      }
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      const info = bankingErrorInfo(error);
      if (info.field === "openingDate") {
        setErrors({ openingDate: info.message });
        focus(ids.date);
      } else {
        setProblem(info.message);
      }
    } finally {
      submitting.current = false;
    }
  };

  const bankData = kindHasBankData(values.kind);
  const title = account ? "Editar conta" : "Nova conta";
  const waitingDay = day !== undefined && awaitingDay(day, values.openingDate);

  return (
    <>
      <SidePanel
        open={open}
        onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())}
        title={title}
        initialFocusId={ids.name}
        footer={(
          <>
            <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>Cancelar</Button>
            <Button type="submit" form={`${baseId}-form`} disabled={busy || waitingDay}>
              {busy ? <Loader2 className="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
              Salvar conta
            </Button>
          </>
        )}
      >
        <form id={`${baseId}-form`} noValidate className="space-y-4" onSubmit={(event) => void submit(event)}>
          {problem ? (
            <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p>
          ) : null}

          <div className="space-y-1">
            <Field label="Nome da conta" id={ids.name}>
              <Input
                id={ids.name}
                value={values.name}
                maxLength={120}
                autoComplete="off"
                aria-invalid={errors.name ? true : undefined}
                aria-describedby={errors.name ? `${ids.name}-erro` : undefined}
                onChange={(event) => set("name", event.target.value)}
              />
            </Field>
            <FieldError id={`${ids.name}-erro`} message={errors.name} />
          </div>

          <Field label="Tipo de conta" id={ids.kind}>
            <NativeSelect id={ids.kind} value={values.kind} onChange={(event) => set("kind", event.target.value as BankAccountKind)}>
              {BANK_ACCOUNT_KINDS.map((kind) => <option key={kind} value={kind}>{ACCOUNT_KIND_LABELS[kind]}</option>)}
            </NativeSelect>
          </Field>

          {bankData ? (
            <>
              <div className="space-y-1.5">
                <Label htmlFor={ids.bank}>Banco</Label>
                <BankPicker id={ids.bank} value={values.bankCode} onChange={(code) => set("bankCode", code)} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Agência" id={ids.branch}>
                  <Input id={ids.branch} value={values.branch} maxLength={20} inputMode="numeric" autoComplete="off" onChange={(event) => set("branch", event.target.value)} />
                </Field>
                <Field label="Número da conta" id={ids.number}>
                  <Input id={ids.number} value={values.accountNumber} maxLength={30} autoComplete="off" onChange={(event) => set("accountNumber", event.target.value)} />
                </Field>
              </div>
            </>
          ) : null}

          <div className="space-y-1">
            <Field label="Saldo inicial" id={ids.balance}>
              <Input
                id={ids.balance}
                value={values.openingBalance}
                inputMode="decimal"
                autoComplete="off"
                aria-invalid={errors.openingBalance ? true : undefined}
                aria-describedby={`${ids.balance}-ajuda${errors.openingBalance ? ` ${ids.balance}-erro` : ""}`}
                onChange={(event) => set("openingBalance", event.target.value)}
              />
            </Field>
            <p id={`${ids.balance}-ajuda`} className="text-xs text-muted-foreground">
              Quanto havia na conta na data de abertura. Use sinal de menos se ela estava no vermelho.
            </p>
            <FieldError id={`${ids.balance}-erro`} message={errors.openingBalance} />
          </div>

          <div className="space-y-1">
            <Field label="Data de abertura" id={ids.date}>
              <Input
                id={ids.date}
                type="date"
                value={values.openingDate}
                aria-invalid={errors.openingDate ? true : undefined}
                aria-describedby={`${ids.date}-ajuda${errors.openingDate ? ` ${ids.date}-erro` : ""}`}
                onChange={(event) => set("openingDate", event.target.value)}
              />
            </Field>
            <p id={`${ids.date}-ajuda`} className="text-xs text-muted-foreground">
              O saldo inicial vale a partir deste dia. Não pode ser depois do primeiro lançamento da conta.
            </p>
            <FieldError id={`${ids.date}-erro`} message={errors.openingDate} />
          </div>

          <div className="flex items-center gap-2">
            <input
              id={ids.main}
              type="checkbox"
              className="size-4 accent-primary"
              checked={values.isDefault}
              onChange={(event) => set("isDefault", event.target.checked)}
            />
            <Label htmlFor={ids.main}>Conta principal</Label>
          </div>
          {day ? <BusinessDayNotice day={day} /> : null}
        </form>
      </SidePanel>
      <DiscardChangesDialog
        open={confirmDiscard}
        onKeepEditing={() => setConfirmDiscard(false)}
        onDiscard={() => {
          setConfirmDiscard(false);
          onOpenChange(false);
        }}
      />
    </>
  );
}
