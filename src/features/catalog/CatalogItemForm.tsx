import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";

import { ChangedMeanwhile, type ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { Field } from "@/components/ds/Field";
import { FormSection } from "@/components/ds/FormSection";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";
import { formatBRL, fromCents } from "@/lib/money";

import { catalogErrorInfo, type CatalogCategory, type CatalogItem, type CatalogItemPatch, type CatalogItemType, type CatalogWarning } from "./api";
import {
  COMMERCIAL_UNITS,
  ORIGIN_OPTIONS,
  TYPE_NAMES,
  catalogDifferences,
  changedCatalogPatch,
  describedBy,
  emptyCatalogForm,
  formFromItem,
  formWarnings,
  kitTotalCents,
  toCatalogPayload,
  validateCatalogForm,
  type CatalogFormValues,
} from "./catalog-form";
import { CtribnacField } from "./CtribnacField";
import { FieldError, FieldWarning, NativeSelect } from "./fields";
import { FiscalCodeField } from "./FiscalCodeField";
import { usePriceWithoutTax, useReloadCatalogItem, useSaveCatalogItem } from "./hooks";
import { KitEditor } from "./KitEditor";
import { VariantsEditor } from "./VariantsEditor";

export type CatalogFormTarget = { kind: "new"; type: CatalogItemType } | { kind: "edit"; item: CatalogItem };

export interface CatalogItemFormProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: CatalogFormTarget;
  categories: readonly CatalogCategory[];
  onSaved?: (item: CatalogItem) => void;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * F2-G2 — cadastro de produto, serviço ou kit num painel lateral: dados, variações (grade), composição
 * do kit e dados fiscais (NCM/CEST/NBS/cClassTrib com busca na tabela oficial). Rascunho automático,
 * "Descartar edições?" ao fechar com mudança, idempotência no criar e "Salvar e criar outro".
 */
export function CatalogItemForm({ open, onOpenChange, target, categories, onSaved }: CatalogItemFormProps) {
  // Cada "Salvar e criar outro" abre um formulário novo (remonta com os valores iniciais).
  const [session, setSession] = useState(0);
  // FIX-REV-E: cada abertura da edição também recomeça, do item como ele está então (o formulário continua montado quando fecha).
  const [wasOpen, setWasOpen] = useState(open);
  /** O item relido depois de um 409, quando a pessoa escolhe "Ficar com o atual". */
  const [current, setCurrent] = useState<CatalogItem | null>(null);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && target.kind === "edit") {
      setCurrent(null);
      setSession((value) => value + 1);
    }
  }
  return (
    <CatalogItemFormBody
      key={`${target.kind === "edit" ? target.item.id : target.type}-${session}`}
      open={open}
      onOpenChange={onOpenChange}
      target={target.kind === "edit" && current?.id === target.item.id ? { kind: "edit", item: current } : target}
      onKeepCurrent={(item) => {
        setCurrent(item);
        setSession((value) => value + 1);
      }}
      categories={categories}
      onSaved={onSaved}
      onSavedAndNew={() => setSession((value) => value + 1)}
    />
  );
}

function CatalogItemFormBody({ open, onOpenChange, target, categories, onSaved, onSavedAndNew, onKeepCurrent }: CatalogItemFormProps & {
  onSavedAndNew: () => void;
  onKeepCurrent: (item: CatalogItem) => void;
}) {
  const baseId = useId();
  // FIX-REV-E: o item como a pessoa o abriu, parado: se a lista se atualizar por trás, o que ela digita e a versão que vai não mudam.
  const [editing] = useState(() => (target.kind === "edit" ? target.item : null));
  const newType = target.kind === "new" ? target.type : "produto";
  const initial = useMemo(() => (editing ? formFromItem(editing) : emptyCatalogForm(newType)), [editing, newType]);
  const form = useDraftForm<CatalogFormValues>({
    formKey: editing ? `catalogo:editar:${editing.id}:${editing.version}` : "catalogo:novo",
    initial,
    active: open,
  });
  const { values, setValues } = form;
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  /** O item que a pessoa viu por último: a versão dele vai ao salvar. Muda quando um 409 mostra o que vale agora. */
  const [seen, setSeen] = useState(editing);
  const [changed, setChanged] = useState<ChangedRow[] | null>(null);
  const reload = useReloadCatalogItem();
  const [focusTick, setFocusTick] = useState(0);
  const [alertTick, setAlertTick] = useState(0);
  const alertRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("catalogo"));
  const containerRef = useRef<HTMLDivElement>(null);
  const save = useSaveCatalogItem();
  const priceLabel = usePriceWithoutTax(open) ? "Preço de venda (sem CBS e IBS)" : "Preço de venda";

  // Depois de recusar o envio, leva o foco ao primeiro campo com problema.
  useEffect(() => {
    if (focusTick === 0) return;
    const field = containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (!field) return;
    field.scrollIntoView?.({ block: "center" });
    field.focus({ preventScroll: true });
  }, [focusTick]);

  // O aviso fica no alto do painel e o botão Salvar no pé: sem levar o foco, quem rolou não vê por que nada foi gravado.
  useEffect(() => {
    if (alertTick === 0) return;
    alertRef.current?.scrollIntoView?.({ block: "center" });
    alertRef.current?.focus({ preventScroll: true });
  }, [alertTick]);

  const set = <K extends keyof CatalogFormValues>(key: K, value: CatalogFormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key as string];
      return next;
    });
  };

  const typeName = TYPE_NAMES[values.type].one;
  const title = editing ? `Editar ${editing.name}` : `Novo ${typeName}`;
  const warnings = formWarnings(values);
  const ncmWarning = warnings.find((warning) => warning.startsWith("Sem NCM"));
  const serviceWarning = warnings.find((warning) => warning.startsWith("Sem código de serviço"));
  const kitBySum = values.type === "kit" && values.kitPricing === "soma";

  const close = () => form.requestClose(() => onOpenChange(false));

  /** 409 de item que mudou: relê o que vale agora, sem mexer no que a pessoa digitou; ela decide. */
  const explainChanged = async (id: string, patch: CatalogItemPatch, message: string) => {
    try {
      const fresh = await reload(id);
      setSeen(fresh);
      setChanged(catalogDifferences(fresh, values, patch, (categoryId) => categories.find((category) => category.id === categoryId)?.name ?? "outra categoria"));
      setProblem(message);
    } catch {
      setProblem(`${message} Não foi possível carregar os valores atuais agora; o que você digitou continua aqui.`);
    }
    setAlertTick((tick) => tick + 1);
  };

  const submit = async (andNew: boolean) => {
    setProblem(null);
    setChanged(null);
    const found = validateCatalogForm(values, editing?.id);
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setErrors({});
    const payload = toCatalogPayload(values);
    const patch = editing ? changedCatalogPatch(values, initial) : null;
    try {
      const result = await save.mutateAsync({
        ...(editing ? { id: editing.id } : {}),
        body: patch ? { ...patch, version: (seen ?? editing)!.version } : payload,
        idempotencyKey: keeper.current.keyFor(draftSignature(payload)),
      });
      keeper.current.reset();
      form.clearOnSave();
      announceSaved(capitalize(typeName), result.warnings);
      onSaved?.(result.item);
      if (andNew) onSavedAndNew();
      else onOpenChange(false);
    } catch (error) {
      const info = catalogErrorInfo(error);
      if (editing && patch && info.serverCode === "CATALOG_ITEM_CHANGED") {
        await explainChanged(editing.id, patch, info.message);
        return;
      }
      const { form: formError, ...fieldErrors } = info.fieldErrors;
      setErrors(fieldErrors);
      setProblem(formError ?? info.message);
      setFocusTick((tick) => tick + 1);
    }
  };

  const textField = (key: "name" | "sku" | "gtin" | "price" | "cost", label: ReactNode, props: Partial<React.ComponentProps<typeof Input>> = {}, errorKey: string = key) => {
    const errorId = `${baseId}-${key}-erro`;
    return (
      <div className="space-y-1">
        <Field label={label}>
          <Input
            value={values[key]}
            aria-invalid={errors[errorKey] ? true : undefined}
            aria-describedby={describedBy(errors[errorKey] && errorId)}
            onChange={(event) => {
              set(key, event.target.value);
              if (errorKey !== key) setErrors((current) => { const next = { ...current }; delete next[errorKey]; return next; });
            }}
            {...props}
          />
        </Field>
        <FieldError id={errorId} message={errors[errorKey]} />
      </div>
    );
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={save.isPending} onClick={close}>Cancelar</Button>
      {!editing ? (
        <Button type="button" variant="outline" disabled={save.isPending} onClick={() => void submit(true)}>Salvar e criar outro</Button>
      ) : null}
      <Button type="button" disabled={save.isPending} onClick={() => void submit(false)}>
        {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar
      </Button>
    </>
  );

  return (
    <>
      <SidePanel open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())} title={title} footer={footer}>
        <div ref={containerRef}>
          <form
            noValidate
            className="space-y-6"
            onSubmit={(event) => {
              event.preventDefault();
              void submit(false);
            }}
          >
            {form.hasRestoredDraft ? (
              <p className="rounded-md bg-muted p-3 text-sm">
                Recuperamos o que você estava preenchendo.{" "}
                <button type="button" className="cursor-pointer font-medium underline" onClick={form.discardDraft}>Começar do zero</button>
              </p>
            ) : null}
            {problem ? (
              <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <p>{problem}</p>
                {changed && seen ? (
                  <ChangedMeanwhile
                    rows={changed}
                    busy={save.isPending}
                    onKeepTyped={() => void submit(false)}
                    onKeepCurrent={() => {
                      form.clearOnSave();
                      onKeepCurrent(seen);
                    }}
                  />
                ) : null}
              </div>
            ) : null}

            {editing ? (
              <p className="text-sm text-muted-foreground">Tipo: <span className="font-medium text-foreground">{capitalize(typeName)}</span> (não muda depois de criado; para outro tipo, duplique).</p>
            ) : (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Tipo</legend>
                <div className="grid grid-cols-3 gap-2">
                  {(["produto", "servico", "kit"] as const).map((type) => (
                    <label key={type} className="flex cursor-pointer items-center justify-center gap-2 rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                      <input
                        type="radio"
                        name={`${baseId}-tipo`}
                        className="sr-only"
                        checked={values.type === type}
                        onChange={() => setValues((current) => ({
                          ...current,
                          type,
                          format: type === "produto" ? current.format : "simples",
                          unit: type === "kit" ? "KIT" : current.unit === "KIT" ? "UN" : current.unit,
                        }))}
                      />
                      {capitalize(TYPE_NAMES[type].one)}
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {values.type === "produto" ? (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Formato</legend>
                <div className="grid grid-cols-2 gap-2">
                  {([["simples", "Simples"], ["com_variacao", "Com variação"]] as const).map(([format, label]) => (
                    <label key={format} className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                      <input type="radio" name={`${baseId}-formato`} className="sr-only" checked={values.format === format} onChange={() => set("format", format)} />
                      {label}
                    </label>
                  ))}
                </div>
                {values.format === "com_variacao" ? <p className="text-xs text-muted-foreground">Ex.: camiseta em tamanhos e cores. Cada variação tem SKU, código de barras e preço próprio.</p> : null}
              </fieldset>
            ) : null}

            <FormSection title="Dados">
              {textField("name", "Nome *", { maxLength: 120, autoComplete: "off" })}
              <div className="grid gap-3 sm:grid-cols-2">
                {textField("sku", "Código (SKU) *", { maxLength: 60, autoComplete: "off" })}
                <Field label="Unidade">
                  <NativeSelect value={values.unit} onChange={(event) => set("unit", event.target.value)}>
                    {COMMERCIAL_UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                  </NativeSelect>
                </Field>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {kitBySum ? (
                  <div className="space-y-1">
                    <p className="text-sm font-medium">{priceLabel}</p>
                    <p className="text-sm"><span className="font-semibold tabular-nums">{formatBRL(fromCents(kitTotalCents(values.kitComponents)))}</span> <span className="text-muted-foreground">(soma dos itens do kit)</span></p>
                  </div>
                ) : textField("price", `${priceLabel} *`, { inputMode: "decimal", placeholder: "0,00" })}
                {textField("cost", "Custo", { inputMode: "decimal", placeholder: "0,00" })}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Categoria">
                  <NativeSelect value={values.categoryId} onChange={(event) => set("categoryId", event.target.value)}>
                    <option value="">Sem categoria</option>
                    {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                  </NativeSelect>
                </Field>
                {values.type === "produto" && values.format === "simples"
                  ? textField("gtin", "Código de barras (GTIN)", { inputMode: "numeric", maxLength: 14 })
                  : null}
              </div>
              <Field label="Descrição">
                <Textarea value={values.description} rows={3} maxLength={10_000} onChange={(event) => set("description", event.target.value)} />
              </Field>
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                <input type="checkbox" className="size-4 cursor-pointer accent-primary" checked={values.active} onChange={(event) => set("active", event.target.checked)} />
                Ativo (aparece para vender)
              </label>
            </FormSection>

            {values.type === "produto" ? (
              <FormSection title="Estoque" description="Lote e validade valem para o produto e todas as variações.">
                <InventoryControlFields
                  baseId={baseId}
                  tracksLots={values.tracksLots === true}
                  tracksExpiry={values.tracksLots === true && values.tracksExpiry === true}
                  errors={errors}
                  onChange={(next) => {
                    setValues((current) => ({ ...current, ...next }));
                    setErrors((current) => {
                      if (!("tracksLots" in current) && !("tracksExpiry" in current)) return current;
                      const { tracksLots: _lots, tracksExpiry: _expiry, ...rest } = current;
                      return rest;
                    });
                  }}
                />
              </FormSection>
            ) : null}

            {values.type === "produto" && values.format === "com_variacao" ? (
              <FormSection title="Variações">
                <VariantsEditor
                  baseSku={values.sku}
                  attributes={values.attributes}
                  variants={values.variants}
                  errors={errors}
                  onChange={(next) => setValues((current) => ({ ...current, attributes: next.attributes, variants: next.variants }))}
                />
              </FormSection>
            ) : null}

            {values.type === "kit" ? (
              <FormSection title="Itens do kit">
                <KitEditor
                  selfId={editing?.id}
                  pricing={values.kitPricing}
                  components={values.kitComponents}
                  errors={errors}
                  onChange={(next) => setValues((current) => ({ ...current, kitPricing: next.pricing, kitComponents: next.components }))}
                />
              </FormSection>
            ) : null}

            <FormSection title="Dados fiscais" description="Usados na nota fiscal. Busque pelo código ou pela descrição.">
              {values.type === "servico" ? (
                <>
                  <div className="space-y-1">
                    <Field label="Código do serviço (LC 116)">
                      <Input
                        value={values.serviceCodeLc116}
                        placeholder="Ex.: 01.07"
                        maxLength={5}
                        aria-invalid={errors["fiscal.serviceCodeLc116"] ? true : undefined}
                        aria-describedby={describedBy(errors["fiscal.serviceCodeLc116"] ? `${baseId}-lc-erro` : serviceWarning && `${baseId}-lc-aviso`)}
                        onChange={(event) => set("serviceCodeLc116", event.target.value)}
                      />
                    </Field>
                    <FieldError id={`${baseId}-lc-erro`} message={errors["fiscal.serviceCodeLc116"]} />
                    {!errors["fiscal.serviceCodeLc116"] ? <FieldWarning id={`${baseId}-lc-aviso`}>{serviceWarning}</FieldWarning> : null}
                  </div>
                  <FiscalCodeField type="nbs" label="NBS" value={values.nbs} error={errors["fiscal.nbs"]} onChange={(value) => set("nbs", value)} />
                  <CtribnacField serviceCodeLc116={values.serviceCodeLc116} value={values.cTribNac} error={errors["fiscal.cTribNac"]} onChange={(value) => set("cTribNac", value)} />
                </>
              ) : (
                <>
                  <FiscalCodeField type="ncm" label="NCM" value={values.ncm} error={errors["fiscal.ncm"]} warning={ncmWarning} onChange={(value) => set("ncm", value)} />
                  <FiscalCodeField type="cest" label="CEST" value={values.cest} error={errors["fiscal.cest"]} onChange={(value) => set("cest", value)} />
                  <Field label="Origem da mercadoria">
                    <NativeSelect value={values.origin} onChange={(event) => set("origin", event.target.value)}>
                      <option value="">Não informada</option>
                      {ORIGIN_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </NativeSelect>
                  </Field>
                </>
              )}
              <FiscalCodeField type="cclasstrib" label="cClassTrib (Reforma Tributária)" value={values.cClassTrib} error={errors["fiscal.cClassTrib"]} onChange={(value) => set("cClassTrib", value)} />
            </FormSection>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}

/**
 * FIX-O11B (ADR-0007 §2.7): "Controla lote" e "Controla validade". A tela só liga e desliga: a validade fica desativada sem
 * lote (e desmarcar o lote desmarca a validade); a conferência do estoque é do servidor, e o texto dele (409/422) aparece no
 * campo, ligado pelo `aria-describedby`.
 */
function InventoryControlFields({ baseId, tracksLots, tracksExpiry, errors, onChange }: {
  baseId: string;
  tracksLots: boolean;
  tracksExpiry: boolean;
  errors: Record<string, string>;
  onChange: (next: { tracksLots: boolean; tracksExpiry: boolean }) => void;
}) {
  const lotsHelp = `${baseId}-lote-ajuda`;
  const lotsError = `${baseId}-lote-erro`;
  const expiryHelp = `${baseId}-validade-ajuda`;
  const expiryError = `${baseId}-validade-erro`;
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm sm:min-h-0">
          <input
            type="checkbox"
            className="mt-0.5 size-5 shrink-0 cursor-pointer accent-primary sm:size-4"
            checked={tracksLots}
            aria-invalid={errors.tracksLots ? true : undefined}
            aria-describedby={describedBy(errors.tracksLots && lotsError, lotsHelp)}
            onChange={(event) => onChange({ tracksLots: event.target.checked, tracksExpiry: event.target.checked && tracksExpiry })}
          />
          <span className="font-medium">Controla lote</span>
        </label>
        <p id={lotsHelp} className="pl-8 text-xs text-muted-foreground sm:pl-7">A entrada pede o lote; a saída sem lote informado tira do lote que vence primeiro.</p>
        <div className="pl-8 sm:pl-7"><FieldError id={lotsError} message={errors.tracksLots} /></div>
      </div>
      <div className="space-y-1">
        <label className={`flex min-h-11 items-start gap-3 text-sm sm:min-h-0 ${tracksLots ? "cursor-pointer" : "cursor-not-allowed text-muted-foreground"}`}>
          <input
            type="checkbox"
            className="mt-0.5 size-5 shrink-0 cursor-pointer accent-primary disabled:cursor-not-allowed sm:size-4"
            checked={tracksExpiry}
            disabled={!tracksLots}
            aria-invalid={errors.tracksExpiry ? true : undefined}
            aria-describedby={describedBy(errors.tracksExpiry && expiryError, expiryHelp)}
            onChange={(event) => onChange({ tracksLots, tracksExpiry: event.target.checked })}
          />
          <span className="font-medium">Controla validade</span>
        </label>
        <p id={expiryHelp} className="pl-8 text-xs text-muted-foreground sm:pl-7">Cada lote precisa da data de validade. Exige o controle de lote.</p>
        <div className="pl-8 sm:pl-7"><FieldError id={expiryError} message={errors.tracksExpiry} /></div>
      </div>
    </div>
  );
}

/** Avisos do servidor depois de salvar (nunca erro: o item foi gravado). */
function announceSaved(label: string, warnings: readonly CatalogWarning[]) {
  const description = warnings.map((warning) => warning.message).join(" ");
  toast.success(`${label} salvo.`, description ? { description } : undefined);
}
