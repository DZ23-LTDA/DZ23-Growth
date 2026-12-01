/**
 * F1-C5 — acesso efetivo falso para testes de componente.
 *
 * Os testes trocam `useAccess` por este resultado (`vi.mock("@/features/access/useAccess", ...)`),
 * em vez de montar uma lista de permissões por papel: o navegador não tem matriz de permissão.
 */
import type { AccessAction, AccessResource } from "../../backend/shared/src/access-control";
import type { UseAccessResult } from "@/features/access/useAccess";

export interface FakeAccessOptions {
  /** Quando informado, só estes recursos são permitidos (todas as ações). */
  allow?: readonly AccessResource[];
  /** Recursos sem nenhuma ação (a pessoa não vê a tela). */
  deny?: readonly AccessResource[];
  /** Pares recurso + ação negados (vê a tela, mas não cria, por exemplo). */
  denyActions?: ReadonlyArray<readonly [AccessResource, AccessAction]>;
  status?: UseAccessResult["status"];
}

export function fakeAccess(options: FakeAccessOptions = {}): UseAccessResult {
  const { allow, deny = [], denyActions = [], status = "ready" } = options;
  return {
    status,
    access: null,
    can: (resource, action = "view") => {
      if (status !== "ready") return false;
      if (allow && !allow.includes(resource)) return false;
      if (deny.includes(resource)) return false;
      return !denyActions.some(([r, a]) => r === resource && a === action);
    },
  };
}
