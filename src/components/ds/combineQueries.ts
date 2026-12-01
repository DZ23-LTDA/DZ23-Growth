import type { UseQueryResult } from "@tanstack/react-query";

import { ApiError } from "@/lib/http/ApiError";

/**
 * Uma fonte da tela e se ela está ligada. F1-FIX12 (auditoria DeepSeek do FIX9, ALTO): quem chama
 * diz se a consulta está ligada — o MESMO `enabled` passado ao hook. Inferir pelo status falhava:
 * consulta desligada com `placeholderData` fica `success` + `isPlaceholderData` (não `pending`), e
 * a tela ficava em "Carregando…" para sempre.
 */
export interface QuerySource {
  query: UseQueryResult<unknown>;
  enabled: boolean;
}

function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && (error.httpStatus === 403 || error.code === "forbidden");
}

/**
 * F1-B7 — junta as consultas de uma tela que depende de várias fontes (Relatórios, Sofia) numa só,
 * para o `ScreenBody`/`useScreenState` decidirem o estado: carregando enquanto alguma LIGADA não
 * chegou; erro se alguma ligada falhou (403 tem preferência, porque explica o que fazer); `data` é
 * a lista dos dados de cada consulta ligada; "Tentar de novo" refaz as ligadas. Fonte desligada não
 * conta para nada (nem para o vazio). Sem nenhuma fonte ligada, a tela está pronta com `[]`.
 */
export function combineQueries(sources: ReadonlyArray<QuerySource>): UseQueryResult<unknown[]> {
  const active = sources.filter((source) => source.enabled).map((source) => source.query);
  const failed = active.filter((query) => query.isError);
  const error = failed.find((query) => isForbidden(query.error))?.error ?? failed[0]?.error ?? null;
  const settled = active.every((query) => query.data !== undefined && !query.isPlaceholderData);
  const updatedAts = active.map((query) => query.dataUpdatedAt).filter((value) => value > 0);

  return {
    data: settled ? active.map((query) => query.data) : undefined,
    error,
    isError: failed.length > 0,
    isPlaceholderData: false,
    dataUpdatedAt: updatedAts.length > 0 ? Math.min(...updatedAts) : 0,
    refetch: () => Promise.all(active.map((query) => query.refetch())),
  } as unknown as UseQueryResult<unknown[]>;
}

/** Vazio quando todas as listas juntadas estão vazias. */
export function allListsEmpty(data: unknown): boolean {
  return Array.isArray(data) && data.every((item) => !Array.isArray(item) || item.length === 0);
}
