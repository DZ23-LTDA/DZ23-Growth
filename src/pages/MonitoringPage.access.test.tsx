import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FakeAccessOptions } from "@/test/access";

/*
 * F1-FIX17 item 4 (auditoria DeepSeek do FIX14-16): na Central de Monitoramento, "Validar e
 * conectar", o interruptor e o "Excluir" das integrações e o "Resolver" dos incidentes apareciam
 * para quem não tem `settings.edit` (o servidor nega com 403). Sem a ação, os controles somem
 * (interruptor fica desabilitado e só informativo); com ela, aparecem como antes.
 */
const accessOptions = vi.hoisted(() => ({ current: {} as FakeAccessOptions }));
// F1-FIX19 C: a integração da lista pode vir ativa ou desativada (rótulo "Ativar"/"Desativar").
const integrationEnabled = vi.hoisted(() => ({ current: true }));

vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessOptions.current) };
});

vi.mock("@/config/runtime", () => ({ runtime: { USE_REST_API: true } }));

vi.mock("@/components/monitoring/SofiaObservabilityPanel", () => ({ SofiaObservabilityPanel: () => null }));
vi.mock("@/components/monitoring/OperationalPolicyPanel", () => ({ OperationalPolicyPanel: () => null }));

vi.mock("@/services/hooks/useObservability", () => {
  const query = <T,>(data: T) => ({ data, isLoading: false, isFetching: false, isError: false, refetch: vi.fn() });
  const mutation = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useIncidents: () => query([{ id: "inc-1", service: "API", message: "Lentidão", severity: "warning", openedAt: new Date().toISOString() }]),
    useObservabilityIntegrations: () => query([{ id: "int-1", provider: "uptime-kuma", label: "Kuma", endpoint: "https://status.exemplo.test", enabled: integrationEnabled.current, credentialConfigured: false }]),
    useObservabilityMetrics: () => query({ services: [], queues: [], jobs: [], freshness: "fresh" }),
    useSofiaObservability: () => query(undefined),
    useCreateObservabilityIntegration: mutation,
    useToggleObservabilityIntegration: mutation,
    useRemoveObservabilityIntegration: mutation,
    useResolveIncident: mutation,
  };
});

const { MonitoringPage } = await import("./MonitoringPage");

describe("F1-FIX17 item 4: Monitoramento esconde as ações de configuração sem settings.edit", () => {
  beforeEach(() => {
    accessOptions.current = {};
    integrationEnabled.current = true;
  });

  it("sem settings.edit: sem Validar e conectar, sem Excluir, interruptor desabilitado e sem Resolver", async () => {
    accessOptions.current = { denyActions: [["settings", "edit"]] };
    render(<MonitoringPage />);
    expect(screen.queryByRole("button", { name: /validar e conectar/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Excluir" })).toBeNull();
    expect(screen.getByRole("switch")).toBeDisabled();
    await userEvent.click(screen.getByRole("tab", { name: /incidentes/i }));
    expect(screen.getByText("Lentidão")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Resolver" })).toBeNull();
  });

  it("com settings.edit: os controles aparecem", async () => {
    render(<MonitoringPage />);
    expect(screen.getByRole("button", { name: /validar e conectar/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Excluir" })).toBeInTheDocument();
    expect(screen.getByRole("switch")).toBeEnabled();
    await userEvent.click(screen.getByRole("tab", { name: /incidentes/i }));
    expect(screen.getByRole("button", { name: "Resolver" })).toBeInTheDocument();
  });

  // F1-FIX18 (auditoria DeepSeek do FIX17, item C): o nome acessível do interruptor diz a ação e
  // qual integração (antes: só "Integração ativa", igual para todas).
  it("o interruptor diz a ação e qual integração (com e sem settings.edit)", () => {
    const { unmount } = render(<MonitoringPage />);
    expect(screen.getByRole("switch", { name: "Desativar integração Kuma" })).toBeEnabled();
    unmount();
    accessOptions.current = { denyActions: [["settings", "edit"]] };
    render(<MonitoringPage />);
    expect(screen.getByRole("switch", { name: "Desativar integração Kuma" })).toBeDisabled();
  });

  // F1-FIX19 C (auditoria DeepSeek do FIX18): a integração desativada diz "Ativar integração X".
  it("integração desativada: o interruptor diz \"Ativar integração Kuma\" (com e sem settings.edit)", () => {
    integrationEnabled.current = false;
    const { unmount } = render(<MonitoringPage />);
    const enabledSwitch = screen.getByRole("switch", { name: "Ativar integração Kuma" });
    expect(enabledSwitch).toBeEnabled();
    expect(enabledSwitch).not.toBeChecked();
    expect(screen.queryByRole("switch", { name: /desativar integração/i })).toBeNull();
    unmount();
    accessOptions.current = { denyActions: [["settings", "edit"]] };
    render(<MonitoringPage />);
    expect(screen.getByRole("switch", { name: "Ativar integração Kuma" })).toBeDisabled();
  });
});
