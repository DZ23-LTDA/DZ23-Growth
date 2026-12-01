import { Link } from "react-router";

import { Button } from "@/components/ui/button";

export type MetricStatus = "ok" | "zero" | "indisponivel" | "nao_configurado" | "desatualizado";
export type MetricFormat = "brl" | "int" | "pct";

export interface MetricAction {
  label: string;
  /** Rota interna (vira link). */
  to?: string;
  /** Ação no lugar (vira botão). */
  onClick?: () => void;
}

export interface MetricValueProps {
  status: MetricStatus;
  value?: number;
  format: MetricFormat;
  /** De onde vem o número; aparece em `title` como "Fonte: …" (A12). */
  source: string;
  /** ISO 8601 da última atualização (usado em `desatualizado`). */
  updatedAt?: string;
  action?: MetricAction;
}

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const INT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const PCT = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });

function formatValue(value: number, format: MetricFormat): string {
  if (format === "brl") return BRL.format(value);
  if (format === "int") return INT.format(value);
  return `${PCT.format(value)}%`;
}

function minutesSince(iso: string | undefined): number | null {
  if (!iso) return null;
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  return Math.max(0, Math.floor((Date.now() - time) / 60_000));
}

function ActionControl({ action }: { action: MetricAction }) {
  if (action.to) {
    return (
      <Link
        to={action.to}
        className="text-sm font-medium text-primary underline underline-offset-4"
      >
        {action.label}
      </Link>
    );
  }
  return (
    <Button type="button" variant="outline" size="sm" onClick={action.onClick}>
      {action.label}
    </Button>
  );
}

/**
 * Número de card/resumo com os cinco estados distintos (F1-B2, achado A12): zero real nunca se
 * confunde com "não carregou", "não configurado" ou "desatualizado". Sempre traz a fonte no `title`.
 */
export function MetricValue({ status: declared, value, format, source, updatedAt, action }: MetricValueProps) {
  // F1-FIX1: sem número (ausente ou NaN/infinito) nunca vira 0 — "ok"/"desatualizado" sem valor
  // aparece como indisponível. Zero só com status "zero" (ou value 0 de verdade).
  const missingValue = value === undefined || !Number.isFinite(value);
  const status: MetricStatus =
    (declared === "ok" || declared === "desatualizado") && missingValue ? "indisponivel" : declared;
  const title = `Fonte: ${source}`;
  const valueClass = "text-2xl font-semibold tabular-nums text-foreground";
  const noteClass = "text-sm text-muted-foreground";

  if (status === "zero") {
    return (
      <div title={title} className="space-y-1">
        <p className={valueClass}>{formatValue(0, format)}</p>
        <p className={noteClass}>Nenhum lançamento no período</p>
      </div>
    );
  }

  if (status === "indisponivel") {
    // Nada anunciado sem funcionar: sem ação explícita, "Tentar de novo" recarrega a página.
    const retry: MetricAction = action ?? {
      label: "Tentar de novo",
      onClick: () => window.location.reload(),
    };
    return (
      <div title={title} className="space-y-1">
        <p className={valueClass}>
          <span aria-hidden="true">—</span>
          <span className="sr-only">Valor indisponível</span>
        </p>
        <p className={noteClass}>Não foi possível carregar</p>
        <ActionControl action={retry} />
      </div>
    );
  }

  if (status === "nao_configurado") {
    return (
      <div title={title} className="space-y-1">
        <p className={noteClass}>Ainda não configurado</p>
        {action ? <ActionControl action={action} /> : null}
      </div>
    );
  }

  const formatted = formatValue(value as number, format);

  if (status === "desatualizado") {
    const minutes = minutesSince(updatedAt);
    return (
      <div title={title} className="space-y-1">
        <p className={valueClass}>{formatted}</p>
        <p className={noteClass}>
          {minutes === null ? "Desatualizado" : `Atualizado há ${minutes} min`}
        </p>
        {action ? <ActionControl action={action} /> : null}
      </div>
    );
  }

  return (
    <div title={title} className="space-y-1">
      <p className={valueClass}>{formatted}</p>
    </div>
  );
}
