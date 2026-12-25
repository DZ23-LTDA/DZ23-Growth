import { useId } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { lastDayOfMonth } from "@/features/finance-reports/format";

import type { PeriodPreset, SummaryPreset } from "./api";

export interface PeriodValue {
  preset: PeriodPreset;
  /** AAAA-MM-DD; só vale quando o preset é `personalizado`. */
  from: string;
  to: string;
}

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;

export const PERIOD_PRESET_LABELS: ReadonlyArray<readonly [PeriodPreset, string]> = [
  ["hoje", "Hoje"], ["ontem", "Ontem"], ["ultimos_7_dias", "Últimos 7 dias"], ["ultimos_30_dias", "Últimos 30 dias"],
  ["mes_atual", "Mês atual"], ["mes_anterior", "Mês anterior"], ["trimestre_atual", "Trimestre atual"], ["ano_atual", "Ano atual"],
  ["ano_anterior", "Ano anterior"], ["personalizado", "Personalizado"],
];

/** Períodos do resumo da Visão geral: os prontos acima, mais os corridos da tela antiga (R-F6-33). Sem "Personalizado", como antes. */
export const SUMMARY_PERIOD_LABELS: ReadonlyArray<readonly [SummaryPreset, string]> = PERIOD_PRESET_LABELS
  .filter(([preset]) => preset !== "personalizado")
  .flatMap((entry): ReadonlyArray<readonly [SummaryPreset, string]> => (entry[0] === "ultimos_30_dias" ? [entry, ["ultimos_90_dias", "Últimos 90 dias"], ["ultimo_ano", "Último ano (365 dias)"]] : [entry]))
  .concat([["todo_o_periodo", "Todo o período"]]);

/** Períodos que sempre cobrem meses inteiros (DRE e fluxo mensal, R-F6-13: o servidor recusa o resto com 422). */
export const WHOLE_MONTH_PRESETS: readonly PeriodPreset[] = ["mes_anterior", "ano_anterior", "personalizado"];

/** Período que o servidor aceita: preset sempre vale; personalizado exige as duas datas, na ordem. */
export function isPeriodValid(value: PeriodValue): boolean {
  if (value.preset !== "personalizado") return true;
  return DATE_RE.test(value.from) && DATE_RE.test(value.to) && value.from <= value.to;
}

/** Seletor de período dos relatórios: presets do servidor e personalizado (por dia, ou por mês nos relatórios de meses inteiros). */
export function PeriodPicker({ value, onChange, wholeMonths = false }: { value: PeriodValue; onChange: (value: PeriodValue) => void; wholeMonths?: boolean }) {
  const selectId = useId();
  const fromId = useId();
  const toId = useId();
  const presets = PERIOD_PRESET_LABELS.filter(([preset]) => !wholeMonths || WHOLE_MONTH_PRESETS.includes(preset));
  const custom = value.preset === "personalizado";
  const orderError = custom && DATE_RE.test(value.from) && DATE_RE.test(value.to) && value.from > value.to;

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <div className="space-y-1">
        <Label htmlFor={selectId} className="text-xs text-muted-foreground">Período</Label>
        <select id={selectId} value={value.preset} className={SELECT_CLASS}
          onChange={(event) => onChange({ preset: event.target.value as PeriodPreset, from: "", to: "" })}>
          {presets.map(([preset, label]) => <option key={preset} value={preset}>{label}</option>)}
        </select>
      </div>
      {custom && wholeMonths ? (
        <>
          <div className="space-y-1">
            <Label htmlFor={fromId} className="text-xs text-muted-foreground">De (mês)</Label>
            <Input id={fromId} type="month" className="h-11" value={value.from.slice(0, 7)} max={value.to.slice(0, 7) || undefined}
              onChange={(event) => onChange({ ...value, from: event.target.value === "" ? "" : `${event.target.value}-01` })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={toId} className="text-xs text-muted-foreground">Até (mês)</Label>
            <Input id={toId} type="month" className="h-11" value={value.to.slice(0, 7)} min={value.from.slice(0, 7) || undefined}
              onChange={(event) => onChange({ ...value, to: event.target.value === "" ? "" : lastDayOfMonth(event.target.value) })} />
          </div>
        </>
      ) : null}
      {custom && !wholeMonths ? (
        <>
          <div className="space-y-1">
            <Label htmlFor={fromId} className="text-xs text-muted-foreground">De</Label>
            <Input id={fromId} type="date" className="h-11" value={value.from} max={value.to || undefined}
              aria-invalid={orderError ? true : undefined} aria-describedby={orderError ? `${fromId}-erro` : undefined}
              onChange={(event) => onChange({ ...value, from: event.target.value })} />
            {orderError ? <p id={`${fromId}-erro`} className="text-xs text-danger">A data inicial vem depois da final.</p> : null}
          </div>
          <div className="space-y-1">
            <Label htmlFor={toId} className="text-xs text-muted-foreground">Até</Label>
            <Input id={toId} type="date" className="h-11" value={value.to} min={value.from || undefined}
              onChange={(event) => onChange({ ...value, to: event.target.value })} />
          </div>
        </>
      ) : null}
    </div>
  );
}
