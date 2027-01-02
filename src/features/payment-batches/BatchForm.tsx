import { Plus, Search, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useCompanyZone } from "@/contexts/company-zone";
import { awaitingDay, useBusinessDayField } from "@/hooks/useBusinessDay";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { MetricValue } from "@/components/ds/MetricValue";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RestrictedField, RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { useBankAccounts } from "@/features/finance/hooks";
import { InlineError } from "@/features/reconciliation/fields";
import { ApiError } from "@/lib/http/ApiError";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { financeErrorInfo, type BatchPaymentMethod, type PaymentBatchDetail } from "./api";
import { approvalsText, brl, dayBr, METHOD_LABEL, requiredApprovalsFor } from "./format";
import { useApprovalPolicies, useCreateBatch, useEditBatchItems, usePayables, useSubmitBatch } from "./hooks";
import { checkTarget } from "./target-check";

export type BatchFormMode = { kind: "new"; installmentIds?: readonly string[] } | { kind: "edit"; detail: PaymentBatchDetail };

export interface BatchFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: BatchFormMode;
  /** O lote já gravado no servidor; `submitted` diz se também foi mandado para aprovação. */
  onSaved: (detail: PaymentBatchDetail, info: { submitted: boolean }) => void;
}

interface Line {
  installmentId: string;
  description: string;
  partyName: string | null;
  dueDate: string | null;
  amountCents: number;
  method: BatchPaymentMethod;
  target: string;
}

const lower = (value: string) => value.toLowerCase();

export function BatchForm(props: BatchFormProps) {
  if (!props.open) return null;
  return <BatchFormBody {...props} />;
}

/** Erros por item que o servidor devolve em `details.items` (422), indexados pela parcela. */
function serverLineErrors(error: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!(error instanceof ApiError)) return out;
  const items = error.details?.items;
  if (!Array.isArray(items)) return out;
  for (const entry of items as Array<{ installmentId?: unknown; message?: unknown }>) {
    if (typeof entry?.installmentId === "string" && typeof entry.message === "string") out.set(lower(entry.installmentId), entry.message);
  }
  return out;
}

/**
 * F3-I6 — montar o lote (ou mudar os itens de um lote que ainda não foi enviado). Escolhe a conta de saída, a data, as
 * contas a pagar e, para cada uma, como pagar (linha digitável do boleto ou chave Pix), conferido na hora com as mesmas
 * funções do servidor. A chave de idempotência é a mesma enquanto a pessoa repete o mesmo pedido (clique duplo, rede que
 * caiu): nunca dois lotes. A alçada ("Precisa de 2 aprovações") sai do total.
 */
function BatchFormBody({ onOpenChange, mode, onSaved }: BatchFormProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const editing = mode.kind === "edit" ? mode.detail : null;
  const accounts = useBankAccounts();
  const policies = useApprovalPolicies(can("payment_batches", "create"));
  const createMutation = useCreateBatch();
  const editMutation = useEditBatchItems();
  const submitMutation = useSubmitBatch();
  const keeper = useRef(createIdempotencyKeeper("lote"));
  const busyRef = useRef(false);
  const seeded = useRef(editing !== null);
  const fieldRefs = useRef(new Map<string, HTMLInputElement | null>());

  // FUSO-TELAS: a data do pagamento de um lote novo nasce com o dia da EMPRESA e segue a virada do dia; lote em edição mantém a dele.
  const dayField = useBusinessDayField();
  const today = dayField.day.today;
  const [bankAccountId, setBankAccountId] = useState(editing?.batch.bankAccountId ?? "");
  const [chosenDate, setChosenDate] = useState<string | null>(editing?.batch.scheduledFor ?? null);
  const scheduledFor = chosenDate ?? dayField.value;
  const setScheduledFor = (value: string) => { if (editing) setChosenDate(value); else dayField.set(value); };
  const [description, setDescription] = useState(editing?.batch.description ?? "");
  const [lines, setLines] = useState<Line[]>(() => editing?.items.map((item) => ({
    installmentId: item.installmentId, description: item.description ?? `Parcela ${item.installmentNumber ?? item.line}`, partyName: null, dueDate: item.dueDate,
    amountCents: item.amountCents, method: item.method, target: item.target,
  })) ?? []);
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [showErrors, setShowErrors] = useState(false);
  const [serverErrors, setServerErrors] = useState<Map<string, string>>(new Map());
  const [problem, setProblem] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState("");
  /** Lote que já nasceu como rascunho neste formulário: nova tentativa mexe nele, nunca cria um segundo. */
  const [draft, setDraft] = useState<{ id: string; fingerprint: string; detail: PaymentBatchDetail } | null>(null);

  const payables = usePayables(search);
  const preselect = mode.kind === "new" ? mode.installmentIds : undefined;
  const wanted = useMemo(() => (preselect ?? []).map(lower), [preselect]);
  const baseList = usePayables("", wanted.length > 0 && !seeded.current);

  // Contas que vieram escolhidas da lista de contas a pagar (?parcelas=…): entram quando a lista chega.
  useEffect(() => {
    if (seeded.current || wanted.length === 0 || !baseList.data) return;
    seeded.current = true;
    const found = wanted.map((id) => baseList.data.find((item) => lower(item.installmentId) === id)).filter((item) => item !== undefined);
    setNotFound(wanted.length - found.length);
    setLines(found.map((item) => ({
      installmentId: item.installmentId, description: item.description, partyName: item.partyName, dueDate: item.dueDate, amountCents: item.openCents, method: "boleto", target: "",
    })));
  }, [wanted, baseList.data]);

  // Conta de saída padrão (a marcada como padrão, senão a primeira ativa).
  const accountOptions = useMemo(() => (accounts.data ?? []).filter((account) => account.active), [accounts.data]);
  useEffect(() => {
    if (bankAccountId || accountOptions.length === 0) return;
    setBankAccountId((accountOptions.find((account) => account.isDefault) ?? accountOptions[0])!.id);
  }, [accountOptions, bankAccountId]);

  const totalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  const required = policies.data ? requiredApprovalsFor(totalCents, policies.data) : null;
  const alreadyApproved = editing !== null && editing.approvalsCount > 0;
  const originalDate = editing?.batch.scheduledFor ?? null;

  const lineError = (line: Line): string | null => {
    const server = serverErrors.get(lower(line.installmentId));
    if (server) return server;
    if (!showErrors && !touched.has(line.installmentId)) return null;
    return checkTarget({ method: line.method, target: line.target, amountCents: line.amountCents, payOn: scheduledFor });
  };

  const patchLine = (installmentId: string, patch: Partial<Line>) => {
    setLines((current) => current.map((line) => (line.installmentId === installmentId ? { ...line, ...patch } : line)));
    setServerErrors((current) => {
      if (!current.has(lower(installmentId))) return current;
      const next = new Map(current);
      next.delete(lower(installmentId));
      return next;
    });
  };

  const addLine = (item: { installmentId: string; description: string; partyName: string | null; dueDate: string; openCents: number }) => {
    setLines((current) => (current.some((line) => line.installmentId === item.installmentId) ? current : [...current, {
      installmentId: item.installmentId, description: item.description, partyName: item.partyName, dueDate: item.dueDate, amountCents: item.openCents, method: "boleto", target: "",
    }]));
    setProblem(null);
  };

  const removeLine = (installmentId: string) => setLines((current) => current.filter((line) => line.installmentId !== installmentId));

  const choices = (payables.data ?? []).filter((item) => !lines.some((line) => line.installmentId === item.installmentId)).slice(0, 8);

  const save = async (submit: boolean) => {
    if (busyRef.current) return;
    setShowErrors(true);
    setProblem(null);
    if (lines.length === 0) { setProblem("Adicione pelo menos uma conta a pagar ao lote."); return; }
    if (!bankAccountId) { setProblem(can("bank_accounts") ? "Escolha a conta de saída." : "O seu perfil não vê as contas bancárias, e o lote precisa da conta de saída. Peça acesso a quem administra a empresa."); return; }
    // O dia que vale é o do relógio da empresa neste instante (tela aberta desde ontem).
    const payOn = editing ? scheduledFor : dayField.current();
    const todayNow = dayField.day.todayNow();
    if (!payOn) { setProblem("Escolha a data do pagamento."); return; }
    if (payOn < todayNow && payOn !== originalDate) { setProblem("A data do pagamento não pode ser antes de hoje."); return; }
    const invalid = lines.filter((line) => lineError(line) !== null || checkTarget({ method: line.method, target: line.target, amountCents: line.amountCents, payOn }) !== null);
    if (invalid.length > 0) {
      setProblem(`Corrija ${invalid.length} ${invalid.length === 1 ? "item" : "itens"} antes de seguir.`);
      fieldRefs.current.get(invalid[0]!.installmentId)?.focus();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    const items = lines.map((line) => ({ installmentId: line.installmentId, method: line.method, target: line.target.trim() }));
    let saved: PaymentBatchDetail | null = null;
    try {
      const linesPrint = JSON.stringify({ scheduledFor: payOn, items });
      if (editing) {
        saved = await editMutation.mutateAsync({ id: editing.batch.id, items, scheduledFor: payOn });
      } else if (draft && draft.fingerprint === linesPrint) {
        // O rascunho já está gravado com estas mesmas linhas: só falta (de novo) mandar para aprovação.
        saved = draft.detail;
      } else if (draft) {
        // Mudou as linhas depois do rascunho: altera os itens do mesmo lote em vez de criar outro.
        saved = await editMutation.mutateAsync({ id: draft.id, items, scheduledFor: payOn });
        setDraft({ id: draft.id, fingerprint: linesPrint, detail: saved });
      } else {
        const fingerprint = JSON.stringify({ bankAccountId, scheduledFor: payOn, description, items });
        saved = await createMutation.mutateAsync({ bankAccountId, scheduledFor: payOn, ...(description.trim() ? { description: description.trim() } : {}), items, idempotencyKey: keeper.current.keyFor(fingerprint) });
        setDraft({ id: saved.batch.id, fingerprint: linesPrint, detail: saved });
      }
      if (submit) saved = await submitMutation.mutateAsync(saved.batch.id);
      keeper.current.reset();
      onSaved(saved, { submitted: submit });
    } catch (error) {
      const found = serverLineErrors(error);
      if (found.size > 0) setServerErrors(found);
      const info = financeErrorInfo(error, undefined, { idempotent: !editing });
      setProblem(saved && submit ? `O lote foi salvo como rascunho; tente mandar de novo. ${info.message}` : info.message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const title = editing ? `Mudar os itens do lote nº ${editing.batch.number}` : "Novo lote de pagamento";

  return (
    <SidePanel
      open
      onOpenChange={(next) => { if (!busy) onOpenChange(next); }}
      title={title}
      footer={
        <>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>Cancelar</Button>
          {editing ? (
            <Button type="button" disabled={busy || awaitingDay(dayField.day, scheduledFor)} aria-busy={busy} onClick={() => void save(false)}>{busy ? "Salvando…" : "Salvar mudanças"}</Button>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={busy || awaitingDay(dayField.day, scheduledFor)} onClick={() => void save(false)}>{busy ? "Salvando…" : "Salvar rascunho"}</Button>
              <Button type="button" disabled={busy || awaitingDay(dayField.day, scheduledFor)} aria-busy={busy} onClick={() => void save(true)}>Salvar e enviar para aprovação</Button>
            </>
          )}
        </>
      }
    >
      <div className="space-y-5">
        {alreadyApproved ? (
          <p role="status" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            Mudar os itens apaga as aprovações já dadas: o lote volta para aguardar aprovação e quem mexeu não aprova esta versão.
          </p>
        ) : null}
        <InlineError>{problem}</InlineError>
        {notFound > 0 ? (
          <p role="status" className="text-sm text-muted-foreground">
            {notFound === 1 ? "1 conta escolhida não está mais em aberto (ou saiu da lista)." : `${notFound} contas escolhidas não estão mais em aberto (ou saíram da lista).`}
          </p>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          {can("bank_accounts") ? <Field label="Conta de saída">
            <NativeSelect value={bankAccountId} disabled={editing !== null || draft !== null || busy} onChange={(event) => setBankAccountId(event.target.value)}>
              {accountOptions.length === 0 ? <option value="">{accounts.isPending ? "Carregando contas…" : "Nenhuma conta ativa"}</option> : null}
              {accountOptions.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
            </NativeSelect>
          </Field> : <RestrictedField label="Conta de saída" what="você não vê as contas bancárias, e o lote precisa da conta de onde o dinheiro sai" />}
          <Field label="Data do pagamento">
            <Input type="date" value={scheduledFor} min={today || undefined} disabled={busy} onChange={(event) => setScheduledFor(event.target.value)} />
          </Field>
          {editing ? null : <BusinessDayNotice day={dayField.day} />}
        </div>
        {editing ? null : (
          <Field label="Descrição (opcional)">
            <Textarea rows={2} maxLength={250} value={description} disabled={draft !== null || busy} onChange={(event) => setDescription(event.target.value)} />
          </Field>
        )}

        <section aria-label="Contas a pagar no lote" className="space-y-3">
          <h3 className="text-sm font-semibold">Contas a pagar no lote</h3>
          {lines.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma conta ainda. Busque abaixo e adicione.</p> : null}
          {lines.map((line) => {
            const error = lineError(line);
            const errorId = `erro-${line.installmentId}`;
            const isBoleto = line.method === "boleto";
            return (
              <fieldset key={line.installmentId} className="space-y-3 rounded-lg border border-border p-3">
                <legend className="px-1 text-sm font-medium">{line.description}</legend>
                <div className="flex items-start justify-between gap-2">
                  <p className="min-w-0 break-words text-sm text-muted-foreground">
                    {[line.partyName, line.dueDate ? `vence em ${dayBr(line.dueDate, companyZone)}` : null, brl(line.amountCents)].filter(Boolean).join(" · ")}
                  </p>
                  <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`Tirar do lote: ${line.description}`} onClick={() => removeLine(line.installmentId)}>
                    <Trash2 aria-hidden="true" />
                    Tirar
                  </Button>
                </div>
                <Field label="Como pagar">
                  <NativeSelect value={line.method} disabled={busy} onChange={(event) => patchLine(line.installmentId, { method: event.target.value as BatchPaymentMethod, target: "" })}>
                    <option value="boleto">{`${METHOD_LABEL.boleto} (linha digitável)`}</option>
                    <option value="pix_chave">{METHOD_LABEL.pix_chave}</option>
                  </NativeSelect>
                </Field>
                <Field label={isBoleto ? "Linha digitável do boleto" : "Chave Pix do fornecedor"}>
                  <Input
                    ref={(node) => { fieldRefs.current.set(line.installmentId, node); }}
                    value={line.target}
                    disabled={busy}
                    inputMode={isBoleto ? "numeric" : "text"}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={isBoleto ? "47 ou 48 números do boleto" : "CPF, CNPJ, e-mail, celular ou chave aleatória"}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? errorId : undefined}
                    onChange={(event) => patchLine(line.installmentId, { target: event.target.value })}
                    onBlur={() => setTouched((current) => new Set(current).add(line.installmentId))}
                  />
                </Field>
                <FieldError id={errorId} message={error ?? undefined} />
              </fieldset>
            );
          })}
        </section>

        <section aria-label="Total do lote" className="space-y-2 rounded-lg bg-muted/50 p-3">
          <p className="text-sm text-muted-foreground">Total do lote</p>
          <MetricValue status={lines.length === 0 ? "zero" : "ok"} value={totalCents / 100} format="brl" source="soma das contas a pagar do lote" />
          <p className="text-sm font-medium">
            {required !== null
              ? approvalsText(required)
              : policies.isError || !can("finance_setup", "view")
                ? "O número de aprovações aparece quando você enviar para aprovação."
                : null}
          </p>
        </section>

        <section aria-label="Adicionar contas a pagar" className="space-y-2">
          <h3 className="text-sm font-semibold">Contas a pagar em aberto</h3>
          {can("finance_payables") ? <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden="true" />
            <Input type="search" aria-label="Buscar conta a pagar" placeholder="Fornecedor ou descrição" value={search} className="pl-8" onChange={(event) => setSearch(event.target.value)} />
          </div> : <RestrictedNote what="você não vê as contas a pagar, então não dá para adicionar contas ao lote" />}
          {payables.isLoading ? <p className="text-sm text-muted-foreground">Buscando…</p> : null}
          {payables.isError ? <p className="text-sm text-danger">Não foi possível buscar as contas a pagar.</p> : null}
          {payables.data && choices.length === 0 ? <p className="text-sm text-muted-foreground">{search.trim() ? "Nenhuma conta em aberto com essa busca." : "Não há outras contas a pagar em aberto."}</p> : null}
          <ul className="space-y-2">
            {choices.map((item) => (
              <li key={item.installmentId} className="flex items-center justify-between gap-2 rounded-lg border border-border p-2 text-sm">
                <span className="min-w-0">
                  <span className="block break-words font-medium">{item.description}</span>
                  <span className="block break-words text-muted-foreground">{[item.partyName, `vence em ${dayBr(item.dueDate, companyZone)}`, brl(item.openCents)].filter(Boolean).join(" · ")}</span>
                </span>
                <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={`Adicionar ${item.description}`} onClick={() => addLine(item)}>
                  <Plus aria-hidden="true" />
                  Adicionar
                </Button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </SidePanel>
  );
}
