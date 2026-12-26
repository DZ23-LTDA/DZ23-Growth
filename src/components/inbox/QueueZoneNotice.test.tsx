import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompanyZoneContext } from "@/contexts/company-zone";
import { InboxApiClient, type InboxQueueConfig } from "@/services/inbox-api-client";
import { expectNoAxeViolations } from "@/test/axe";

import { QueueZoneNotice } from "./QueueZoneNotice";

/** FIX-F6-FINAL (R-F6-45, ponto 5): fila gravada com São Paulo em empresa de outro fuso. Dados SINTETICO. */
const access = vi.hoisted(() => ({ allowed: new Set<string>() }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => ({ can: (resource: string, action = "view") => access.allowed.has(`${resource}:${action}`), access: null, status: "ready" }) }));
vi.mock("@/services/inbox-api-client", () => ({ InboxApiClient: { listQueues: vi.fn(), update: vi.fn() } }));
const auth = vi.hoisted(() => ({ companyId: "empresa-a" }));
vi.mock("@/stores/authStore", () => ({ useAuthStore: (pick: (state: { selectedCompanyId: string }) => unknown) => pick({ selectedCompanyId: auth.companyId }) }));

const queue = (id: string, name: string, timezone: string, active = true): InboxQueueConfig => ({ id, name, routingMode: "manual", maxConcurrentPerAgent: 5, timezone, active });
const show = (zone: string | null) => render(<CompanyZoneContext.Provider value={zone}><QueueZoneNotice /></CompanyZoneContext.Provider>);
const notice = () => screen.findByRole("region", { name: "Horário das filas de atendimento" });

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  access.allowed = new Set(["settings:edit", "inbox:view"]);
  vi.mocked(InboxApiClient.listQueues).mockResolvedValue([queue("q1", "Suporte", "America/Sao_Paulo"), queue("q2", "Vendas", "America/Belem"), queue("q3", "Antiga", "America/Sao_Paulo", false)]);
  vi.mocked(InboxApiClient.update).mockResolvedValue({});
});

describe("QueueZoneNotice", () => {
  it("diz qual fila está no horário de Brasília, o que isso muda, e não altera nada sozinho", async () => {
    const { container } = show("America/Manaus");
    const region = await notice();
    expect(region).toHaveTextContent("Suporte");
    expect(region).toHaveTextContent("Manaus (UTC−4)");
    expect(region).toHaveTextContent("uma fila que abre às 09:00 está abrindo às 08:00 no relógio da empresa");
    expect(region).not.toHaveTextContent("Vendas");
    expect(region).not.toHaveTextContent("Antiga");
    expect(InboxApiClient.update).not.toHaveBeenCalled();
    await expectNoAxeViolations(container);
  });

  it("um clique corrige só aquela fila e o aviso some", async () => {
    const user = userEvent.setup();
    show("America/Manaus");
    await user.click(within(await notice()).getByRole("button", { name: "Usar o horário da empresa na fila Suporte" }));
    expect(InboxApiClient.update).toHaveBeenCalledExactlyOnceWith("queues", "q1", { timezone: "America/Manaus" });
    expect(await screen.findByRole("status")).toHaveTextContent("Fila Suporte: o horário de atendimento agora é o de Manaus (UTC−4).");
    expect(screen.queryByRole("region", { name: "Horário das filas de atendimento" })).toBeNull();
  });

  it("falhou: a fila continua no aviso com o motivo", async () => {
    const user = userEvent.setup();
    vi.mocked(InboxApiClient.update).mockRejectedValue(new Error("Sem conexão com o servidor."));
    show("America/Rio_Branco");
    await user.click(within(await notice()).getByRole("button", { name: "Usar o horário da empresa na fila Suporte" }));
    expect(await within(await notice()).findByRole("alert")).toHaveTextContent("Sem conexão com o servidor.");
  });

  it("\"Manter Brasília\" guarda a escolha neste aparelho, por fila, sem mudar a fila", async () => {
    const user = userEvent.setup();
    const first = show("America/Manaus");
    await user.click(within(await notice()).getByRole("button", { name: "Manter o horário de Brasília na fila Suporte" }));
    expect(screen.queryByRole("region", { name: "Horário das filas de atendimento" })).toBeNull();
    expect(InboxApiClient.update).not.toHaveBeenCalled();
    first.unmount();
    show("America/Manaus");
    await waitFor(() => expect(InboxApiClient.listQueues).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region", { name: "Horário das filas de atendimento" })).toBeNull();
  });

  it("sem permissão de editar, empresa na mesma hora de Brasília ou fuso ainda não lido: nem pergunta ao servidor", () => {
    access.allowed = new Set(["inbox:view", "inbox:edit"]);
    show("America/Manaus").unmount();
    access.allowed = new Set(["settings:edit"]);
    show("America/Sao_Paulo").unmount();
    show("America/Recife").unmount();
    show(null).unmount();
    expect(InboxApiClient.listQueues).not.toHaveBeenCalled();
  });
});
