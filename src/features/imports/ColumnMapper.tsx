import { AlertTriangle } from "lucide-react";
import { useId } from "react";

import { NativeSelect } from "@/features/catalog/fields";

import type { ColumnMapEntry } from "./api";
import type { FieldOption } from "./fields";
import { columnLetter, duplicatedFields, missingRequired } from "./mapping";

export interface ColumnMapperProps {
  columnMap: readonly ColumnMapEntry[];
  options: readonly FieldOption[];
  onChange: (column: number, field: string | null) => void;
  disabled?: boolean;
}

/**
 * F2-G7 — liga cada coluna da planilha a um campo do DZ23 (ou "Não importar"). Lista vertical, uma
 * coluna por linha, com `<select>` nativo: cabe em 390 px, abre o seletor do celular e funciona no
 * teclado. Campo repetido e obrigatório faltando aparecem na hora, junto do controle.
 */
export function ColumnMapper({ columnMap, options, onChange, disabled }: ColumnMapperProps) {
  const baseId = useId();
  const repeated = duplicatedFields(columnMap);
  const missing = missingRequired(columnMap, options);
  const labelOf = (field: string) => options.find((option) => option.field === field)?.label ?? field;

  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="text-sm font-medium text-foreground">Colunas da planilha</legend>
      <p className="text-sm text-muted-foreground">
        Escolha qual campo do DZ23 cada coluna preenche. Coluna que não serve para nada fica em &quot;Não importar&quot;.
      </p>
      {missing.length > 0 ? (
        <p className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <span>
            {missing.length === 1 ? "Falta escolher a coluna do campo obrigatório: " : "Falta escolher a coluna dos campos obrigatórios: "}
            {missing.map((option) => option.label).join(", ")}.
          </span>
        </p>
      ) : null}
      <ul className="divide-y divide-border rounded-md border border-border">
        {columnMap.map((entry) => {
          const id = `${baseId}-col-${entry.column}`;
          const warnId = `${id}-aviso`;
          const header = entry.header.trim() === "" ? "(sem título)" : `"${entry.header}"`;
          const isRepeated = entry.field !== null && repeated.has(entry.field);
          return (
            <li key={entry.column} className="grid gap-1.5 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,16rem)] sm:items-center sm:gap-3">
              <label htmlFor={id} className="min-w-0 break-words text-sm text-foreground">
                <span className="mr-1 font-mono text-xs text-muted-foreground">Coluna {columnLetter(entry.column)}:</span>
                {header}
              </label>
              <div className="min-w-0 space-y-1">
                <NativeSelect
                  id={id}
                  value={entry.field ?? ""}
                  aria-invalid={isRepeated || undefined}
                  aria-describedby={isRepeated ? warnId : undefined}
                  onChange={(event) => onChange(entry.column, event.target.value === "" ? null : event.target.value)}
                >
                  <option value="">Não importar</option>
                  {options.map((option) => (
                    <option key={option.field} value={option.field}>
                      {option.label}{option.required ? " (obrigatório)" : ""}
                    </option>
                  ))}
                </NativeSelect>
                {isRepeated ? (
                  <p id={warnId} className="text-xs font-medium text-destructive">
                    {labelOf(entry.field!)} já vem de outra coluna. Escolha só uma.
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}
