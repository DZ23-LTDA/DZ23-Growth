import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { Link } from "react-router";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { Field } from "@/components/ds/Field";
import { FormSection } from "@/components/ds/FormSection";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RESTRICTED } from "@/features/access/restricted-text";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftDayChoice } from "@/features/drafts/DraftDayChoice";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftDay, type DraftDayField } from "@/features/drafts/useDraftDay";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { SearchPicker } from "@/features/sales/SearchPicker";
import { awaitingDay, useBusinessDay, useSeedDays } from "@/hooks/useBusinessDay";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { MAX_CONSUMER_FINE_BP } from "../../../backend/shared/src/finance";

import { cloneDocument, financeErrorInfo, uploadAttachment, type FinanceDirection, type FinancePaymentMethod, type TitleDetailData } from "./api";
import { AllocationEditor } from "./AllocationEditor";
import { AttachmentsField } from "./AttachmentsField";
import { ChargeTermsFields } from "./ChargeTermsFields";
import { bpToInput, brl, originHref, originSeal, parseMoneyCents, PAYMENT_METHOD_LABELS, percentToBp } from "./format";
import {
  useBankAccounts,
  useCategories,
  useCategorySuggestion,
  useCostCenters,
  useCreateDocument,
  useFinanceSettings,
  partyResource,
  partyResultsHook,
  useTitleParty,
  useUpdateDocument,
} from "./hooks";
import { InstallmentsEditor } from "./InstallmentsEditor";
import {
  canEditStructure,
  CONSUMER_FINE_MESSAGE,
  emptyTitleForm,
  formFromDetail,
  formFromDraft,
  installmentLinesFrom,
  planInstallments,
  reseedDays,
  TITLE_SEEDED_DAYS,
  toCreateBody,
  toPatchBody,
  validateTitleForm,
  type InstallmentLine,
  type TitleFormValues,
} from "./title-form.schema";

/** As datas que o título sugere (o dia de hoje), com o nome da tela (P-F6-05). Parcelas editadas uma a uma são escolha da pessoa. */
const DRAFT_DAY_FIELDS: ReadonlyArray<DraftDayField<TitleFormValues>> = [
  { label: "Competência", read: (values) => values.competenceDate },
  { label: "primeiro vencimento", read: (values) => (values.customInstallments ? "" : values.firstDueDate) },
  { label: "data do pagamento", read: (values) => (values.paidNow ? values.paidOn : "") },
];

export interface TitleFormProps {
  direction: FinanceDirection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Título já salvo: abre a edição (só o que o título deixa mudar). */
  editing?: TitleDetailData | null;
  onSaved?: (detail: TitleDetailData) => void;
}

/**
 * F3-I1 — conta a receber / a pagar em um painel lateral (padrão F2-G): pessoa, descrição, competência, valor,
 * categoria e centro (ou rateio por valor/%), parcelas (N com intervalo ou uma a uma, soma conferida ao
 * centavo), multa/juros/desconto com o padrão da empresa, conta prevista, forma de pagamento (as 22), "Já está
 * pago", anexos e "Salvar e criar outro igual" (usa `/clone`). Rascunho automático e idempotência por tentativa.
 */
export function TitleForm(props: TitleFormProps) {
  const [session, setSession] = useState(0);
  const { open, direction, editing } = props;
  if (!open) return null;
  return <TitleFormBody key={`${direction}-${editing?.document.id ?? "novo"}-${session}`} {...props} onRestart={() => setSession((value) => value + 1)} />;
}

function TitleFormBody({ direction, open, onOpenChange, editing, onSaved, onRestart }: TitleFormProps & { onRestart: () => void }) {
  const baseId = useId();
  const formId = `titulo-${baseId.replace(/\W/gu, "")}`;
  const { can } = useAccess();
  const resource = direction === "receber" ? "finance_receivables" : "finance_payables";
  const settings = useFinanceSettings();
  const day = useBusinessDay();
  const today = day.today;
  const editingId = editing?.document.id ?? null;
  const partyQuery = useTitleParty(editing?.document.partyId ?? null);

  const initial = useMemo(() => {
    const fineBp = settings.data?.defaultFineBp ?? 200;
    const interestMonthlyBp = settings.data?.defaultInterestMonthlyBp ?? 100;
    return editing ? formFromDetail(editing, { today }) : emptyTitleForm(direction, { today, fineBp, interestMonthlyBp });
    // O padrão da empresa é lido uma vez, na abertura (o rascunho guarda o que a pessoa mudou depois).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const form = useDraftForm<TitleFormValues>({
    formKey: editing ? `financeiro:editar:${editingId}:${editing.document.updatedAt}` : `financeiro:novo:${direction}`,
    initial,
    sensitiveFields: ["notes"],
    ...(editing ? {} : { day }),
  });
  const draftDay = useDraftDay(form, day, DRAFT_DAY_FIELDS, reseedDays);
  const { values, setValues } = form;
  // FUSO-TELAS: as datas que nascem com "hoje" esperam o fuso da empresa e seguem a virada do dia (edição não troca data gravada).
  // Formulário ainda limpo: o dia semeado vira o ponto de partida (fechar sem mexer não pergunta "Descartar edições?").
  const dirtyRef = useRef(form.isDirty);
  dirtyRef.current = form.isDirty;
  const { rebase: rebaseDraft } = form;
  const seedValues = useCallback<Dispatch<SetStateAction<TitleFormValues>>>((action) => {
    const clean = !dirtyRef.current;
    setValues(action);
    if (clean) rebaseDraft();
  }, [setValues, rebaseDraft]);
  useSeedDays(day, seedValues, TITLE_SEEDED_DAYS, { enabled: !editing });
  const waitingDay = !editing && (awaitingDay(day, values.competenceDate) || awaitingDay(day, values.firstDueDate));

  // Cache frio: o formulário abriu com 2% de multa e 1% de juros ao mês (padrão de fábrica). Quando o padrão da
  // empresa chega, troca só o que a pessoa ainda não mexeu.
  const settingsSeeded = useRef(Boolean(settings.data));
  useEffect(() => {
    if (editing || settingsSeeded.current || !settings.data) return;
    settingsSeeded.current = true;
    const { defaultFineBp, defaultInterestMonthlyBp } = settings.data;
    seedValues((current) => ({
      ...current,
      fine: current.fine === bpToInput(200) ? bpToInput(defaultFineBp) : current.fine,
      interest: current.interest === bpToInput(100) ? bpToInput(defaultInterestMonthlyBp) : current.interest,
    }));
  }, [editing, settings.data, seedValues]);

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Clique duplo: o segundo clique chega antes do botão desabilitar; a trava em ref barra na hora.
  const busyRef = useRef(false);
  const [pending, setPending] = useState<File[]>([]);
  const [suggestedName, setSuggestedName] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const keeper = useRef(createIdempotencyKeeper("titulo"));
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);

  const categories = useCategories();
  const costCenters = useCostCenters();
  const accounts = useBankAccounts();
  const create = useCreateDocument();
  const update = useUpdateDocument();

  const editable = !editing || canEditStructure(editing);
  const total = parseMoneyCents(values.amount) ?? 0;
  const plan = useMemo(() => planInstallments(values, total), [values, total]);
  const consumerParty = values.partyKind === "pf" || (Boolean(editing) && partyQuery.data?.kind === "pf");
  const found = useMemo(() => validateTitleForm(values, { total, consumerParty }), [values, total, consumerParty]);
  // Só o que quebra a conta trava o "Salvar"; os demais campos avisam ao tentar salvar.
  const blocking = !editing && Boolean(found.installments || found.allocations);
  const wantedKind = direction === "receber" ? "receita" : "despesa";
  const visibleCategories = useMemo(() => {
    const picked = new Set([values.singleCategoryId, ...values.lines.map((line) => line.categoryId)]);
    return (categories.data ?? []).filter((category) => category.kind === wantedKind || picked.has(category.id));
  }, [categories.data, values.singleCategoryId, values.lines, wantedKind]);

  const suggestion = useCategorySuggestion(direction, values.partyId, !editing);
  useEffect(() => {
    const data = suggestion.data;
    if (!data) return;
    if ((categories.data ?? []).some((category) => category.id === data.categoryId)) {
      setValues((current) => {
        if (current.singleCategoryId || current.split) return current;
        setSuggestedName(data.categoryName);
        return { ...current, singleCategoryId: data.categoryId };
      });
    }
    // Só reage à chegada da sugestão (e das categorias); nunca sobrescreve o que a pessoa escolheu.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion.data, categories.data]);
  const suggestionText = suggestedName && suggestion.data && values.singleCategoryId === suggestion.data.categoryId ? suggestedName : null;

  // Depois de recusar o envio, leva o foco ao primeiro campo com problema (ou ao aviso).
  useEffect(() => {
    if (focusTick === 0) return;
    const field = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? alertRef.current;
    if (!field) return;
    field.scrollIntoView?.({ block: "center" });
    field.focus({ preventScroll: true });
  }, [focusTick]);

  const patch = useCallback((next: Partial<TitleFormValues>) => {
    setValues((current) => ({ ...current, ...next }));
    setErrors((current) => {
      const drop = [...Object.keys(next), "allocations", "installments"];
      if (!drop.some((key) => key in current)) return current;
      const copy = { ...current };
      for (const key of drop) delete copy[key];
      return copy;
    });
  }, [setValues]);

  const liveFine = values.direction === "receber" && consumerParty && (percentToBp(values.fine) ?? 0) > MAX_CONSUMER_FINE_BP ? CONSUMER_FINE_MESSAGE : undefined;
  const shown: Record<string, string> = {
    ...errors,
    ...(liveFine ? { fine: liveFine } : {}),
    ...(blocking && found.installments ? { installments: found.installments } : {}),
    ...(blocking && found.allocations ? { allocations: found.allocations } : {}),
  };

  const finish = async (detail: TitleDetailData, andNew: boolean) => {
    // Os anexos da fila sobem agora (o título já existe); falha de um não desfaz o título.
    const failed: string[] = [];
    for (const file of pending) {
      try {
        await uploadAttachment(detail.document.id, file);
      } catch {
        failed.push(file.name);
      }
    }
    if (failed.length > 0) toast.warning(`Título salvo, mas estes anexos não subiram: ${failed.join(", ")}. Anexe de novo pelos detalhes.`);
    form.clearOnSave();
    keeper.current.reset();
    setPending([]);
    toast.success(editing ? "Alterações salvas." : `${direction === "receber" ? "Conta a receber" : "Conta a pagar"} salva.`);
    onSaved?.(detail);
    if (!andNew) {
      onOpenChange(false);
      return;
    }
    try {
      const draft = await cloneDocument(detail.document.id);
      setValues(formFromDraft(draft, { today: day.todayNow(), partyName: values.partyName }));
      setErrors({});
    } catch (error) {
      toast.warning(`Salvo. Não foi possível preparar outro igual: ${financeErrorInfo(error).message}`);
      onRestart();
    }
  };

  const submit = async (andNew: boolean) => {
    if (busyRef.current || draftDay.requireChoice()) return;
    setProblem(null);
    // FUSO-TELAS: o dia que vale é o do relógio da empresa neste instante (tela aberta desde ontem).
    const submitted = editing ? values : reseedDays(values, day.today, day.todayNow());
    if (submitted !== values) setValues(submitted);
    const issues = validateTitleForm(submitted, { total, consumerParty });
    // Na edição só valem os campos que o título deixa mexer (valor, parcelas e multa não mudam por aqui).
    const mutable = ["description", "competenceDate", "allocations", "singleCategoryId"];
    const relevant = editing
      ? Object.fromEntries(Object.entries(issues).filter(([key]) => (editable ? mutable.includes(key) || key.startsWith("lines.") : key === "description")))
      : issues;
    if (Object.keys(relevant).length > 0) {
      setErrors(relevant);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setErrors({});
    busyRef.current = true;
    setBusy(true);
    try {
      if (editing) {
        const detail = await update.mutateAsync({ id: editing.document.id, body: toPatchBody(values, editing) });
        await finish(detail, false);
        return;
      }
      const fingerprint = draftSignature({ ...toCreateBody(submitted, ""), pending: pending.map((file) => `${file.name}:${file.size}`) });
      const detail = await create.mutateAsync(toCreateBody(submitted, keeper.current.keyFor(fingerprint)));
      await finish(detail, andNew);
    } catch (error) {
      setProblem(financeErrorInfo(error, undefined, { idempotent: true }).message);
      setFocusTick((tick) => tick + 1);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const cancel = () => form.requestClose(() => onOpenChange(false));
  const err = (key: string) => shown[key];
  const errId = (key: string) => `${baseId}-${key.replace(/\W/gu, "-")}-erro`;
  const seal = editing ? originSeal(editing.document.origin, editing.document.documentNumber) : null;
  const sealLink = editing ? originHref(editing.document.origin, editing.document.originRef) : null;
  // A mensagem inteira ("Este título veio da Venda nº 123. Altere pela venda.") está no aviso do topo; nos campos, só o que fazer.
  const lockedHint = editing?.lockedMessage ? (editing.lockedMessage.split(/(?<=\.)\s+/u).at(-1) ?? editing.lockedMessage) : null;
  const valueReason = editing ? (lockedHint ?? "Para mudar o valor, renegocie as parcelas em aberto ou exclua e lance de novo.") : undefined;
  const structureReason = editing && !editable
    ? (lockedHint ?? "Este título já teve pagamento: categoria e competência não mudam mais. Desfaça o pagamento se precisar corrigir.")
    : undefined;
  const valueReasonId = `${baseId}-valor-motivo`;
  const canSettleNow = !editing && can(resource, "edit");
  const partyLabel = direction === "receber" ? "Cliente" : "Fornecedor";
  const title = editing ? "Editar lançamento" : direction === "receber" ? "Nova conta a receber" : "Nova conta a pagar";
  const methodOptions = (Object.keys(PAYMENT_METHOD_LABELS) as FinancePaymentMethod[]).map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>);

  const onEditInstallments = () => patch({ customInstallments: true, installments: installmentLinesFrom(plan) });
  const onLineChange = (key: string, next: Partial<InstallmentLine>) => setValues((current) => ({ ...current, installments: current.installments.map((line) => (line.key === key ? { ...line, ...next } : line)) }));

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>Cancelar</Button>
      {!editing ? <Button type="button" variant="outline" disabled={busy || blocking || waitingDay} onClick={() => void submit(true)}>Salvar e criar outro igual</Button> : null}
      <Button type="submit" form={formId} disabled={busy || blocking || waitingDay}>
        {busy ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar
      </Button>
    </>
  );

  return (
    <>
      <SidePanel open={open} onOpenChange={(next) => (next ? onOpenChange(true) : cancel())} title={title} footer={footer} {...(editing ? {} : { initialFocusId: `${formId}-pessoa` })}>
        <form ref={formRef} id={formId} noValidate aria-label={title} className="space-y-5" onSubmit={(event) => { event.preventDefault(); void submit(false); }}>
          <DraftRestoredNotice form={form} />
          <DraftDayChoice question={draftDay.question} />
          {problem ? (
            <div ref={alertRef} role="alert" tabIndex={-1} className="rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {problem}
            </div>
          ) : null}
          {editing && (seal || editing.lockedMessage) ? (
            <div className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-sm">
              <p className="flex flex-wrap items-center gap-2">
                {seal ? (
                  sealLink
                    ? <Link to={sealLink} className="inline-flex rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium text-primary underline underline-offset-4">{seal}</Link>
                    : <span className="inline-flex rounded-full border border-border bg-background px-2 py-0.5 text-xs font-medium">{seal}</span>
                ) : null}
              </p>
              {editing.lockedMessage ? <p>{editing.lockedMessage}</p> : null}
            </div>
          ) : null}

          <FormSection title="Dados">
            {editing ? (
              <div className="space-y-1">
                <Field label={partyLabel}>
                  <Input value={partyQuery.data?.name ?? (can("customers") || can("suppliers") || !editing.document.partyId ? values.partyName : RESTRICTED)} disabled readOnly aria-describedby={`${baseId}-pessoa-motivo`} />
                </Field>
                <p id={`${baseId}-pessoa-motivo`} className="text-xs text-muted-foreground">{lockedHint ?? "A pessoa não muda depois de salvar."}</p>
              </div>
            ) : (
              can(partyResource(direction)) ? <SearchPicker
                inputId={`${formId}-pessoa`}
                label={partyLabel}
                value={values.partyName}
                chosen={Boolean(values.partyId)}
                listLabel={direction === "receber" ? "Clientes encontrados" : "Fornecedores encontrados"}
                placeholder="Digite o nome (opcional)"
                onChange={(text) => patch({ partyName: text, partyId: "", partyKind: "" })}
                onPick={(option) => patch({ partyId: option.id, partyName: option.label, partyKind: (option as { kind?: TitleFormValues["partyKind"] }).kind ?? "" })}
                useResults={partyResultsHook(direction)}
              /> : <RestrictedField label={partyLabel} what={`você não vê os ${direction === "receber" ? "clientes" : "fornecedores"}; a conta pode ser salva sem essa pessoa`} />
            )}
            {values.partyId && !editing ? (
              <p className="text-xs text-muted-foreground">
                {`Escolhido: ${values.partyName}. `}
                <button type="button" className="underline underline-offset-4" onClick={() => patch({ partyId: "", partyName: "", partyKind: "" })}>Trocar</button>
              </p>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Field label="Descrição">
                  <Input value={values.description} maxLength={300} aria-invalid={err("description") ? true : undefined} aria-describedby={describedBy(err("description") && errId("description"))} onChange={(event) => patch({ description: event.target.value })} />
                </Field>
                <FieldError id={errId("description")} message={err("description")} />
              </div>
              <Field label="Número do documento (opcional)">
                <Input value={values.documentNumber} maxLength={60} onChange={(event) => patch({ documentNumber: event.target.value })} />
              </Field>
              <div className="space-y-1">
                <Field label="Valor (R$)">
                  <Input
                    value={values.amount}
                    inputMode="decimal"
                    placeholder="0,00"
                    disabled={Boolean(editing)}
                    aria-invalid={err("amount") ? true : undefined}
                    aria-describedby={describedBy(err("amount") && errId("amount"), editing && valueReasonId)}
                    onChange={(event) => patch({ amount: event.target.value })}
                  />
                </Field>
                <FieldError id={errId("amount")} message={err("amount")} />
                {editing ? <p id={valueReasonId} className="text-xs text-muted-foreground">{valueReason}</p> : null}
              </div>
              <div className="space-y-1">
                <Field label="Competência">
                  <Input
                    type="date"
                    value={values.competenceDate}
                    disabled={!editable}
                    aria-invalid={err("competenceDate") ? true : undefined}
                    aria-describedby={describedBy(err("competenceDate") && errId("competenceDate"))}
                    onChange={(event) => patch({ competenceDate: event.target.value })}
                  />
                </Field>
                <FieldError id={errId("competenceDate")} message={err("competenceDate")} />
                {!editing ? <BusinessDayNotice day={day} /> : null}
              </div>
            </div>
          </FormSection>

          <FormSection title="Categoria e centro de custo" description="Onde este valor entra no resultado da empresa.">
            <AllocationEditor
              values={values}
              totalCents={total}
              categories={visibleCategories}
              costCenters={costCenters.data ?? []}
              errors={shown}
              disabled={!editable}
              {...(structureReason ? { disabledReason: structureReason } : {})}
              suggestion={suggestionText}
              onChange={patch}
            />
            {categories.isError ? <p className="text-xs text-muted-foreground">Não foi possível carregar as categorias. Tente de novo em instantes.</p> : null}
          </FormSection>

          {!editing ? (
            <>
              <FormSection title="Pagamento" description={total > 0 ? `Total: ${brl(total)}` : undefined}>
                <InstallmentsEditor
                  values={values}
                  totalCents={total}
                  plan={plan}
                  errors={shown}
                  onChange={patch}
                  onEditInstallments={onEditInstallments}
                  onAutomatic={() => patch({ customInstallments: false, installments: [] })}
                  onLineChange={onLineChange}
                />
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Forma de pagamento">
                    <NativeSelect value={values.paymentMethod} onChange={(event) => patch({ paymentMethod: event.target.value as FinancePaymentMethod | "" })}>
                      <option value="">A definir</option>
                      {methodOptions}
                    </NativeSelect>
                  </Field>
                  {can("bank_accounts") ? <Field label="Conta prevista">
                    <NativeSelect value={values.expectedBankAccountId} onChange={(event) => patch({ expectedBankAccountId: event.target.value })}>
                      <option value="">A definir</option>
                      {(accounts.data ?? []).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                    </NativeSelect>
                  </Field> : <RestrictedField label="Conta prevista" what="você não vê as contas bancárias; a conta prevista fica como está" />}
                </div>
                {canSettleNow ? (
                  <div className="space-y-3">
                    <label className="flex cursor-pointer items-center gap-2 text-sm">
                      <input type="checkbox" className="size-4 accent-primary" checked={values.paidNow} onChange={(event) => patch({ paidNow: event.target.checked })} />
                      Já está pago
                    </label>
                    {values.paidNow ? (
                      <div className="grid gap-3 sm:grid-cols-3">
                        <div className="space-y-1">
                          <Field label="Pago em">
                            <Input type="date" value={values.paidOn} aria-invalid={err("paidOn") ? true : undefined} onChange={(event) => patch({ paidOn: event.target.value })} />
                          </Field>
                          <FieldError id={errId("paidOn")} message={err("paidOn")} />
                        </div>
                        <div className="space-y-1">
                          {can("bank_accounts") ? <Field label="Conta do pagamento">
                            <NativeSelect value={values.paidBankAccountId} aria-invalid={err("paidBankAccountId") ? true : undefined} aria-describedby={describedBy(err("paidBankAccountId") && errId("paidBankAccountId"))} onChange={(event) => patch({ paidBankAccountId: event.target.value })}>
                              <option value="">Escolha…</option>
                              {(accounts.data ?? []).map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                            </NativeSelect>
                          </Field> : <RestrictedField label="Conta do pagamento" what="você não vê as contas bancárias, e o pagamento precisa de uma" />}
                          <FieldError id={errId("paidBankAccountId")} message={err("paidBankAccountId")} />
                        </div>
                        <Field label="Forma do pagamento">
                          <NativeSelect value={values.paidMethod} onChange={(event) => patch({ paidMethod: event.target.value as FinancePaymentMethod })}>{methodOptions}</NativeSelect>
                        </Field>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </FormSection>

              <FormSection title="Multa, juros e desconto" description="Já vêm com o padrão da empresa. Mude só se este título for diferente.">
                <ChargeTermsFields values={values} errors={shown} consumerLimit={direction === "receber"} onChange={patch} />
              </FormSection>
            </>
          ) : null}

          <FormSection title="Observações e anexos">
            <Field label="Observações">
              <Textarea value={values.notes} rows={3} maxLength={4000} onChange={(event) => patch({ notes: event.target.value })} />
            </Field>
            {editing ? (
              <AttachmentsField documentId={editing.document.id} attachments={editing.attachments} canEdit={can(resource, "edit")} deleteLocked={editing.settlements.length > 0} />
            ) : (
              <AttachmentsField pending={pending} onPendingChange={setPending} canEdit />
            )}
          </FormSection>
        </form>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
