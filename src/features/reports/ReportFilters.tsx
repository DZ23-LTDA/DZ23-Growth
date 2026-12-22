import { useId } from "react";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export type FilterField =
  | { kind: "select"; name: string; label: string; options: ReadonlyArray<{ value: string; label: string }>; defaultValue: string }
  | { kind: "date"; name: string; label: string };

const option = (value: string, label: string) => ({ value, label });

/**
 * Os filtros que o servidor aceita em cada relatório da biblioteca (o motor recusa campo desconhecido com 400
 * `REPORT_QUERY_INVALID`). Só os de lista fechada e a data da posição: o valor padrão de cada um é o do servidor, enviado
 * sempre, para o que a tela mostra ser exatamente o que foi pedido. Relatório que a tela ainda não conhece abre só com o
 * período e a comparação.
 */
export const REPORT_FILTER_FIELDS: Readonly<Record<string, readonly FilterField[]>> = {
  vendas: [
    { kind: "select", name: "canal", label: "Canal", defaultValue: "todos", options: [option("todos", "Todos os canais"), option("vendas", "Vendas"), option("pdv", "Caixa (PDV)")] },
    { kind: "select", name: "agruparPor", label: "Agrupar por", defaultValue: "canal", options: [option("canal", "Canal"), option("dia", "Dia"), option("mes", "Mês"), option("vendedor", "Vendedor"), option("cliente", "Cliente"), option("item", "Item")] },
  ],
  compras: [
    { kind: "select", name: "agruparPor", label: "Agrupar por", defaultValue: "fornecedor", options: [option("fornecedor", "Fornecedor"), option("produto", "Produto"), option("mes", "Mês")] },
  ],
  cmv: [
    { kind: "select", name: "agruparPor", label: "Agrupar por", defaultValue: "produto", options: [option("produto", "Produto"), option("origem", "Origem da venda"), option("mes", "Mês")] },
  ],
  contratos: [
    { kind: "select", name: "agruparPor", label: "Agrupar por", defaultValue: "contrato", options: [option("contrato", "Contrato"), option("cliente", "Cliente"), option("periodicidade", "Periodicidade")] },
  ],
  estoque: [
    { kind: "date", name: "data", label: "Posição em" },
  ],
  movimentacoes_estoque: [
    { kind: "select", name: "tipo", label: "Tipo", defaultValue: "todos", options: [option("todos", "Todos"), option("entrada", "Entradas"), option("saida", "Saídas"), option("ajuste", "Ajustes")] },
  ],
  dre_gerencial: [
    { kind: "select", name: "basis", label: "Base", defaultValue: "competencia", options: [option("competencia", "Competência"), option("caixa", "Caixa")] },
  ],
  fluxo_caixa: [
    { kind: "select", name: "granularity", label: "Visão", defaultValue: "dia", options: [option("dia", "Por dia"), option("mes", "Por mês")] },
  ],
};

/** Valores padrão (os do servidor) dos filtros do relatório; relatório desconhecido não leva filtro. */
export function defaultFiltersFor(reportKey: string): Record<string, string> {
  const fields = REPORT_FILTER_FIELDS[reportKey] ?? [];
  return Object.fromEntries(fields.flatMap((field) => (field.kind === "select" ? [[field.name, field.defaultValue] as const] : [])));
}

/** R-F6-13: a DRE e o fluxo mensal só aceitam períodos de meses inteiros (o servidor responde 422 no resto). */
export function requiresWholeMonths(reportKey: string, filters: Record<string, string>): boolean {
  return reportKey === "dre_gerencial" || (reportKey === "fluxo_caixa" && filters.granularity === "mes");
}

function FilterControl({ field, value, onChange }: { field: FilterField; value: string; onChange: (name: string, value: string) => void }) {
  const id = useId();
  return (
    <div className="space-y-1">
      <Label htmlFor={id} className="text-xs text-muted-foreground">{field.label}</Label>
      {field.kind === "select" ? (
        <select id={id} value={value || field.defaultValue} className={SELECT_CLASS} onChange={(event) => onChange(field.name, event.target.value)}>
          {field.options.map((entry) => <option key={entry.value} value={entry.value}>{entry.label}</option>)}
        </select>
      ) : (
        <Input id={id} type="date" className="h-11" value={value} onChange={(event) => onChange(field.name, event.target.value)} />
      )}
    </div>
  );
}

/** Filtros próprios do relatório aberto (listas fechadas do servidor). */
export function ReportFilters({ reportKey, values, onChange }: { reportKey: string; values: Record<string, string>; onChange: (name: string, value: string) => void }) {
  const fields = REPORT_FILTER_FIELDS[reportKey] ?? [];
  if (fields.length === 0) return null;
  return (
    <>
      {fields.map((field) => <FilterControl key={field.name} field={field} value={values[field.name] ?? ""} onChange={onChange} />)}
    </>
  );
}
