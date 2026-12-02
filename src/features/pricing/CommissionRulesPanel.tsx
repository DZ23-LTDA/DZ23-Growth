import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { draftSignature, useDraftForm } from "@/features/drafts/useDraftForm";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import {
  PRICING_LIMITS,
  bpToPercentText,
  commissionPreview,
  createCommissionRule,
  deleteCommissionRule,
  formatPercent,
  listCommissionRules,
  listSalespeople,
  parsePercentToBp,
  pricingErrorInfo,
  updateCommissionRule,
  type CommissionBase,
  type CommissionRule,
  type CommissionRuleBody,
  type CommissionRuleScope,
} from "./api";
import { pricingKeys } from "./keys";
import { useCatalogNames, usePricingCompanyId, validityText } from "./pricing-hooks";
import { CatalogItemSearch, ConfirmDelete, StatusBadge, TextField } from "./pricing-ui";

export interface CommissionRulesPanelProps {
  /** Gravar regra exige configurações: editar e comissões: aprovar (o servidor confere de novo). */
  canEdit: boolean;
}

const BASE_LABELS: Record<CommissionBase, string> = { faturamento: "Faturamento", recebimento: "Recebimento" };

interface RuleFormValues {
  salespersonId: string;
  scope: CommissionRuleScope;
  categoryId: string;
  itemId: string;
  itemName: string;
  percent: string;
  base: CommissionBase;
  validFrom: string;
  validTo: string;
  active: boolean;
}

const EMPTY_RULE: RuleFormValues = {
  salespersonId: "", scope: "geral", categoryId: "", itemId: "", itemName: "", percent: "", base: "faturamento", validFrom: "", validTo: "", active: true,
};

function formFromRule(rule: CommissionRule, itemName: string | undefined): RuleFormValues {
  return {
    salespersonId: rule.salespersonId ?? "",
    scope: rule.scope,
    categoryId: rule.categoryId ?? "",
    itemId: rule.itemId ?? "",
    itemName: itemName ?? "",
    percent: bpToPercentText(rule.percentBp),
    base: rule.base,
    validFrom: rule.validFrom ?? "",
    validTo: rule.validTo ?? "",
    active: rule.active,
  };
}

type RuleTarget = { kind: "new" } | { kind: "edit"; rule: CommissionRule };

/**
 * F2-G4 — Configurações › Vendas › Regras de comissão: geral, por categoria ou por item; base
 * faturamento ou recebimento; com a prévia "Numa venda de R$ 1.000,00 deste item, a comissão seria
 * R$ 50,00." A lista vem filtrada pelo servidor (vendedor "só os seus" vê as regras dele e as de
 * todos); regra de outro vendedor responde 404 (FIX6) e a tela trata como "sumiu": avisa e recarrega.
 */
export function CommissionRulesPanel({ canEdit }: CommissionRulesPanelProps) {
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const rules = useQuery({ queryKey: pricingKeys.commissionRules(companyId), queryFn: listCommissionRules });
  const salespeople = useQuery({ queryKey: pricingKeys.salespeople(companyId), queryFn: listSalespeople, retry: false });
  const names = useCatalogNames();
  const [target, setTarget] = useState<RuleTarget | null>(null);
  const [toDelete, setToDelete] = useState<CommissionRule | null>(null);

  const refresh = () => queryClient.invalidateQueries({ queryKey: pricingKeys.commissionRules(companyId) });
  const remove = useMutation({ mutationFn: (id: string) => deleteCommissionRule(id) });

  const salespersonName = (id: string | null) => {
    if (id === null) return "Todos os vendedores";
    return salespeople.data?.find((person) => person.id === id)?.name ?? "Vendedor";
  };
  const scopeText = (rule: CommissionRule) => {
    if (rule.scope === "item") return `Item: ${names.itemName(rule.itemId) ?? "item do catálogo"}`;
    if (rule.scope === "categoria") return `Categoria: ${names.categoryName(rule.categoryId) ?? "categoria do catálogo"}`;
    return "Todos os itens";
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    try {
      await remove.mutateAsync(toDelete.id);
      toast.success("Regra de comissão excluída.");
    } catch (error) {
      toast.error(pricingErrorInfo(error).message);
    } finally {
      setToDelete(null);
      void refresh();
    }
  };

  const columns: DataTableColumn<CommissionRule>[] = [
    { id: "vendedor", header: "Vendedor", cell: (rule) => salespersonName(rule.salespersonId) },
    { id: "alcance", header: "Vale para", cell: scopeText },
    { id: "percentual", header: "Comissão", cell: (rule) => formatPercent(rule.percentBp), className: "tabular-nums" },
    { id: "base", header: "Base", cell: (rule) => BASE_LABELS[rule.base] },
    { id: "validade", header: "Validade", cell: (rule) => validityText(rule.validFrom, rule.validTo) },
    { id: "situacao", header: "Situação", cell: (rule) => <StatusBadge active={rule.active} feminine /> },
  ];
  if (canEdit) {
    columns.push({
      id: "acoes",
      header: "Ações",
      cell: (rule) => {
        const name = `${salespersonName(rule.salespersonId)}, ${scopeText(rule)}`;
        return (
          <span className="flex gap-1">
            <Button type="button" size="icon" variant="ghost" aria-label={`Editar regra de ${name}`} onClick={() => setTarget({ kind: "edit", rule })}>
              <Pencil className="size-4" aria-hidden="true" />
            </Button>
            <Button type="button" size="icon" variant="ghost" aria-label={`Excluir regra de ${name}`} onClick={() => setToDelete(rule)}>
              <Trash2 className="size-4" aria-hidden="true" />
            </Button>
          </span>
        );
      },
    });
  }

  let body;
  if (rules.isPending) body = <ScreenState kind="loading" title="Carregando as regras de comissão…" />;
  else if (rules.isError) body = <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void rules.refetch() }} />;
  else {
    body = (
      <DataTable<CommissionRule>
        label="Regras de comissão"
        columns={columns}
        rows={rules.data}
        getRowId={(rule) => rule.id}
        state="ready"
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma regra de comissão"
            description={canEdit
              ? "Sem regra, vale a comissão padrão de cada vendedor. Crie uma regra geral, por categoria ou por item."
              : "Sem regra, vale a comissão padrão de cada vendedor."}
          />
        )}
      />
    );
  }

  return (
    <section aria-labelledby="regras-comissao-titulo" className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h2 id="regras-comissao-titulo" className="text-lg font-semibold text-foreground">Regras de comissão</h2>
          <p className="text-sm text-muted-foreground">
            A regra mais específica vence: item, depois categoria, depois geral. A regra do vendedor vence a de todos.
          </p>
        </div>
        {canEdit ? (
          <Button type="button" onClick={() => setTarget({ kind: "new" })}>
            <Plus className="mr-1 size-4" aria-hidden="true" />
            Nova regra
          </Button>
        ) : null}
      </div>
      {body}
      {canEdit && target ? (
        <CommissionRuleForm
          key={target.kind === "edit" ? target.rule.id : "nova"}
          target={target}
          salespeople={salespeople.data ?? []}
          categories={names.categories}
          itemName={target.kind === "edit" ? names.itemName(target.rule.itemId) : undefined}
          onClose={() => setTarget(null)}
          onChanged={() => void refresh()}
        />
      ) : null}
      <ConfirmDelete
        open={toDelete !== null}
        title="Excluir regra de comissão?"
        description="As vendas já fechadas não mudam. As próximas usam a regra seguinte que valer (ou a comissão padrão do vendedor)."
        pending={remove.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </section>
  );
}

interface CommissionRuleFormProps {
  target: RuleTarget;
  salespeople: ReadonlyArray<{ id: string; name: string; active: boolean }>;
  categories: ReadonlyArray<{ id: string; name: string }>;
  itemName: string | undefined;
  onClose: () => void;
  onChanged: () => void;
}

function CommissionRuleForm({ target, salespeople, categories, itemName, onClose, onChanged }: CommissionRuleFormProps) {
  const baseId = useId();
  const editing = target.kind === "edit" ? target.rule : null;
  const initial = useMemo(() => (editing ? formFromRule(editing, itemName) : EMPTY_RULE), [editing, itemName]);
  const form = useDraftForm<RuleFormValues>({ formKey: editing ? `regra-comissao:editar:${editing.id}` : "regra-comissao:nova", initial });
  const { values, setValues } = form;
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const keeper = useRef(createIdempotencyKeeper("regra-comissao"));
  const save = useMutation({
    mutationFn: (input: { body: CommissionRuleBody; key: string }) =>
      editing
        ? updateCommissionRule(editing.id, {
            ...input.body,
            categoryId: input.body.categoryId ?? null,
            itemId: input.body.itemId ?? null,
            validFrom: input.body.validFrom ?? null,
            validTo: input.body.validTo ?? null,
          })
        : createCommissionRule(input.body, input.key),
  });

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusTick]);

  const set = <K extends keyof RuleFormValues>(key: K, value: RuleFormValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  };

  const percent = parsePercentToBp(values.percent, PRICING_LIMITS.percent);
  // Na tela, "R$" fica grudado no valor (não quebra a linha entre o símbolo e o número).
  const preview = "bp" in percent
    ? commissionPreview({ scope: values.scope, percentBp: percent.bp, base: values.base }).replace(/R\$ /gu, "R$\u00a0")
    : null;
  const close = () => form.requestClose(onClose);

  const submit = async () => {
    setProblem(null);
    const found: Record<string, string> = {};
    if ("error" in percent) found.percent = percent.error;
    if (values.scope === "item" && !values.itemId) found.itemId = "Escolha o item da regra.";
    if (values.scope === "categoria" && !values.categoryId) found.categoryId = "Escolha a categoria da regra.";
    if (values.validFrom && values.validTo && values.validTo < values.validFrom) found.validTo = "O fim da validade vem antes do início.";
    if (Object.keys(found).length > 0 || !("bp" in percent)) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    const body: CommissionRuleBody = {
      salespersonId: values.salespersonId || null,
      scope: values.scope,
      ...(values.scope === "categoria" ? { categoryId: values.categoryId } : {}),
      ...(values.scope === "item" ? { itemId: values.itemId } : {}),
      percentBp: percent.bp,
      base: values.base,
      ...(values.validFrom ? { validFrom: values.validFrom } : {}),
      ...(values.validTo ? { validTo: values.validTo } : {}),
      active: values.active,
    };
    try {
      await save.mutateAsync({ body, key: keeper.current.keyFor(draftSignature(body)) });
      keeper.current.reset();
      form.clearOnSave();
      toast.success("Regra de comissão salva.");
      onChanged();
      onClose();
    } catch (error) {
      const info = pricingErrorInfo(error);
      if (info.notFound) {
        toast.error(info.message);
        form.clearOnSave();
        onChanged();
        onClose();
        return;
      }
      if (info.field) setErrors({ [info.field]: info.message });
      else setProblem(info.message);
      setFocusTick((tick) => tick + 1);
    }
  };

  const errorId = (key: string) => `${baseId}-${key}-erro`;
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
      <SidePanel open onOpenChange={(next) => (next ? undefined : close())} title={editing ? "Editar regra de comissão" : "Nova regra de comissão"} footer={footer}>
        <div ref={containerRef}>
          <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
            <div className="space-y-1">
              <Field label="Vendedor" id={`${baseId}-vendedor`}>
                <NativeSelect
                  id={`${baseId}-vendedor`}
                  value={values.salespersonId}
                  aria-invalid={errors.salespersonId ? true : undefined}
                  aria-describedby={describedBy(errors.salespersonId && errorId("salespersonId"))}
                  onChange={(event) => set("salespersonId", event.target.value)}
                >
                  <option value="">Todos os vendedores</option>
                  {salespeople.filter((person) => person.active || person.id === values.salespersonId).map((person) => (
                    <option key={person.id} value={person.id}>{person.name}</option>
                  ))}
                </NativeSelect>
              </Field>
              <FieldError id={errorId("salespersonId")} message={errors.salespersonId} />
            </div>
            <Field label="Vale para" id={`${baseId}-alcance`}>
              <NativeSelect id={`${baseId}-alcance`} value={values.scope} onChange={(event) => set("scope", event.target.value as CommissionRuleScope)}>
                <option value="geral">Todos os itens</option>
                <option value="categoria">Uma categoria</option>
                <option value="item">Um item</option>
              </NativeSelect>
            </Field>
            {values.scope === "categoria" ? (
              <div className="space-y-1">
                <Field label="Categoria" id={`${baseId}-categoria`}>
                  <NativeSelect
                    id={`${baseId}-categoria`}
                    value={values.categoryId}
                    aria-invalid={errors.categoryId ? true : undefined}
                    aria-describedby={describedBy(errors.categoryId && errorId("categoryId"))}
                    onChange={(event) => set("categoryId", event.target.value)}
                  >
                    <option value="">Escolha a categoria</option>
                    {categories.map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
                  </NativeSelect>
                </Field>
                <FieldError id={errorId("categoryId")} message={errors.categoryId} />
              </div>
            ) : null}
            {values.scope === "item" ? (
              values.itemId ? (
                <div className="flex items-center justify-between gap-3 rounded-md border border-border p-3">
                  <p className="text-sm">
                    <span className="text-muted-foreground">Item: </span>
                    <span className="font-medium text-foreground">{values.itemName || "item do catálogo"}</span>
                  </p>
                  <Button type="button" size="sm" variant="outline" onClick={() => setValues((current) => ({ ...current, itemId: "", itemName: "" }))}>
                    Trocar item
                  </Button>
                </div>
              ) : (
                <CatalogItemSearch
                  actionLabel="Escolher"
                  error={errors.itemId}
                  onPick={(item) => {
                    setValues((current) => ({ ...current, itemId: item.id, itemName: item.name }));
                    setErrors((current) => { const next = { ...current }; delete next.itemId; return next; });
                  }}
                />
              )
            ) : null}
            <TextField
              id={`${baseId}-percentual`}
              label="Comissão (%)"
              value={values.percent}
              inputMode="decimal"
              placeholder="Ex.: 5 ou 2,5"
              error={errors.percent}
              onChange={(value) => set("percent", value)}
            />
            <p aria-live="polite" className="rounded-md bg-muted px-3 py-2 text-sm text-foreground">
              {preview ?? "Digite o percentual para ver quanto a regra paga numa venda de R$ 1.000,00."}
            </p>
            <Field label="Base" id={`${baseId}-base`}>
              <NativeSelect id={`${baseId}-base`} value={values.base} onChange={(event) => set("base", event.target.value as CommissionBase)}>
                <option value="faturamento">Faturamento (quando a venda é confirmada)</option>
                <option value="recebimento">Recebimento (quando o cliente paga)</option>
              </NativeSelect>
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField id={`${baseId}-de`} type="date" label="Válida de" value={values.validFrom} onChange={(value) => set("validFrom", value)} />
              <TextField id={`${baseId}-ate`} type="date" label="Válida até" value={values.validTo} error={errors.validTo} onChange={(value) => set("validTo", value)} />
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <input type="checkbox" className="size-4" checked={values.active} onChange={(event) => set("active", event.target.checked)} />
              Regra ativa
            </label>
          </form>
        </div>
      </SidePanel>
      <DraftFormGuard form={form} />
    </>
  );
}
