import type { ColumnMapEntry } from "./api";
import type { FieldOption } from "./fields";

/** F2-G7 — regras do mapeamento de colunas (as mesmas que o servidor aplica no PATCH mapping). */

/** "A", "B", ..., "Z", "AA" — como o Excel chama as colunas. */
export function columnLetter(index: number): string {
  let value = index + 1;
  let letters = "";
  while (value > 0) {
    const rest = (value - 1) % 26;
    letters = String.fromCharCode(65 + rest) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

/** Campos escolhidos em mais de uma coluna (o servidor recusa: um campo vem de uma coluna só). */
export function duplicatedFields(columnMap: readonly ColumnMapEntry[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of columnMap) {
    if (entry.field === null) continue;
    if (seen.has(entry.field)) repeated.add(entry.field);
    seen.add(entry.field);
  }
  return repeated;
}

/** Campos obrigatórios do destino que nenhuma coluna traz. */
export function missingRequired(columnMap: readonly ColumnMapEntry[], options: readonly FieldOption[]): FieldOption[] {
  const used = new Set(columnMap.map((entry) => entry.field).filter((field): field is string => field !== null));
  return options.filter((option) => option.required && !used.has(option.field));
}
