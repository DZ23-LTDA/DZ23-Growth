import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderOperations } from "@/features/home/operations-test-utils";
import { makeSchedule } from "@/features/reports/test-utils-envios";
import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { NotificationsBell } from "./NotificationsBell";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

/*
 * F6-F3 (REQ-F6-022): o sino avisa o dono do envio agendado de relatório que ele foi SUSPENSO, com o motivo e o que fazer (texto do
 * servidor), a partir da F6. Aqui o resto do sino fica de fora (só "relatórios" liberado) para provar que este aviso funciona sozinho.
 */
const mocked = apiMock(api);
const SUSPENSO = makeSchedule({
  status: "suspenso", suspendedReason: "dono_sem_permissao",
  suspendedMessage: "Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.",
});
const paths = () => mocked.get.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  vi.clearAllMocks();
  accessState.options = { allow: ["reports"] };
  routeApi(mocked, { get: (path) => (path === "/api/reports/schedules" ? ok({ items: [SUSPENSO], capabilities: { create: true } }) : ok({})) });
  setViewport(1280);
});

describe("sino — envio agendado suspenso (F6-F3)", () => {
  it("a partir da F6 o dono do envio vê o aviso com o motivo e o que fazer, e ele leva à aba Envios agendados", async () => {
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações, 1 aviso" }));
    const menu = await screen.findByRole("menu");
    const item = within(menu).getByRole("menuitem", { name: /Envio agendado suspenso: Vendas da semana SINTETICO/u });
    expect(item).toHaveTextContent("Quem criou este envio não pode mais criar relatórios. Ajuste o perfil da pessoa e autorize de novo.");
    expect(item).toHaveTextContent("Ver o envio");
    expect(item).toHaveAttribute("href", "/dashboard/relatorios?aba=envios");
  });

  it("antes da F6 o sino não pede nada sobre envios agendados", async () => {
    renderOperations(<NotificationsBell phase="F5" />);
    await screen.findByRole("button", { name: "Notificações" });
    expect(paths()).not.toContain("/api/reports/schedules");
  });

  it("envio ativo não gera aviso", async () => {
    routeApi(mocked, { get: () => ok({ items: [makeSchedule({ status: "ativo" })], capabilities: { create: true } }) });
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações" }));
    expect(await screen.findByText("Nenhum aviso agora.")).toBeInTheDocument();
  });

  it("falha ao ler os envios: o sino diz que não conseguiu ler, nunca 'nenhum aviso'", async () => {
    routeApi(mocked, { get: () => { throw apiError(500, "ERRO", "falhou"); } });
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações" }));
    expect(await screen.findByText(/Não foi possível ler os avisos de envios agendados de relatórios/u)).toBeInTheDocument();
    expect(screen.queryByText("Nenhum aviso agora.")).toBeNull();
  });
});
