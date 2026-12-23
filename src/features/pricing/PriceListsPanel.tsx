import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Pencil, Plus, Trash2, X } from "lucide-react";

import { ChangedMeanwhile, type ChangedByOthersRow, type ChangedRow } from "@/components/ds/ChangedMeanwhile";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  PRICING_LIMITS,
  bpToPercentText,
  centsToInput,
  createPriceList,
  deletePriceList,
  formatPercent,
  getPriceList,
  listPriceLists,
  parseMoneyToCents,
  parsePercentToBp,
  pricingErrorInfo,
  replacePriceListItems,
  updatePriceList,
  type PriceList,
  type PriceListAppliesTo,
  type PriceListBody,
  type PriceListItem,
  type PriceListKind,
  type PriceListSummary,
} from "./api";
import { pricingKeys } from "./keys";
import { changedByOthers, changedHeader, mergedItems, priceListDifferences, rebasedBody } from "./price-list-edit";
import { useCatalogNames, usePricingCompanyId, validityText } from "./pricing-hooks";
import { CatalogItemSearch, ConfirmDelete, StatusBadge, TextField } from "./pricing-ui";

export interface PriceListsPanelProps {
  /** Gravar exige configurações: editar (o servidor confere de novo). */
  canEdit: boolean;
}

const APPLIES_LABELS: Record<PriceListAppliesTo, string> = { todos: "Produtos e serviços", produtos: "Só produtos", servicos: "Só serviços" };

interface ItemRow {
  itemId: string;
  variantId?: string;
  /** Nome escolhido na busca (itens já gravados pegam o nome do catálogo). */
  name?: string;
  price: string;
}

interface PriceListFormValues {
  name: string;
  kind: PriceListKind;
  adjustment: string;
  appliesTo: PriceListAppliesTo;
  validFrom: string;
  validTo: string;
  active: boolean;
  items: ItemRow[];
}

const EMPTY_LIST: PriceListFormValues = { name: "", kind: "percentual", adjustment: "", appliesTo: "todos", validFrom: "", validTo: "", active: true, items: [] };

function formFromList(list: PriceListBody & { items: PriceListItem[] }): PriceListFormValues {
  return {
    name: list.name,
    kind: list.kind,
    adjustment: list.adjustmentBp === undefined ? "" : bpToPercentText(list.adjustmentBp),
    appliesTo: list.appliesTo,
    validFrom: list.validFrom ?? "",
    validTo: list.validTo ?? "",
    active: list.active,
    items: list.items.map((item) => ({ itemId: item.itemId, ...(item.variantId ? { variantId: item.variantId } : {}), price: centsToInput(item.priceCents) })),
  };
}

const rowKey = (row: { itemId: string; variantId?: string }) => `${row.itemId}:${row.variantId ?? ""}`;

function kindText(list: PriceListSummary): string {
  if (list.kind === "percentual") return `Percentual: ${formatPercent(list.adjustmentBp ?? 0)}`;
  return `Preço fixo · ${list.itemCount} ${list.itemCount === 1 ? "item" : "itens"}`;
}

type ListTarget = { kind: "new" } | { kind: "edit"; summary: PriceListSummary };

/**
 * F2-G4 — Configurações › Vendas › Tabelas de preço: percentual (ajuste sobre o preço do item) ou
 * de preço fixo por item (busca no catálogo), para produtos, serviços ou ambos, com validade.
 * A venda (G3) usa a tabela do cliente ou a escolhida; o preço final vem do servidor (C1).
 */
export function PriceListsPanel({ canEdit }: PriceListsPanelProps) {
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const lists = useQuery({ queryKey: pricingKeys.priceLists(companyId), queryFn: listPriceLists });
  const [target, setTarget] = useState<ListTarget | null>(null);
  const [toDelete, setToDelete] = useState<PriceListSummary | null>(null);
  const remove = useMutation({ mutationFn: (id: string) => deletePriceList(id) });
  const refresh = () => queryClient.invalidateQueries({ queryKey: pricingKeys.all(companyId) });

  const confirmDelete = async () => {
    if (!toDelete) return;
    try {
      await remove.mutateAsync(toDelete.id);
      toast.success("Tabela de preço excluída.");
    } catch (error) {
      toast.error(pricingErrorInfo(error).message);
    } finally {
      setToDelete(null);
      void refresh();
    }
  };

  const columns: DataTableColumn<PriceListSummary>[] = [
    { id: "nome", header: "Nome", cell: (list) => <span className="font-medium text-foreground">{list.name}</span> },
    { id: "tipo", header: "Tipo", cell: kindText },
    { id: "aplica", header: "Vale para", cell: (list) => APPLIES_LABELS[list.appliesTo] },
    { id: "validade", header: "Validade", cell: (list) => validityText(list.validFrom, list.validTo) },
    { id: "situacao", header: "Situação", cell: (list) => <StatusBadge active={list.active} feminine /> },
  ];
  if (canEdit) {
    columns.push({
      id: "acoes",
      header: "Ações",
      cell: (list) => (
        <span className="flex gap-1">
          <Button type="button" size="icon" variant="ghost" aria-label={`Editar ${list.name}`} onClick={() => setTarget({ kind: "edit", summary: list })}>
            <Pencil className="size-4" aria-hidden="true" />
          </Button>
          <Button type="button" size="icon" variant="ghost" aria-label={`Excluir ${list.name}`} onClick={() => setToDelete(list)}>
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </span>
      ),
    });
  }

  let body;
  if (lists.isPending) body = <ScreenState kind="loading" title="Carregando as tabelas de preço…" />;
  else if (lists.isError) body = <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void lists.refetch() }} />;
  else {
    body = (
      <DataTable<PriceListSummary>
        label="Tabelas de preço"
        columns={columns}
        rows={lists.data}
        getRowId={(list) => list.id}
        state="ready"
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma tabela de preço"
            description={canEdit
              ? "Sem tabela, a venda usa o preço do cadastro do item. Crie uma tabela de atacado, revenda ou promoção."
              : "Sem tabela, a venda usa o preço do cadastro do item."}
          />
        )}
      />
    );
  }

  return (
    <section aria-labelledby="tabelas-preco-titulo" className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 id="tabelas-preco-titulo" className="text-lg font-semibold text-foreground">Tabelas de preço</h2>
          <p className="text-sm text-muted-foreground">Preço diferente por cliente ou ocasião. A tabela do cliente vem do cadastro dele.</p>
        </div>
        {canEdit ? (
          <Button type="button" onClick={() => setTarget({ kind: "new" })}>
            <Plus className="mr-1 size-4" aria-hidden="true" />
            Nova tabela
          </Button>
        ) : null}
      </div>
      {body}
      {canEdit && target ? (
        target.kind === "edit"
          ? <EditPriceList key={target.summary.id} summary={target.summary} onClose={() => setTarget(null)} onChanged={() => void refresh()} />
          : <PriceListForm key="nova" list={null} onClose={() => setTarget(null)} onChanged={() => void refresh()} />
      ) : null}
      <ConfirmDelete
        open={toDelete !== null}
        title={`Excluir ${toDelete?.name ?? "tabela"}?`}
        description="As vendas já feitas não mudam. Clientes com esta tabela no cadastro passam a usar o preço do item."
        pending={remove.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  );
}

function EditPriceList({ summary, onClose, onChanged }: { summary: PriceListSummary; onClose: () => void; onChanged: () => void }) {
  const companyId = usePricingCompanyId();
  const detail = useQuery({ queryKey: pricingKeys.priceList(companyId, summary.id), queryFn: () => getPriceList(summary.id), staleTime: 0 });
  // FIX-REV-E: "Ficar com o atual" recomeça da tabela relida.
  const [session, setSession] = useState(0);
  // A edição parte da tabela lida agora, nunca da que ficou guardada de uma abertura anterior.
  const loading = detail.isPending || !detail.isFetchedAfterMount;
  if (loading || detail.isError) {
    return (
      <SidePanel open onOpenChange={(next) => (next ? undefined : onClose())} title={`Editar ${summary.name}`}>
        {loading
          ? <ScreenState kind="loading" title="Carregando a tabela…" />
          : <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void detail.refetch() }} />}
      </SidePanel>
    );
  }
  return <PriceListForm key={session} list={detail.data} onClose={onClose} onChanged={onChanged} onKeepCurrent={() => setSession((value) => value + 1)} />;
}

function PriceListForm({ list: loaded, onClose, onChanged, onKeepCurrent }: { list: PriceList | null; onClose: () => void; onChanged: () => void; onKeepCurrent?: () => void }) {
  const baseId = useId();
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  // FIX-REV-E: a tabela como a pessoa a abriu, parada: se ela for relida por trás, o que se digita e a versão que vai não mudam.
  const [list] = useState(loaded);
  /** Com o que se compara o que ela digitou: a tabela aberta e, depois de um 409, a relida (os campos que ela não tocou vão junto). */
  const [base, setBase] = useState(loaded);
  /** A tabela que a pessoa viu por último (muda quando um 409 mostra o que vale agora). */
  const [seen, setSeen] = useState(loaded);
  const [changed, setChanged] = useState<{ mine: ChangedRow[]; others: ChangedByOthersRow[] } | null>(null);
  const [alertTick, setAlertTick] = useState(0);
  const alertRef = useRef<HTMLDivElement>(null);
  const initial = useMemo(() => (list ? formFromList(list) : EMPTY_LIST), [list]);
  const form = useDraftForm<PriceListFormValues>({ formKey: list ? `tabela-preco:editar:${list.id}:${list.version}` : "tabela-preco:nova", initial });
  const { values, setValues } = form;
  const names = useCatalogNames();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("tabela-preco"));
  const save = useMutation({
    mutationFn: async (input: { body: PriceListBody; key: string }) => {
      if (!list || !base || !seen) return createPriceList(input.body, input.key);
      const items = input.body.kind === "fixa" ? mergedItems(input.body.items ?? [], base, seen) : null;
      // Nada mudou: vai só o nome, igual, para conferir a versão.
      const header = changedHeader(input.body, base) ?? (items ? null : { name: input.body.name });
      let { version } = seen;
      if (header) {
        const saved = await updatePriceList(list.id, { ...header, version });
        if (!items) return saved;
        // Os dados já foram: se os preços falharem, salvar de novo parte daqui.
        setSeen({ ...seen, version: saved.version });
        ({ version } = saved);
      }
      return replacePriceListItems(list.id, items ?? [], version);
    },
  });

  useEffect(() => {
    if (alertTick === 0) return;
    alertRef.current?.scrollIntoView?.({ block: "center" });
    alertRef.current?.focus({ preventScroll: true });
  }, [alertTick]);

  /** 409 de tabela que mudou: relê, põe o valor de agora só no que a pessoa não tocou e diz item por item o que mudou; ela decide. */
  const explainChanged = async (opened: PriceList, body: PriceListBody, message: string) => {
    try {
      const fresh = await queryClient.fetchQuery({ queryKey: pricingKeys.priceList(companyId, opened.id), queryFn: () => getPriceList(opened.id), staleTime: 0 });
      const texts = {
        itemName: (item: Pick<PriceListItem, "itemId" | "variantId">) => rowName(values.items.find((row) => rowKey(row) === rowKey(item)) ?? { ...item, price: "" }) + (item.variantId ? " (variação)" : ""),
        appliesTo: APPLIES_LABELS,
        validity: validityText,
      };
      const next = rebasedBody(body, opened, fresh);
      setSeen(fresh);
      setBase(fresh);
      setValues((current) => {
        const typedRows = new Map(current.items.map((row) => [rowKey(row), row]));
        const form = formFromList(next);
        return {
          ...form,
          // O preço que não mudou fica com o texto que a pessoa escreveu ("26", não "26,00").
          items: next.items.map((item, index) => {
            const row = typedRows.get(rowKey(item));
            const parsed = row ? parseMoneyToCents(row.price) : null;
            return row && parsed && "cents" in parsed && parsed.cents === item.priceCents ? row : { ...row, ...form.items[index]! };
          }),
        };
      });
      setChanged({ mine: priceListDifferences(fresh, fresh, next, texts), others: changedByOthers(fresh, opened, body, texts) });
      setProblem(message);
    } catch {
      setProblem(`${message} Não foi possível carregar os valores atuais agora; o que você digitou continua aqui.`);
    }
    setAlertTick((tick) => tick + 1);
  };

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const clearError = (key: string) => setErrors((current) => {
    if (!(key in current)) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
  const set = <K extends keyof PriceListFormValues>(key: K, value: PriceListFormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    clearError(key);
  };
  const setRowPrice = (key: string, price: string) => {
    setValues((current) => ({ ...current, items: current.items.map((row) => (rowKey(row) === key ? { ...row, price } : row)) }));
    clearError(`item:${key}`);
  };
  const rowName = (row: ItemRow) => row.name ?? names.itemName(row.itemId) ?? "Item do catálogo";
  const chosen = useMemo(() => new Set(values.items.filter((row) => !row.variantId).map((row) => row.itemId)), [values.items]);

  const close = () => form.requestClose(onClose);

  const submit = async () => {
    setProblem(null);
    setChanged(null);
    const found: Record<string, string> = {};
    const name = values.name.trim();
    if (!name) found.name = "Dê um nome à tabela.";
    let adjustmentBp: number | undefined;
    if (values.kind === "percentual") {
      const parsed = parsePercentToBp(values.adjustment, PRICING_LIMITS.adjustment);
      if ("error" in parsed) found.adjustment = parsed.error;
      else adjustmentBp = parsed.bp;
    }
    if (values.validFrom && values.validTo && values.validTo < values.validFrom) found.validTo = "O fim da validade vem antes do início.";
    const items: PriceListItem[] = [];
    if (values.kind === "fixa") {
      if (values.items.length > PRICING_LIMITS.maxPriceListItems) found.items = "A tabela aceita até 5.000 itens. Divida em mais de uma tabela.";
      for (const row of values.items) {
        const parsed = parseMoneyToCents(row.price);
        if ("error" in parsed) found[`item:${rowKey(row)}`] = parsed.error;
        else items.push({ itemId: row.itemId, ...(row.variantId ? { variantId: row.variantId } : {}), priceCents: parsed.cents });
      }
    }
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    const body: PriceListBody = {
      name,
      kind: values.kind,
      ...(adjustmentBp === undefined ? {} : { adjustmentBp }),
      appliesTo: values.appliesTo,
      ...(values.validFrom ? { validFrom: values.validFrom } : {}),
      ...(values.validTo ? { validTo: values.validTo } : {}),
      active: values.active,
      ...(values.kind === "fixa" && (items.length > 0 || list) ? { items } : {}),
    };

    try {
      await save.mutateAsync({ body, key: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      form.clearOnSave();
      toast.success("Tabela de preço salva.");
      onChanged();
      onClose();
    } catch (error) {
      const info = pricingErrorInfo(error);
      if (info.notFound && info.serverCode === "PRICE_LIST_NOT_FOUND") {
        toast.error(info.message);
        form.clearOnSave();
        onChanged();
        onClose();
        return;
      }
      if (list && info.serverCode === "PRICE_LIST_CHANGED") {
        await explainChanged(base ?? list, body, info.message);
        return;
      }
      if (info.field && info.field !== "items") setErrors({ [info.field]: info.message });
      else if (info.field === "items") setErrors({ items: info.message });
      else setProblem(info.message);
      setFocusTick((tick) => tick + 1);
    }
  };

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
      <SidePanel open onOpenChange={(next) => (next ? undefined : close())} title={list ? `Editar ${list.name}` : "Nova tabela de preço"} footer={footer}>
        <div ref={containerRef}>
          <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {problem ? (
              <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <p>{problem}</p>
                {changed ? <ChangedMeanwhile rows={changed.mine} others={changed.others} busy={save.isPending} onKeepTyped={() => void submit()} onKeepCurrent={() => { form.clearOnSave(); onKeepCurrent?.(); }} /> : null}
              </div>
            ) : null}
            <TextField id={`${baseId}-nome`} label="Nome" value={values.name} maxLength={500} placeholder="Ex.: Atacado" error={errors.name} onChange={(value) => set("name", value)} />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Tipo" id={`${baseId}-tipo`}>
                <NativeSelect id={`${baseId}-tipo`} value={values.kind} onChange={(event) => set("kind", event.target.value as PriceListKind)}>
                  <option value="percentual">Percentual sobre o preço</option>
                  <option value="fixa">Preço fixo por item</option>
                </NativeSelect>
              </Field>
              <Field label="Vale para" id={`${baseId}-aplica`}>
                <NativeSelect id={`${baseId}-aplica`} value={values.appliesTo} onChange={(event) => set("appliesTo", event.target.value as PriceListAppliesTo)}>
                  <option value="todos">Produtos e serviços</option>
                  <option value="produtos">Só produtos</option>
                  <option value="servicos">Só serviços</option>
                </NativeSelect>
              </Field>
            </div>
            {values.kind === "percentual" ? (
              <TextField
                id={`${baseId}-ajuste`}
                label="Ajuste sobre o preço do item (%)"
                value={values.adjustment}
                inputMode="decimal"
                placeholder="Ex.: -10 ou 5,5"
                help="Negativo dá desconto (−10 = 10 % mais barato); positivo acrescenta."
                error={errors.adjustment}
                onChange={(value) => set("adjustment", value)}
              />
            ) : (
              <fieldset className="space-y-3">
                <legend className="text-sm font-medium text-foreground">Itens e preços</legend>
                <p className="text-xs text-muted-foreground">Item fora da tabela usa o preço do cadastro.</p>
                <CatalogItemSearch
                  actionLabel="Adicionar"
                  exclude={chosen}
                  error={errors.items}
                  onPick={(item) => {
                    setValues((current) => ({ ...current, items: [...current.items, { itemId: item.id, name: item.name, price: centsToInput(item.salePriceCents) }] }));
                    clearError("items");
                  }}
                />
                {values.items.length > 0 ? (
                  <ul className="space-y-2" aria-label="Itens da tabela">
                    {values.items.map((row) => {
                      const key = rowKey(row);
                      const id = `${baseId}-preco-${key}`;
                      const error = errors[`item:${key}`];
                      const label = `${rowName(row)}${row.variantId ? " (variação)" : ""}`;
                      return (
                        <li key={key} className="flex items-start gap-2 rounded-md border border-border p-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <label htmlFor={id} className="block text-sm font-medium text-foreground">
                              <span className="sr-only">Preço de </span>{label}
                            </label>
                            <Input
                              id={id}
                              value={row.price}
                              inputMode="decimal"
                              aria-invalid={error ? true : undefined}
                              aria-describedby={describedBy(error && `${id}-erro`)}
                              onChange={(event) => setRowPrice(key, event.target.value)}
                            />
                            <FieldError id={`${id}-erro`} message={error} />
                          </div>
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            className="mt-6"
                            aria-label={`Tirar ${label} da tabela`}
                            onClick={() => setValues((current) => ({ ...current, items: current.items.filter((other) => rowKey(other) !== key) }))}
                          >
                            <X className="size-4" aria-hidden="true" />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </fieldset>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField id={`${baseId}-de`} type="date" label="Válida de" value={values.validFrom} onChange={(value) => set("validFrom", value)} />
              <TextField id={`${baseId}-ate`} type="date" label="Válida até" value={values.validTo} error={errors.validTo} onChange={(value) => set("validTo", value)} />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input type="checkbox" className="size-4" checked={values.active} onChange={(event) => set("active", event.target.checked)} />
              Tabela ativa
            </label>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
