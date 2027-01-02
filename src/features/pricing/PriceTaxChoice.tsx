import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { describedBy } from "@/features/catalog/catalog-form";
import { formatBRL, fromCents } from "@/lib/money";

import type { CommissionTaxBase, PriceTaxGuide, PriceTaxMode } from "../../../backend/shared/src/price-tax";
import { getPriceTaxGuide, getSalesSettings, pricingErrorInfo, updateSalesSettings, type SalesSettings, type SalesSettingsUpdate } from "./api";
import { pricingKeys } from "./keys";
import { usePricingCompanyId } from "./pricing-hooks";

/**
 * R27-C6 — Configurações › Vendas › Preço e impostos: o preço cadastrado já tem CBS e IBS, ou eles somam na cobrança? O exemplo, a trava e o
 * que não muda chegam prontos do servidor; a tela não calcula imposto. Quem não cobra CBS e IBS por fora do preço não vê a pergunta.
 */
export function PriceTaxChoice() {
  const companyId = usePricingCompanyId();
  const settings = useQuery({ queryKey: pricingKeys.settings(companyId), queryFn: getSalesSettings });
  const guide = useQuery({ queryKey: pricingKeys.priceTaxGuide(companyId), queryFn: getPriceTaxGuide });
  if (settings.isPending || guide.isPending) return <ScreenState kind="loading" title="Carregando preço e impostos…" />;
  if (settings.isError || guide.isError) {
    return <ScreenState kind="error" headingLevel="h2" action={{ label: "Tentar de novo", onClick: () => { void settings.refetch(); void guide.refetch(); } }} />;
  }
  if (!guide.data.applies) {
    return <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm text-foreground">Para a sua empresa nada muda: o cliente paga o preço cadastrado.</p>;
  }
  return <ChoiceForm settings={settings.data} guide={guide.data} />;
}

const brl = (cents: number) => formatBRL(fromCents(cents));
const count = (n: number, one: string, many: string, none: string) => (n === 0 ? none : `${n.toLocaleString("pt-BR")} ${n === 1 ? one : many}`);

function unchangedText({ openQuotes, contracts, priceLists }: PriceTaxGuide["unchanged"]): string {
  return [
    `${count(openQuotes, "orçamento ou pedido aberto", "orçamentos e pedidos abertos", "nenhum orçamento ou pedido aberto")}, `,
    `${count(contracts, "contrato", "contratos", "nenhum contrato")} e `,
    count(priceLists, "tabela de preço com escolha própria", "tabelas de preço com escolha própria", "nenhuma tabela de preço com escolha própria"),
  ].join("");
}

function Example({ label, rows }: { label: string; rows: ReadonlyArray<readonly [string, number]> }) {
  return (
    <div role="group" aria-label={label}>
      <dl className="grid max-w-sm grid-cols-[1fr_auto] gap-x-4 gap-y-1 rounded-md bg-muted px-3 py-2 text-sm">
        {rows.map(([name, cents]) => (
          <div key={name} className="contents">
            <dt className="text-foreground">{name}</dt>
            <dd className="text-right font-medium tabular-nums text-foreground">{brl(cents)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ChoiceForm({ settings, guide }: { settings: SalesSettings; guide: PriceTaxGuide }) {
  const baseId = useId();
  const companyId = usePricingCompanyId();
  const queryClient = useQueryClient();
  const savedMode = settings.priceTaxMode ?? "inclui";
  const savedBase = settings.commissionTaxBase ?? "combinado";
  const [mode, setMode] = useState<PriceTaxMode>(savedMode);
  const [base, setBase] = useState<CommissionTaxBase>(savedBase);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = useMutation({ mutationFn: (body: SalesSettingsUpdate) => updateSalesSettings(body) });
  const { example, onTop } = guide;
  const changed = mode !== savedMode || base !== savedBase;

  const send = async () => {
    setProblem(null);
    try {
      const saved = await save.mutateAsync({ ...(mode === savedMode ? {} : { priceTaxMode: mode }), ...(base === savedBase ? {} : { commissionTaxBase: base }) });
      queryClient.setQueryData(pricingKeys.settings(companyId), saved);
      toast.success("Preço e impostos salvos. Valem para as próximas vendas.");
    } catch (error) {
      setProblem(pricingErrorInfo(error).message);
    }
  };

  const option = (group: string, value: string, title: string, options: { hint?: string; disabled?: boolean; reason?: string | null } = {}) => {
    const id = `${baseId}-${group}-${value}`;
    return (
      <div className="flex items-start gap-2">
        <RadioGroupItem id={id} value={value} className="mt-0.5" disabled={options.disabled} aria-describedby={describedBy(options.hint && `${id}-ajuda`, options.reason && `${id}-motivo`)} />
        <div className="space-y-1">
          <Label htmlFor={id}>{title}</Label>
          {options.hint ? <p id={`${id}-ajuda`} className="text-sm text-muted-foreground">{options.hint}</p> : null}
          {options.reason ? <p id={`${id}-motivo`} className="text-sm text-foreground">{options.reason}</p> : null}
        </div>
      </div>
    );
  };

  return (
    <form
      aria-label="Preço e impostos"
      className="space-y-6"
      onSubmit={(event) => { event.preventDefault(); if (mode !== savedMode) setConfirming(true); else void send(); }}
    >
      {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
      <fieldset className="space-y-3">
        <legend className="text-base font-semibold text-foreground">O preço que você cadastra já tem CBS e IBS?</legend>
        <p className="text-sm text-muted-foreground">CBS e IBS são os impostos novos sobre a venda. Enquanto a cobrança dos dois não começa, eles aparecem na nota só como informação e não mudam o que o cliente paga.</p>
        <RadioGroup value={mode} onValueChange={(value) => setMode(value as PriceTaxMode)} aria-label="O preço que você cadastra já tem CBS e IBS?" className="gap-5 lg:grid-cols-2">
          <div className="space-y-2">
            {option("preco", "inclui", "Sim, já está no preço (recomendado)", { hint: "O cliente paga exatamente o preço anunciado." })}
            {example ? <Example label="Exemplo com o imposto já no preço" rows={[["Preço anunciado", example.priceCents], ["CBS e IBS, dentro do preço", example.includedTaxesCents], ["Total que o cliente paga", example.priceCents], ["Fica para a empresa, antes dos outros impostos", example.includedNetCents]]} /> : null}
          </div>
          <div className="space-y-2">
            {option("preco", "sem", "Não, somar na hora de cobrar", { hint: "O imposto entra por cima do preço anunciado. No caixa vale sempre o preço final. Para consumidor, anuncie o total à vista.", disabled: !onTop.available && savedMode !== "sem", reason: onTop.reason })}
            {example ? <Example label="Exemplo somando o imposto na cobrança" rows={[["Preço anunciado", example.priceCents], ["CBS e IBS, por cima do preço", example.onTopPayableCents - example.priceCents], ["Total que o cliente paga", example.onTopPayableCents], ["Fica para a empresa, antes dos outros impostos", example.priceCents]]} /> : null}
          </div>
        </RadioGroup>
        {example ? <p className="text-sm text-muted-foreground">Exemplo com ICMS de {example.icmsPercent}%. Na sua venda, o DZ23 usa os impostos de cada produto ou serviço.</p> : null}
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="text-base font-semibold text-foreground">Comissão dos vendedores</legend>
        <RadioGroup value={base} onValueChange={(value) => setBase(value as CommissionTaxBase)} aria-label="Comissão dos vendedores">
          {option("comissao", "combinado", "Sobre o valor combinado", { hint: "O preço acertado com o cliente, sem o imposto somado na cobrança." })}
          {option("comissao", "sem_cbs_ibs", "Sobre o valor sem CBS e IBS", { hint: "Quando o imposto já está no preço, ele sai da conta da comissão." })}
        </RadioGroup>
      </fieldset>
      <div className="flex justify-end">
        <Button type="submit" disabled={!changed || save.isPending}>
          {save.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Salvar
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Trocar como o preço é cobrado?"
        description={`Vale só para o que for criado daqui em diante. Continuam como estão: ${unchangedText(guide.unchanged)}. Vendas e notas já feitas nunca mudam.`}
        confirmLabel="Trocar"
        onConfirm={() => void send()}
      />
    </form>
  );
}
