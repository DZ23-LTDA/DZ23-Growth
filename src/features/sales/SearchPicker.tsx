import { useEffect, useId, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";

export const SEARCH_DELAY_MS = 250;

export interface SearchPickerOption {
  id: string;
  label: string;
  detail?: string;
}

export interface SearchPickerProps {
  label: ReactNode;
  /** Texto do campo (o nome escolhido ou o que está sendo digitado). */
  value: string;
  onChange: (text: string) => void;
  /** Já existe um registro escolhido: não busca. */
  chosen: boolean;
  /** Busca com o termo já "parado" (depois do atraso). */
  useResults: (term: string) => { data?: SearchPickerOption[]; isFetching: boolean; isError: boolean; isSuccess: boolean };
  onPick: (option: SearchPickerOption) => void;
  /** Ação "criar novo" (aparece depois da busca). */
  createSlot?: (term: string) => ReactNode;
  error?: string;
  placeholder?: string;
  listLabel: string;
  inputId?: string;
}

/**
 * F2-G3 — campo de busca com lista de resultados em botões (mesmo padrão do `FiscalCodeField` do G2):
 * funciona com teclado e leitor de tela sem portal, e cabe em 390 px. A busca espera a pessoa
 * parar de digitar e só roda com 2 caracteres ou mais.
 */
export function SearchPicker({ label, value, onChange, chosen, useResults, onPick, createSlot, error, placeholder, listLabel, inputId }: SearchPickerProps) {
  const baseId = useId();
  const id = inputId ?? `${baseId}-input`;
  const errorId = `${baseId}-erro`;
  const statusId = `${baseId}-status`;
  const typed = value.trim();
  const wantsSearch = !chosen && typed.length >= 2;
  const [term, setTerm] = useState("");

  // Só agenda quando há o que buscar: sem busca, `showResults` já é falso (nada de atualização tardia).
  useEffect(() => {
    if (!wantsSearch) return undefined;
    const timer = window.setTimeout(() => setTerm(typed), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [typed, wantsSearch]);

  const search = useResults(wantsSearch ? term : "");
  const showResults = wantsSearch && term === typed;
  const results = search.data ?? [];

  let status: string | null = null;
  if (showResults) {
    if (search.isFetching) status = "Buscando…";
    else if (search.isError) status = "Não foi possível buscar agora. Tente de novo em instantes.";
    else if (search.isSuccess) status = results.length === 0 ? "Nada encontrado com esse nome." : `${results.length} ${results.length === 1 ? "resultado" : "resultados"}. Escolha um.`;
  }

  return (
    <div className="space-y-1.5">
      <Field label={label} id={id}>
        <Input
          value={value}
          autoComplete="off"
          placeholder={placeholder}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(error && errorId, status && statusId)}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
      <FieldError id={errorId} message={error} />
      <p id={statusId} role="status" aria-live="polite" className="flex items-center gap-1.5 text-xs text-muted-foreground empty:hidden">
        {status && search.isFetching ? <Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        {status}
      </p>
      {showResults && search.isSuccess && !search.isFetching && results.length > 0 ? (
        <ul aria-label={listLabel} className="max-h-56 overflow-y-auto rounded-md border border-border bg-background">
          {results.map((option) => (
            <li key={option.id} className="border-b border-border last:border-0">
              <button
                type="button"
                className="block w-full cursor-pointer px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => onPick(option)}
              >
                <span className="font-medium">{option.label}</span>
                {option.detail ? <span className="text-muted-foreground"> — {option.detail}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {showResults && search.isSuccess && !search.isFetching && createSlot ? createSlot(typed) : null}
    </div>
  );
}
