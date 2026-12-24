import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/http/ApiError";
import { expectNoAxeViolations } from "@/test/axe";

import { AuditPage } from "./AuditPage";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  exportCsv: vi.fn(),
  members: vi.fn(),
  can: vi.fn(),
}));

vi.mock("@/services/audit.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/audit.service")>();
  return { ...original, AuditApiClient: { list: mocks.list, exportCsv: mocks.exportCsv } };
});
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: mocks.members } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({ can: mocks.can, access: null, status: "ready" }),
}));

const eventos = [
  {
    id: "e-2",
    occurredAt: "2026-12-01T15:04:00.000000Z",
    actorId: "u-ana",
    actorKind: "user",
    action: "record.update",
    resource: "customers",
    recordId: "c-1",
    summary: "Alterou o cliente Padaria Sol",
    changes: { name: ["Padaria", "Padaria Sol"] },
    requestId: "r-2",
    ipHash: null,
  },
  {
    id: "e-1",
    occurredAt: "2026-11-30T12:00:00.000000Z",
    actorId: "u-saiu",
    actorKind: "user",
    action: "access.profile.create",
    resource: "access_profiles",
    recordId: "p-1",
    summary: "Criou o perfil Caixa",
    changes: null,
    requestId: "r-1",
    ipHash: null,
  },
];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="local">{location.search}</output>;
}

function renderPage(entry = "/dashboard/configuracoes/auditoria") {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <AuditPage />
        <LocationProbe />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const matchMediaOriginal = window.matchMedia;

beforeEach(() => {
  // Tela larga: o DataTable mostra a <table> (abaixo de 640 px vira cartões, testado no DataTable).
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: true, media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.can.mockImplementation((resource: string, action = "view") => resource === "audit" && action === "view");
  mocks.list.mockResolvedValue({ items: eventos, nextCursor: null });
  mocks.members.mockResolvedValue([
    { id: "u-ana", name: "Ana Souza", email: "ana@a.test", role: "Dono", status: "Ativo" },
    { id: "u-bruno", name: "Bruno Lima", email: "bruno@a.test", role: "Atendente", status: "Ativo" },
  ]);
});

afterEach(() => {
  const urlStatics = URL as unknown as Record<string, unknown>;
  delete urlStatics.createObjectURL;
  delete urlStatics.revokeObjectURL;
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
});

describe("AuditPage (F1-D4)", () => {
  it("lista o que aconteceu com o nome de quem fez, nunca o id", async () => {
    const { container } = renderPage();

    const tabela = await screen.findByRole("table", { name: "Eventos da auditoria" });
    expect(within(tabela).getByText("Ana Souza")).toBeInTheDocument();
    expect(within(tabela).getByText("Usuário removido")).toBeInTheDocument();
    expect(within(tabela).queryByText("u-ana")).not.toBeInTheDocument();
    expect(within(tabela).getByText("Alterou o cliente Padaria Sol")).toBeInTheDocument();
    expect(within(tabela).getByText("Clientes")).toBeInTheDocument();
    expect(within(tabela).getByText("01/12/2026 12:04")).toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("o que uma IA fez aparece com o nome da IA e de quem autorizou, na lista e no detalhe (SEG-K3-4)", async () => {
    mocks.list.mockResolvedValue({
      items: [{ ...eventos[0], via: { connectionId: "c-1", clientName: "Assistente", functionKey: "clientes.alterar", operationId: "o-1" } }, eventos[1]],
      nextCursor: null,
    });
    renderPage();
    const tabela = await screen.findByRole("table", { name: "Eventos da auditoria" });
    const autoria = "feito pela IA “Assistente”, autorizada por Ana Souza";
    expect(within(tabela).getByText(autoria)).toBeInTheDocument();
    expect(within(tabela).getByText("Usuário removido")).toBeInTheDocument();
    expect(within(tabela).queryByText("c-1")).not.toBeInTheDocument();
    await userEvent.setup().click(within(tabela).getByText(autoria));
    expect(within(await screen.findByRole("dialog", { name: "Detalhe do evento" })).getByText(autoria)).toBeInTheDocument();
  });

  it("os filtros viram query string da tela e da consulta", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("table", { name: "Eventos da auditoria" });

    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("Até"), { target: { value: "2026-11-30" } });
    await user.selectOptions(screen.getByLabelText("Pessoa"), "u-ana");
    await user.selectOptions(screen.getByLabelText("Área"), "customers");
    await user.click(screen.getByRole("button", { name: "Filtrar" }));

    await waitFor(() => {
      const search = new URLSearchParams(screen.getByTestId("local").textContent ?? "");
      expect(Object.fromEntries(search)).toEqual({ from: "2026-11-01", to: "2026-11-30", actorId: "u-ana", resource: "customers" });
    });
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(
      { from: "2026-11-01", to: "2026-11-30", actorId: "u-ana", resource: "customers" },
      undefined,
    ));
  });

  it("data inicial depois da final: avisa no formulário e não consulta", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("table", { name: "Eventos da auditoria" });
    const chamadas = mocks.list.mock.calls.length;

    fireEvent.change(screen.getByLabelText("De"), { target: { value: "2026-11-30" } });
    fireEvent.change(screen.getByLabelText("Até"), { target: { value: "2026-11-01" } });
    await user.click(screen.getByRole("button", { name: "Filtrar" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("A data de início vem depois da data final");
    expect(screen.getByLabelText("De")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByTestId("local")).toHaveTextContent(/^$/u);
    expect(mocks.list).toHaveBeenCalledTimes(chamadas);
  });

  it("link com filtros abre a consulta já filtrada", async () => {
    renderPage("/dashboard/configuracoes/auditoria?from=2026-11-01&resource=customers");

    await screen.findByRole("table", { name: "Eventos da auditoria" });
    expect(mocks.list).toHaveBeenCalledWith({ from: "2026-11-01", resource: "customers" }, undefined);
    expect(screen.getByLabelText("De")).toHaveValue("2026-11-01");
    expect(screen.getByLabelText("Área")).toHaveValue("customers");
  });

  it("Exportar CSV chama /api/audit/export.csv com os filtros aplicados e baixa o arquivo", async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.fn(() => "blob:auditoria");
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    mocks.exportCsv.mockResolvedValue(new Blob(["﻿data_hora"], { type: "text/csv" }));
    renderPage("/dashboard/configuracoes/auditoria?from=2026-11-01&actorId=u-ana");
    await screen.findByRole("table", { name: "Eventos da auditoria" });

    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));

    await waitFor(() => expect(mocks.exportCsv).toHaveBeenCalledWith({ from: "2026-11-01", actorId: "u-ana" }));
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/arquivo da auditoria baixado/i)).toBeInTheDocument();
  });

  it("período grande demais na exportação: mostra o motivo e o que fazer", async () => {
    const user = userEvent.setup();
    mocks.exportCsv.mockRejectedValue(new ApiError({
      code: "validation",
      httpStatus: 400,
      message: "Cada arquivo cobre no máximo 366 dias. Escolha um período menor e exporte em partes.",
      details: { serverCode: "AUDIT_RANGE_TOO_LARGE" },
    }));
    renderPage();
    await screen.findByRole("table", { name: "Eventos da auditoria" });

    await user.click(screen.getByRole("button", { name: "Exportar CSV" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Cada arquivo cobre no máximo 366 dias");
  });

  it("Carregar mais traz a próxima página pelo cursor", async () => {
    const user = userEvent.setup();
    mocks.list
      .mockResolvedValueOnce({ items: [eventos[0]], nextCursor: "cursor-2" })
      .mockResolvedValueOnce({ items: [eventos[1]], nextCursor: null });
    renderPage();
    await screen.findByText("Alterou o cliente Padaria Sol");

    await user.click(screen.getByRole("button", { name: "Carregar mais" }));

    expect(await screen.findByText("Criou o perfil Caixa")).toBeInTheDocument();
    expect(mocks.list).toHaveBeenLastCalledWith({}, "cursor-2");
    expect(screen.queryByRole("button", { name: "Carregar mais" })).not.toBeInTheDocument();
  });

  it("sem audit.view: tela de sem permissão e nenhuma consulta ao servidor", async () => {
    mocks.can.mockReturnValue(false);
    renderPage();

    expect(await screen.findByText("Sem permissão para ver a auditoria")).toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.members).not.toHaveBeenCalled();
  });

  it("servidor nega (403): também mostra sem permissão", async () => {
    mocks.list.mockRejectedValue(new ApiError({ code: "forbidden", httpStatus: 403, message: "x" }));
    renderPage();

    expect(await screen.findByText("Sem permissão para ver a auditoria")).toBeInTheDocument();
  });

  it("nenhum evento no período: estado vazio com saída", async () => {
    mocks.list.mockResolvedValue({ items: [], nextCursor: null });
    renderPage("/dashboard/configuracoes/auditoria?from=2026-01-01&to=2026-01-02");

    expect(await screen.findByText("Nada registrado com estes filtros")).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Ver todos os eventos" }));
    await waitFor(() => expect(screen.getByTestId("local")).toHaveTextContent(/^$/u));
  });

  it("clicar num evento abre o detalhe com o que mudou", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByText("Alterou o cliente Padaria Sol"));

    const painel = await screen.findByRole("dialog", { name: "Detalhe do evento" });
    expect(within(painel).getByText("Nome de Padaria para Padaria Sol")).toBeInTheDocument();
    expect(within(painel).getByText("Ana Souza")).toBeInTheDocument();
  });
});

describe("AuditPage (F1-FIX5): detalhe restrito e dado pessoal", () => {
  const restrito = {
    id: "e-9",
    occurredAt: "2026-12-01T16:00:00.000000Z",
    actorId: "u-ana",
    actorKind: "user",
    action: "record.update",
    resource: "deals",
    recordId: null,
    summary: "Registro de Vendas alterado",
    changes: null,
    restricted: true,
    requestId: "r-9",
    ipHash: null,
  };

  it("evento de área que o perfil não vê: mostra quem, quando e a área, e diz que os detalhes são restritos", async () => {
    const user = userEvent.setup();
    mocks.list.mockResolvedValue({ items: [restrito], nextCursor: null });
    const { container } = renderPage();
    await user.click(await screen.findByText("Registro de Vendas alterado"));

    const painel = await screen.findByRole("dialog", { name: "Detalhe do evento" });
    expect(within(painel).getByText("Detalhes restritos ao seu perfil")).toBeInTheDocument();
    expect(within(painel).getByText("Ana Souza")).toBeInTheDocument();
    expect(within(painel).queryByText("O que mudou")).not.toBeInTheDocument();
    expect(within(painel).queryByText("Ver todo o histórico deste registro")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("campo de dado pessoal: diz que mudou, sem mostrar \"[dado pessoal]\" como se fosse valor", async () => {
    const user = userEvent.setup();
    mocks.list.mockResolvedValue({
      items: [{ ...eventos[0], changes: { email: ["[dado pessoal]", "[dado pessoal]"], status: ["ativo", "inativo"] }, restricted: false }],
      nextCursor: null,
    });
    renderPage();
    await user.click(await screen.findByText("Alterou o cliente Padaria Sol"));

    const painel = await screen.findByRole("dialog", { name: "Detalhe do evento" });
    expect(within(painel).getByText("E-mail alterado (dado pessoal, o valor não fica na auditoria)")).toBeInTheDocument();
    expect(within(painel).getByText("Situação de ativo para inativo")).toBeInTheDocument();
    expect(within(painel).queryByText(/\[dado pessoal\]/u)).not.toBeInTheDocument();
  });
});
