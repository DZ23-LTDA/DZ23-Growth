import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useSearchParams } from "react-router";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAccess } from "@/features/access/useAccess";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";
import { DraftFormGuard } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import {
  PRICING_LIMITS,
  SEQUENCE_KINDS,
  bpToPercentText,
  changedNextNumbers,
  getSalesSettings,
  parsePercentToBp,
  pricingErrorInfo,
  updateSalesSettings,
  type DocumentSequenceKind,
  type SalesSettings,
  type SalesSettingsUpdate,
} from "@/features/pricing/api";
import { CommissionRulesPanel } from "@/features/pricing/CommissionRulesPanel";
import { pricingKeys } from "@/features/pricing/keys";
import { PriceListsPanel } from "@/features/pricing/PriceListsPanel";
import { ReformHelp } from "@/features/fiscal/reforma/ReformHelp";
import { PriceTaxChoice } from "@/features/pricing/PriceTaxChoice";
import { usePricingCompanyId } from "@/features/pricing/pricing-hooks";
import { TextField } from "@/features/pricing/pricing-ui";
import { SalespeoplePanel } from "@/features/pricing/SalespeoplePanel";
import { usePageTitle } from "@/hooks/usePageTitle";

const TABS = [
  { id: "tabelas", label: "Tabelas de preço" },
  { id: "vendedores", label: "Vendedores" },
  { id: "comissoes", label: "Regras de comissão" },
  { id: "numeracao", label: "Numeração e padrões" },
  { id: "impostos", label: "Preço e impostos" },
] as const;
type SalesSettingsTab = (typeof TABS)[number]["id"];

const SEQUENCE_LABELS: Record<DocumentSequenceKind, string> = {
  orcamento: "Próximo número de orçamento",
  pedido: "Próximo número de pedido",
  venda: "Próximo número de venda",
  contrato: "Próximo número de contrato",
};

function isTab(value: string | null): value is SalesSettingsTab {
  return TABS.some((tab) => tab.id === value);
}

/**
 * F2-G4 — Configurações › Vendas: tabelas de preço, vendedores, regras de comissão e numeração e
 * padrões, consumindo a API da C3. Quem vê as configurações consulta; gravar exige
 * `settings.edit` (regras de comissão: também `commissions.approve`), igual ao servidor. Cada aba
 * só consulta o que o perfil pode ler, em vez de mostrar erro 403.
 */
export function SalesSettingsPage() {
  usePageTitle("Configurações de vendas");
  const { can } = useAccess();
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("aba");
  const tab: SalesSettingsTab = isTab(requested) ? requested : "tabelas";

  if (!can("settings", "view")) {
    return (
      <ScreenState
        kind="forbidden"
        title="Sem permissão para ver as configurações de vendas"
        description="Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis."
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    );
  }

  const canEditSettings = can("settings", "edit");
  const canReadLists = can("sales", "view") || can("products", "view");
  const canReadRules = can("commissions", "view");
  const canEditRules = canEditSettings && can("commissions", "approve");

  const changeTab = (value: string) => {
    const next = new URLSearchParams(searchParams);
    next.set("aba", value);
    setSearchParams(next, { replace: true });
  };

  const noListAccess = (title: string) => (
    <ScreenState
      kind="forbidden"
      headingLevel="h2"
      title={title}
      description="O seu perfil não inclui vendas nem produtos. Peça acesso a quem administra a empresa."
    />
  );

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <PageHeader
        title="Vendas"
        description="Tabelas de preço, vendedores, comissões e a numeração de orçamentos, pedidos, vendas e contratos."
      />
      {!canEditSettings ? (
        <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">
          Você pode consultar, mas não alterar: mudar estas configurações exige a permissão “Configurações: editar”.
        </p>
      ) : null}
      <Tabs value={tab} onValueChange={changeTab}>
        {/* F2-J1: em tela estreita as abas quebram linha (rolagem lateral reprova o gate de 390 px). */}
        <div>
          <TabsList className="h-auto w-full flex-wrap justify-start rounded-none border-b bg-transparent p-0">
            {TABS.map((item) => (
              <TabsTrigger
                key={item.id}
                value={item.id}
                className="rounded-none border-b-2 border-transparent px-3 py-2 data-[state=active]:border-primary data-[state=active]:shadow-none sm:px-4"
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <TabsContent value="tabelas" className="mt-4">
          {canReadLists ? <PriceListsPanel canEdit={canEditSettings} /> : noListAccess("Sem acesso às tabelas de preço")}
        </TabsContent>
        <TabsContent value="vendedores" className="mt-4">
          {canReadLists ? <SalespeoplePanel canEdit={canEditSettings} /> : noListAccess("Sem acesso aos vendedores")}
        </TabsContent>
        <TabsContent value="comissoes" className="mt-4">
          {canReadRules ? (
            <CommissionRulesPanel canEdit={canEditRules} />
          ) : (
            <ScreenState
              kind="forbidden"
              headingLevel="h2"
              title="Sem acesso às regras de comissão"
              description="O seu perfil não inclui comissões. Peça acesso a quem administra a empresa."
            />
          )}
        </TabsContent>
        <TabsContent value="numeracao" className="mt-4">
          {canEditSettings ? (
            <NumberingPanel />
          ) : (
            <ScreenState
              kind="forbidden"
              headingLevel="h2"
              title="Sem acesso à numeração"
              description="A numeração e os padrões de venda ficam com quem edita as configurações."
            />
          )}
        </TabsContent>
        <TabsContent value="impostos" className="mt-4 space-y-4">
          <ReformHelp />
          {canEditSettings ? (
            <PriceTaxChoice />
          ) : (
            <ScreenState
              kind="forbidden"
              headingLevel="h2"
              title="Sem acesso a preço e impostos"
              description="Esta escolha fica com quem edita as configurações."
            />
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

function NumberingPanel() {
  const companyId = usePricingCompanyId();
  const settings = useQuery({ queryKey: pricingKeys.settings(companyId), queryFn: getSalesSettings });
  if (settings.isPending) return <ScreenState kind="loading" title="Carregando a numeração e os padrões…" />;
  if (settings.isError) {
    return <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => void settings.refetch() }} />;
  }
  return <NumberingForm settings={settings.data} />;
}

interface NumberingValues {
  nextNumbers: Record<DocumentSequenceKind, string>;
  validityDays: string;
  installments: string;
  intervalDays: string;
  maxDiscount: string;
  quoteFooter: string;
}

function valuesFromSettings(settings: SalesSettings): NumberingValues {
  return {
    nextNumbers: {
      orcamento: String(settings.nextNumbers.orcamento),
      pedido: String(settings.nextNumbers.pedido),
      venda: String(settings.nextNumbers.venda),
      contrato: String(settings.nextNumbers.contrato),
    },
    validityDays: String(settings.defaultValidityDays),
    installments: String(settings.defaultInstallments),
    intervalDays: String(settings.defaultIntervalDays),
    maxDiscount: bpToPercentText(settings.maxDiscountBp),
    quoteFooter: settings.quoteFooter ?? "",
  };
}

/** Inteiro de `min` a `max`, ou a mensagem do problema. */
function parseWhole(text: string, min: number, max: number): { value: number } | { error: string } {
  const raw = text.trim();
  if (!/^\d+$/u.test(raw)) return { error: "Digite um número inteiro." };
  const value = Number(raw);
  if (value < min || value > max) return { error: `Use de ${min.toLocaleString("pt-BR")} a ${max.toLocaleString("pt-BR")}.` };
  return { value };
}

function NumberingForm({ settings }: { settings: SalesSettings }) {
  const baseId = useId();
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const initial = useMemo(() => valuesFromSettings(settings), [settings]);
  const form = useDraftForm<NumberingValues>({ formKey: "vendas:numeracao-e-padroes", initial });
  const { values, setValues } = form;
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);
  const containerRef = useRef<HTMLFormElement>(null);
  const save = useMutation({ mutationFn: (body: SalesSettingsUpdate) => updateSalesSettings(body) });

  useEffect(() => {
    if (focusTick === 0) return;
    containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [role="alert"]')?.focus();
  }, [focusTick]);

  const clearError = (key: string) => setErrors((current) => {
    if (!(key in current)) return current;
    const next = { ...current };
    delete next[key];
    return next;
  });
  const set = <K extends Exclude<keyof NumberingValues, "nextNumbers">>(key: K, value: NumberingValues[K]) => {
    setValues((current) => ({ ...current, [key]: value }));
    clearError(key);
  };
  const setNumber = (kind: DocumentSequenceKind, value: string) => {
    setValues((current) => ({ ...current, nextNumbers: { ...current.nextNumbers, [kind]: value } }));
    clearError(`next:${kind}`);
  };

  const submit = async () => {
    setProblem(null);
    const found: Record<string, string> = {};
    const body: SalesSettingsUpdate = {};

    const numbers = changedNextNumbers(settings.nextNumbers, values.nextNumbers);
    for (const [kind, message] of Object.entries(numbers.errors)) found[`next:${kind}`] = message;
    if (Object.keys(numbers.changes).length > 0) body.nextNumbers = numbers.changes;

    const whole = (key: "validityDays" | "installments" | "intervalDays", min: number, max: number, current: number, target: "defaultValidityDays" | "defaultInstallments" | "defaultIntervalDays") => {
      const parsed = parseWhole(values[key], min, max);
      if ("error" in parsed) found[key] = parsed.error;
      else if (parsed.value !== current) body[target] = parsed.value;
    };
    whole("validityDays", 1, PRICING_LIMITS.maxValidityDays, settings.defaultValidityDays, "defaultValidityDays");
    whole("installments", 1, PRICING_LIMITS.maxInstallments, settings.defaultInstallments, "defaultInstallments");
    whole("intervalDays", 0, PRICING_LIMITS.maxIntervalDays, settings.defaultIntervalDays, "defaultIntervalDays");

    const discount = parsePercentToBp(values.maxDiscount, PRICING_LIMITS.percent);
    if ("error" in discount) found.maxDiscount = discount.error;
    else if (discount.bp !== settings.maxDiscountBp) body.maxDiscountBp = discount.bp;

    const footer = values.quoteFooter.trim();
    if (footer.length > PRICING_LIMITS.maxQuoteFooter) found.quoteFooter = "Use até 10.000 caracteres.";
    else if (footer !== (settings.quoteFooter ?? "")) body.quoteFooter = footer || null;

    if (Object.keys(found).length > 0) {
      setErrors(found);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setErrors({});
    if (Object.keys(body).length === 0) {
      toast.success("Nada mudou: as configurações já estão assim.");
      return;
    }
    try {
      const saved = await save.mutateAsync(body);
      form.clearOnSave();
      queryClient.setQueryData(pricingKeys.settings(companyId), saved);
      toast.success("Configurações de venda salvas.");
    } catch (error) {
      const info = pricingErrorInfo(error);
      setProblem(info.message);
      if (info.field === "nextNumbers") void queryClient.invalidateQueries({ queryKey: pricingKeys.settings(companyId) });
      setFocusTick((tick) => tick + 1);
    }
  };

  const numberField = (kind: DocumentSequenceKind) => (
    <TextField
      key={kind}
      id={`${baseId}-proximo-${kind}`}
      label={SEQUENCE_LABELS[kind]}
      value={values.nextNumbers[kind]}
      inputMode="numeric"
      help={`Atual: ${settings.nextNumbers[kind]}. Só pode aumentar.`}
      error={errors[`next:${kind}`]}
      onChange={(value) => setNumber(kind, value)}
    />
  );

  const footerErrorId = `${baseId}-rodape-erro`;
  return (
    <>
      <form
        ref={containerRef}
        aria-label="Numeração e padrões"
        noValidate
        className="space-y-6"
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        {problem ? <p role="alert" tabIndex={-1} className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
        <fieldset className="space-y-3">
          <legend className="text-base font-semibold text-foreground">Próximos números</legend>
          <p className="text-sm text-muted-foreground">O sistema numera sozinho, sem pular. Para continuar a numeração de outro sistema, aumente aqui. Voltar não é possível.</p>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{SEQUENCE_KINDS.map(numberField)}</div>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="text-base font-semibold text-foreground">Padrões da venda</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField id={`${baseId}-validade`} label="Validade padrão do orçamento (dias)" value={values.validityDays} inputMode="numeric" error={errors.validityDays} onChange={(value) => set("validityDays", value)} />
            <TextField id={`${baseId}-parcelas`} label="Parcelas padrão" value={values.installments} inputMode="numeric" help="1 = à vista." error={errors.installments} onChange={(value) => set("installments", value)} />
            <TextField id={`${baseId}-intervalo`} label="Intervalo entre parcelas (dias)" value={values.intervalDays} inputMode="numeric" error={errors.intervalDays} onChange={(value) => set("intervalDays", value)} />
            <TextField
              id={`${baseId}-desconto`}
              label="Desconto máximo sem aprovação (%)"
              value={values.maxDiscount}
              inputMode="decimal"
              help="Acima disso, a venda precisa de quem aprova descontos."
              error={errors.maxDiscount}
              onChange={(value) => set("maxDiscount", value)}
            />
          </div>
          <div className="space-y-1">
            <Field label="Rodapé do orçamento" id={`${baseId}-rodape`}>
              <Textarea
                id={`${baseId}-rodape`}
                value={values.quoteFooter}
                rows={3}
                maxLength={PRICING_LIMITS.maxQuoteFooter}
                aria-invalid={errors.quoteFooter ? true : undefined}
                aria-describedby={describedBy(errors.quoteFooter && footerErrorId)}
                onChange={(event) => set("quoteFooter", event.target.value)}
              />
            </Field>
            <FieldError id={footerErrorId} message={errors.quoteFooter} />
          </div>
        </fieldset>
        <div className="flex justify-end">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Salvar
          </Button>
        </div>
      </form>
      <DraftFormGuard form={form} />
    </>
  );
}
