import { useEffect, useState } from "react";

import {
  SEARCH_QUERY_MAX_LENGTH,
  SEARCH_QUERY_MIN_LENGTH,
  describeSearchError,
  isSearchCanceled,
  searchRecords,
  type SearchRecordResult,
} from "@/services/search.service";

/** Espera depois da última tecla antes de perguntar ao servidor. */
export const RECORD_SEARCH_DEBOUNCE_MS = 200;

export type RecordSearchStatus = "idle" | "loading" | "done" | "error";

export interface RecordSearchState {
  status: RecordSearchStatus;
  results: SearchRecordResult[];
  /** Termo que produziu `results` (para a mensagem de "nenhum registro"). */
  term: string;
  error: string | null;
}

interface InternalState extends RecordSearchState {
  /** Empresa de quem pertencem os resultados. Outra empresa: nada é mostrado. */
  companyId: string;
}

const IDLE: RecordSearchState = { status: "idle", results: [], term: "", error: null };

/**
 * Busca de registros da paleta: espera 200 ms, cancela a busca anterior (`AbortController`) e
 * nunca mostra resultado de outra empresa — nem uma resposta atrasada que chegue depois da troca.
 */
export function useRecordSearch(term: string, companyId: string, enabled: boolean): RecordSearchState {
  const [state, setState] = useState<InternalState>({ ...IDLE, companyId });
  const q = term.trim();
  const searchable = enabled && Boolean(companyId) && q.length >= SEARCH_QUERY_MIN_LENGTH;
  const tooLong = q.length > SEARCH_QUERY_MAX_LENGTH;

  useEffect(() => {
    if (!searchable || tooLong) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setState((previous) => ({
        ...(previous.companyId === companyId ? previous : { ...IDLE, companyId }),
        status: "loading",
        error: null,
      }));
      searchRecords(q, { companyId, signal: controller.signal }).then(
        (response) => {
          if (controller.signal.aborted) return;
          setState({ status: "done", results: response.results, term: q, error: null, companyId });
        },
        (error: unknown) => {
          if (controller.signal.aborted || isSearchCanceled(error)) return;
          setState({ status: "error", results: [], term: q, error: describeSearchError(error), companyId });
        },
      );
    }, RECORD_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [q, companyId, searchable, tooLong]);

  if (!searchable) return IDLE;
  if (tooLong) {
    return { status: "error", results: [], term: q, error: `Use até ${SEARCH_QUERY_MAX_LENGTH} caracteres.` };
  }
  // Resultado guardado de outra empresa nunca vai para a tela (risco 1).
  if (state.companyId !== companyId) return { ...IDLE, status: "loading", term: q };
  const { companyId: _owner, ...visible } = state;
  return visible.status === "idle" ? { ...visible, status: "loading", term: q } : visible;
}
