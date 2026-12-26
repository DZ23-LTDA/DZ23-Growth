import { Info } from "lucide-react";
import type { ReactNode } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Skeleton } from "@/components/ui/skeleton";
import { ApiError } from "@/lib/http/ApiError";

import { metricPeriodText } from "../../../backend/shared/src/report-metric-texts";
import { originAreasText } from "../../../backend/shared/src/report-origin-labels";

import type { MetricBasis, MetricDefinition } from "./api";
import { useMetricCatalog, useMetricDefinition } from "./hooks";

/**
 * Texto geral da base, só para a métrica que ainda não tem o texto próprio (`metricPeriodText`): GOAL §9, faturamento, receita, recebido e
 * saldo não são sinônimos.
 */
export const BASIS_TEXT: Readonly<Record<MetricBasis, string>> = {
  emissao: "Data de emissão: a data do registro (na venda, a data de emissão dela).",
  competencia: "Competência: a data a que o valor pertence, mesmo que seja pago depois.",
  caixa: "Caixa: a data do recebimento ou do pagamento registrada no financeiro.",
  posicao: "Posição: um retrato numa data (o que estava em aberto ou em estoque naquele dia).",
  movimento: "Movimento: o dia em que o item entrou ou saiu do estoque.",
  composta: "Composta: cada parte usa a sua base (veja abaixo).",
};

const periodText = (key: string, basis: MetricBasis): string => metricPeriodText(key) ?? BASIS_TEXT[basis];

/** A mesma base numa palavra, para listar. */
const BASIS_NAME: Readonly<Record<MetricBasis, string>> = { emissao: "emissão", competencia: "competência", caixa: "caixa", posicao: "posição", movimento: "movimento", composta: "composta" };

const REFRESH_TEXT = {
  tempo_real_na_consulta: "Calculado na hora em que você abre o relatório.",
  retrato_do_envio: "Retrato congelado no momento do envio agendado.",
} as const;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <div className="space-y-1 text-sm text-muted-foreground">{children}</div>
    </section>
  );
}

/** As partes de uma métrica composta pelo nome do catálogo; a que o perfil não revela fica com a chave (melhor que sumir). */
function MetricComponents({ components }: { components: NonNullable<MetricDefinition["components"]> }) {
  const labels = new Map((useMetricCatalog().data ?? []).map((metric) => [metric.key, metric.label] as const));
  return (
    <ul className="list-disc space-y-0.5 pl-5">
      {components.map((component) => (
        <li key={`${component.metricKey}-${component.basis}`}>{`${labels.get(component.metricKey) ?? component.metricKey}: ${periodText(component.metricKey, component.basis)}`}</li>
      ))}
    </ul>
  );
}

function MetricInfoBody({ metric }: { metric: MetricDefinition }) {
  const bases = metric.allowedBases && metric.allowedBases.length > 1 ? metric.allowedBases : null;
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <p className="text-base font-semibold text-foreground">{metric.label}</p>
        {metric.estimate ? (
          <p className="inline-flex rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-foreground">Estimativa</p>
        ) : null}
      </div>
      <Section title="De onde vem">
        <p>{originAreasText(metric.origin.tables)}.</p>
      </Section>
      <Section title="Como é calculada">
        <p>{metric.formula}</p>
      </Section>
      <Section title="Período">
        <p>{periodText(metric.key, metric.basis)}</p>
        {metric.components && metric.components.length > 0 ? <MetricComponents components={metric.components} /> : null}
        {bases ? <p>O relatório informa a base usada. Bases possíveis: {bases.map((basis) => BASIS_NAME[basis]).join(", ")}.</p> : null}
      </Section>
      <Section title="Atualização">
        <p>{REFRESH_TEXT[metric.refresh]}</p>
      </Section>
      <Section title="Limitações">
        <ul className="list-disc space-y-0.5 pl-5">
          {metric.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
        </ul>
      </Section>
    </div>
  );
}

/** "Sobre esta métrica": origem, fórmula, período, atualização, limitações e o selo "Estimativa" da métrica do catálogo do servidor. */
export function MetricInfoPanel({ metricKey, open, onOpenChange }: { metricKey: string | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const query = useMetricDefinition(open ? metricKey : null);
  let body: ReactNode;
  if (query.isError) {
    const status = query.error instanceof ApiError ? query.error.httpStatus : undefined;
    body = status === 403 || status === 404
      ? <p className="text-sm text-muted-foreground">Esta métrica não está disponível para o seu perfil. Peça acesso a quem administra a empresa.</p>
      : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a métrica" description="Tente de novo em instantes." action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  } else if (!query.data) {
    body = <div role="status" aria-busy="true" className="space-y-2"><span className="sr-only">Carregando…</span><Skeleton className="h-5 w-2/3" /><Skeleton className="h-16 w-full" /></div>;
  } else {
    body = <MetricInfoBody metric={query.data} />;
  }
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Sobre esta métrica">
      {body}
    </SidePanel>
  );
}

/** Botão "i" de todo número: abre o painel da métrica. O nome acessível diz de qual número se fala. */
export function MetricInfoButton({ metricKey, label, onOpen }: { metricKey: string; label: string; onOpen: (metricKey: string) => void }) {
  return (
    <button
      type="button"
      aria-label={`Sobre esta métrica: ${label}`}
      onClick={() => onOpen(metricKey)}
      className="inline-flex h-[24px] w-[24px] shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Info aria-hidden="true" className="h-4 w-4" />
    </button>
  );
}
