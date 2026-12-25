import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessAction, AccessResource, EffectiveAccess } from "../../../backend/shared/src/access-control";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { ApiError } from "@/lib/http/ApiError";
import type { Tenant } from "@/types/tenant";

import { ACCESS, makeSchedule, schedulesFor } from "./test-utils-envios";

const listSchedules = vi.hoisted(() => vi.fn());
vi.mock("./api-schedules", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api-schedules")>()), listSchedules }));
const accessState = vi.hoisted(() => ({ access: null as EffectiveAccess | null }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...real, useAccess: () => ({ access: accessState.access, status: "ready" as const, can: (resource: AccessResource, action: AccessAction = "view") => real.canAccess(accessState.access, resource, action) }) };
});

import { SCHEDULES_ROUTE, useScheduleAlerts } from "./useScheduleAlerts";

const TENANT: TenantContextValue = { tenant: { company: { id: "empresa-1" } } as Tenant, tenants: [], switchTenant: async () => undefined };
const SUSPENSO = makeSchedule({
  status: "suspenso", suspendedReason: "dono_sem_permissao",
  suspendedMessage: "Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.",
});

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}><TenantContext.Provider value={TENANT}>{children}</TenantContext.Provider></QueryClientProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  accessState.access = ACCESS.financeiro;
  listSchedules.mockResolvedValue(schedulesFor(accessState.access, [SUSPENSO]));
});

describe("useScheduleAlerts — o aviso do sino quando o envio é suspenso (REQ-F6-022)", () => {
  it("o dono do envio vê o aviso, com o motivo e o que fazer, e o caminho para a lista", async () => {
    const { result } = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    expect(result.current.alerts[0]).toEqual({
      id: `envio-agendado-suspenso:${SUSPENSO.id}`,
      title: "Envio agendado suspenso: Vendas da semana SINTETICO",
      detail: "Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.",
      to: SCHEDULES_ROUTE,
      actionLabel: "Ver o envio",
    });
    expect(SCHEDULES_ROUTE).toBe("/dashboard/relatorios?aba=envios");
    expect(result.current.failed).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it("só o envio suspenso e do próprio dono conta: ativo, pausado, aguardando e envio de outra pessoa não geram aviso", async () => {
    listSchedules.mockResolvedValue(schedulesFor(accessState.access, [
      makeSchedule({ id: "i-1", status: "ativo" }), makeSchedule({ id: "i-2", status: "pausado" }), makeSchedule({ id: "i-3", status: "aguardando_autorizacao" }),
      makeSchedule({ id: "i-4", status: "encerrado" }), { ...SUSPENSO, id: "i-5", isMine: false, ownerId: "u-outro" },
    ]));
    const { result } = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    await waitFor(() => expect(listSchedules).toHaveBeenCalled());
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.alerts).toEqual([]);
  });

  it("dois envios suspensos geram dois avisos, cada um com o seu motivo", async () => {
    listSchedules.mockResolvedValue(schedulesFor(accessState.access, [SUSPENSO, { ...SUSPENSO, id: "i-6", name: "DRE mensal SINTETICO", suspendedReason: "fonte_indisponivel", suspendedMessage: "O relatório deste envio foi arquivado." }]));
    const { result } = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    await waitFor(() => expect(result.current.alerts).toHaveLength(2));
    expect(result.current.alerts.map((alert) => alert.detail)).toEqual([SUSPENSO.suspendedMessage, "O relatório deste envio foi arquivado."]);
    expect(new Set(result.current.alerts.map((alert) => alert.id)).size).toBe(2);
  });

  it("motivo que a tela não conhece: mantém o aviso e manda abrir a lista (nunca some)", async () => {
    listSchedules.mockResolvedValue(schedulesFor(accessState.access, [{ ...SUSPENSO, suspendedMessage: null, suspendedReason: "motivo_novo" }]));
    const { result } = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    expect(result.current.alerts[0]?.detail).toBe("O envio foi suspenso pelo sistema. Abra a lista de envios para ver o motivo e autorizar de novo.");
  });

  it("desligado (antes da F6) ou sem 'relatórios: ver': nada é pedido ao servidor", async () => {
    const off = renderHook(() => useScheduleAlerts({ enabled: false }), { wrapper });
    expect(off.result.current).toMatchObject({ alerts: [], loading: false, failed: [] });
    accessState.access = ACCESS.semRelatorios;
    const denied = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    expect(denied.result.current).toMatchObject({ alerts: [], loading: false, failed: [] });
    expect(listSchedules).not.toHaveBeenCalled();
  });

  it("falha ao ler os envios: o sino diz que não conseguiu ler (nunca 'nenhum aviso') e tenta de novo", async () => {
    listSchedules.mockRejectedValueOnce(new ApiError({ code: "server", httpStatus: 500, message: "falhou" }));
    const { result } = renderHook(() => useScheduleAlerts({ enabled: true }), { wrapper });
    await waitFor(() => expect(result.current.failed).toEqual(["envios agendados de relatórios"]));
    expect(result.current.alerts).toEqual([]);
    listSchedules.mockResolvedValue(schedulesFor(accessState.access, [SUSPENSO]));
    result.current.refetch();
    await waitFor(() => expect(result.current.alerts).toHaveLength(1));
    expect(result.current.failed).toEqual([]);
  });
});
