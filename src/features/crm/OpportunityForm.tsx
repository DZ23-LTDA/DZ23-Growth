import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { parseMoneyToCents } from "@/features/pricing/api";
import { TextField } from "@/features/pricing/pricing-ui";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  CRM_FORM_LIMITS,
  createOpportunity,
  crmErrorInfo,
  getPartyName,
  searchCustomers,
  updateOpportunity,
  type CrmOpportunity,
  type CrmPipeline,
  type OpportunityBody,
  type OpportunityPatch,
} from "./api";
import { formatMoneyCents } from "./format";
import { useCrmCompanyId, useSalespeopleOptions } from "./hooks";
import { crmKeys } from "./keys";

export interface OpportunityFormProps {
  pipeline: CrmPipeline;
  /** `null` = nova oportunidade. */
  opportunity: CrmOpportunity | null;
  /** Etapa inicial da nova (padrão: a primeira etapa aberta). */
  defaultStageId?: string;
  onClose: () => void;
  onSaved: (opportunity: CrmOpportunity) => void;
}

interface FormValues {
  title: string;
  partyId: string;
  partyName: string;
  contactName: string;
  value: string;
  expectedCloseDate: string;
  salespersonId: string;
  stageId: string;
  notes: string;
}

function centsToText(cents: number): string {
  if (!cents) return "";
  return formatMoneyCents(cents).replace(/^R\$\s*/u, "");
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/**
 * F2-G10 — nova oportunidade e edição. Cliente do cadastro (necessário para gerar orçamento) ou só
 * o nome do contato; valor em reais vira centavos; vendedor da lista de vendedores; etapa só na
 * criação (depois, move pelo quadro). Rascunho e descarte pelo padrão único (`useDraftForm`).
 */
export function OpportunityForm({ pipeline, opportunity, defaultStageId, onClose, onSaved }: OpportunityFormProps) {
  const baseId = useId();
  const companyId = useCrmCompanyId();
  const openStages = useMemo(() => pipeline.stages.filter((stage) => stage.kind === "aberta").sort((a, b) => a.position - b.position), [pipeline]);
  const initialStage = openStages.find((stage) => stage.id === defaultStageId)?.id ?? openStages[0]?.id ?? "";
  const initial = useMemo<FormValues>(() => ({
    title: opportunity?.title ?? "",
    partyId: opportunity?.partyId ?? "",
    partyName: "",
    contactName: opportunity?.contactName ?? "",
    value: opportunity ? centsToText(opportunity.valueCents) : "",
    expectedCloseDate: opportunity?.expectedCloseDate ?? "",
    salespersonId: opportunity?.salespersonId ?? "",
    stageId: opportunity ? opportunity.stageId : initialStage,
    notes: opportunity?.notes ?? "",
  }), [opportunity, initialStage]);
  const form = useDraftForm<FormValues>({ formKey: opportunity ? `oportunidade:editar:${opportunity.id}` : "oportunidade:nova", initial });
  const { values, setValues } = form;
  const salespeople = useSalespeopleOptions();
  const linkedName = useQuery({
    queryKey: crmKeys.partyName(companyId, values.partyId),
    queryFn: () => getPartyName(values.partyId),
    enabled: Boolean(values.partyId) && !values.partyName,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const [term, setTerm] = useState("");
  const query = useDebounced(term.trim(), 250);
  const customers = useQuery({
    queryKey: crmKeys.customers(companyId, query),
    queryFn: () => searchCustomers(query),
    enabled: query.length >= 2 && !values.partyId,
    staleTime: 30_000,
    retry: false,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("oportunidade"));
  const save = useMutation({
    mutationFn: (input: { body: OpportunityBody; patch: OpportunityPatch; key: string }) =>
      opportunity ? updateOpportunity(opportunity.id, input.patch) : createOpportunity(input.body, input.key),
  });

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const set = <K extends keyof FormValues>(key: K, value: FormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const close = () => form.requestClose(onClose);
  const partyLabel = values.partyName || linkedName.data || (linkedName.isError ? "cliente vinculado" : "carregando…");

  const submit = async () => {
    setProblem(null);
    const found: Record<string, string> = {};
    const title = values.title.trim();
    if (!title) found.title = "Digite um título para a oportunidade (ex.: Cestas de Natal).";
    let valueCents = 0;
    if (values.value.trim()) {
      const parsed = parseMoneyToCents(values.value);
      if ("error" in parsed || parsed.cents > CRM_FORM_LIMITS.maxValueCents) found.value = "Digite o valor em reais (ex.: 1.500,00).";
      else valueCents = parsed.cents;
    }
    if (values.expectedCloseDate && !/^\d{4}-\d{2}-\d{2}$/u.test(values.expectedCloseDate)) found.expectedCloseDate = "Escolha uma data válida.";
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    const contactName = values.contactName.trim();
    const notes = values.notes.trim();
    const body: OpportunityBody = {
      title,
      pipelineId: pipeline.id,
      ...(values.stageId ? { stageId: values.stageId } : {}),
      ...(values.partyId ? { partyId: values.partyId } : {}),
      ...(contactName ? { contactName } : {}),
      ...(valueCents ? { valueCents } : {}),
      ...(values.expectedCloseDate ? { expectedCloseDate: values.expectedCloseDate } : {}),
      ...(values.salespersonId ? { salespersonId: values.salespersonId } : {}),
      ...(notes ? { notes } : {}),
    };
    const patch: OpportunityPatch = {
      title,
      valueCents,
      partyId: values.partyId || null,
      contactName: contactName || null,
      expectedCloseDate: values.expectedCloseDate || null,
      salespersonId: values.salespersonId || null,
      notes: notes || null,
    };
    try {
      const saved = await save.mutateAsync({ body, patch, key: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      form.clearOnSave();
      toast.success(opportunity ? "Oportunidade atualizada." : "Oportunidade criada.");
      onSaved(saved);
      onClose();
    } catch (error) {
      const info = crmErrorInfo(error);
      if (info.field === "partyId" || info.field === "salespersonId") setErrors({ [info.field]: info.message });
      else setProblem(info.message);
      setFocusTick((tick) => tick + 1);
    }
  };

  const customerSearchId = `${baseId}-cliente-busca`;
  const customerStatusId = `${customerSearchId}-situacao`;
  const customerErrorId = `${baseId}-cliente-erro`;
  let customerStatus = "Digite 2 letras ou mais do nome ou documento do cliente.";
  if (query.length >= 2) {
    if (customers.isPending) customerStatus = "Buscando…";
    else if (customers.isError) customerStatus = "Não foi possível buscar clientes agora. Você pode salvar só com o nome do contato.";
    else if ((customers.data ?? []).length === 0) customerStatus = "Nenhum cliente encontrado. Cadastre em Clientes ou use só o nome do contato.";
    else customerStatus = `${customers.data?.length ?? 0} encontrado(s).`;
  }
  const salespersonErrorId = `${baseId}-vendedor-erro`;

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={save.isPending} onClick={close}>Cancelar</Button>
      <Button type="button" disabled={save.isPending} onClick={() => void submit()}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar
      </Button>
    </>
  );

  return (
    <>
      <SidePanel open onOpenChange={(next) => (next ? undefined : close())} title={opportunity ? `Editar ${opportunity.title}` : "Nova oportunidade"} footer={footer}>
        <div ref={containerRef}>
          <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
            <TextField id={`${baseId}-titulo`} label="Título" value={values.title} maxLength={CRM_FORM_LIMITS.maxTitle} error={errors.title} onChange={(value) => set("title", value)} />

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">Cliente</legend>
              {values.partyId ? (
                <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2">
                  <span className="min-w-0 truncate text-sm text-foreground">{`Cliente: ${partyLabel}`}</span>
                  <Button type="button" size="sm" variant="ghost" onClick={() => setValues((current) => ({ ...current, partyId: "", partyName: "" }))}>
                    Remover cliente
                  </Button>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="space-y-1">
                    <Field label="Buscar cliente" id={customerSearchId}>
                      <Input
                        id={customerSearchId}
                        type="search"
                        autoComplete="off"
                        value={term}
                        aria-invalid={errors.partyId ? true : undefined}
                        aria-describedby={describedBy(customerStatusId, errors.partyId && customerErrorId)}
                        onChange={(event) => setTerm(event.target.value)}
                      />
                    </Field>
                    <p id={customerStatusId} role="status" className="text-xs text-muted-foreground">{customerStatus}</p>
                    <FieldError id={customerErrorId} message={errors.partyId} />
                  </div>
                  {(customers.data ?? []).length > 0 && query.length >= 2 ? (
                    <ul className="divide-y divide-border rounded-md border border-border" aria-label="Clientes encontrados">
                      {(customers.data ?? []).map((customer) => (
                        <li key={customer.id} className="flex items-center justify-between gap-2 px-3 py-2">
                          <span className="min-w-0 truncate text-sm text-foreground">{customer.name}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            aria-label={`Escolher ${customer.name}`}
                            onClick={() => {
                              setValues((current) => ({ ...current, partyId: customer.id, partyName: customer.name }));
                              setErrors((current) => {
                                const next = { ...current };
                                delete next.partyId;
                                return next;
                              });
                            }}
                          >
                            Escolher
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              )}
              <p className="text-xs text-muted-foreground">Para gerar orçamento, a oportunidade precisa de um cliente do cadastro.</p>
            </fieldset>

            <TextField
              id={`${baseId}-contato`}
              label="Nome do contato (opcional)"
              value={values.contactName}
              maxLength={CRM_FORM_LIMITS.maxTitle}
              help="Quem você atende do outro lado, mesmo sem cadastro."
              onChange={(value) => set("contactName", value)}
            />
            <TextField
              id={`${baseId}-valor`}
              label="Valor estimado (R$)"
              value={values.value}
              inputMode="decimal"
              placeholder="Ex.: 1.500,00"
              error={errors.value}
              onChange={(value) => set("value", value)}
            />
            <TextField
              id={`${baseId}-previsao`}
              type="date"
              label="Previsão de fechamento"
              value={values.expectedCloseDate}
              error={errors.expectedCloseDate}
              onChange={(value) => set("expectedCloseDate", value)}
            />
            <div className="space-y-1">
              <Field label="Vendedor" id={`${baseId}-vendedor`}>
                <NativeSelect
                  id={`${baseId}-vendedor`}
                  value={values.salespersonId}
                  aria-invalid={errors.salespersonId ? true : undefined}
                  aria-describedby={describedBy(errors.salespersonId && salespersonErrorId)}
                  onChange={(event) => set("salespersonId", event.target.value)}
                >
                  <option value="">Sem vendedor</option>
                  {(salespeople.data ?? []).map((person) => (
                    <option key={person.id} value={person.id}>{person.name}</option>
                  ))}
                  {values.salespersonId && !(salespeople.data ?? []).some((person) => person.id === values.salespersonId) ? (
                    <option value={values.salespersonId}>Vendedor atual</option>
                  ) : null}
                </NativeSelect>
              </Field>
              <FieldError id={salespersonErrorId} message={errors.salespersonId} />
            </div>
            {opportunity ? null : (
              <Field label="Etapa" id={`${baseId}-etapa`}>
                <NativeSelect id={`${baseId}-etapa`} value={values.stageId} onChange={(event) => set("stageId", event.target.value)}>
                  {openStages.map((stage) => (
                    <option key={stage.id} value={stage.id}>{stage.name}</option>
                  ))}
                </NativeSelect>
              </Field>
            )}
            <Field label="Observações (opcional)" id={`${baseId}-obs`}>
              <Textarea id={`${baseId}-obs`} rows={3} maxLength={CRM_FORM_LIMITS.maxNotes} value={values.notes} onChange={(event) => set("notes", event.target.value)} />
            </Field>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
