import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { useSignedOut } from "@/hooks/useSignedOut";
import { useTenant } from "@/hooks/useTenant";
import { api } from "@/lib/api";

/** Estado da demonstração na empresa da sessão (F1-F3). `canManage` = pode carregar/remover (settings.edit). */
export interface DemoDataStatus {
  loaded: boolean;
  records: number;
  canManage: boolean;
}

interface ApiEnvelope<T> {
  success?: boolean;
  data?: T;
}

const REQUEST_OPTIONS = { retry: false, skipGlobalErrorHandler: true } as const;

function unwrap<T>(value: ApiEnvelope<T> | T): T {
  if (value && typeof value === "object" && "data" in value) return (value as ApiEnvelope<T>).data as T;
  return value as T;
}

/** Resposta fora do formato conta como "sem demonstração" e "não pode gerenciar" (falha fechada). */
function parseStatus(value: unknown): DemoDataStatus {
  const data = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    loaded: data.loaded === true,
    records: typeof data.records === "number" && Number.isFinite(data.records) ? data.records : 0,
    canManage: data.canManage === true,
  };
}

export const DemoDataApi = {
  async status(): Promise<DemoDataStatus> {
    return parseStatus(unwrap(await api.get<ApiEnvelope<unknown>>("/api/demo-data", REQUEST_OPTIONS)));
  },
  async load(): Promise<void> {
    await api.post("/api/demo-data", undefined, REQUEST_OPTIONS);
  },
  async remove(): Promise<void> {
    await api.delete("/api/demo-data", REQUEST_OPTIONS);
  },
};

export function demoDataQueryKey(companyId: string) {
  return ["demo-data", companyId] as const;
}

export function useDemoData() {
  const signedOut = useSignedOut();
  const { tenant } = useTenant();
  const companyId = tenant.company.id;
  return useQuery({
    queryKey: demoDataQueryKey(companyId),
    queryFn: () => DemoDataApi.status(),
    enabled: Boolean(companyId) && !signedOut,
    retry: false,
    staleTime: 60_000,
  });
}

/**
 * Carregar ou remover. Depois de qualquer um dos dois, TODA consulta em cache é marcada como
 * velha: listas, Início, busca e missões mostram (ou deixam de mostrar) a demonstração na hora.
 * Num 409 (já carregada) também: a tela passa a mostrar a faixa.
 */
export function useDemoDataAction() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (action: "load" | "remove") => (action === "load" ? DemoDataApi.load() : DemoDataApi.remove()),
    onSettled: () => queryClient.invalidateQueries(),
  });
}
