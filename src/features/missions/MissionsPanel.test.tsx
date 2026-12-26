import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MissionsResponse } from "@/app/modules/missions";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { api } from "@/lib/api";
import { ContactsPage } from "@/pages/ContactsPage";
import { expectNoAxeViolations } from "@/test/axe";

import { MissionsPanel } from "./MissionsPanel";
import { missionsQueryKey } from "./useMissions";

vi.mock("@/lib/api", () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));

// A tela de clientes de verdade, com os dados falsos (o formulário vira um diálogo simples).
// F2-G1: a tela de clientes usa o domínio de pessoas; o formulário é o `PartyForm`.
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/parties/PartyForm", () => ({
  PartyForm: (props: { open: boolean; party: { name: string } | null }) =>
    props.open ? <div role="dialog" aria-label={props.party ? `Editar ${props.party.name}` : "Novo cliente"} /> : null,
}));

// F1-D3 (a pedido): dispensar e trazer de volta só para quem tem settings.edit (o servidor já nega).
const accessState = { canEditSettings: true };
vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({
    can: (resource: string, action = "view") => resource === "settings" && action === "edit" ? accessState.canEditSettings : true,
    access: null,
    status: "ready",
  }),
}));

const getMock = vi.mocked(api.get);
const postMock = vi.mocked(api.post);

const tenantValue = {
  tenant: { company: { id: "empresa-a" } },
  tenants: [],
  switchTenant: vi.fn(),
} as unknown as TenantContextValue;

function response(overrides: Partial<Record<string, "feita" | "a_fazer" | "dispensada">> = {}): MissionsResponse {
  const ids = ["empresa", "equipe", "primeiro_cliente", "whatsapp", "primeiro_produto", "primeira_venda_caixa"] as const;
  const missions = ids.map((id) => ({ id, status: overrides[id] ?? "a_fazer" }));
  return {
    missions,
    done: missions.filter((mission) => mission.status === "feita").length,
    total: missions.filter((mission) => mission.status !== "dispensada").length,
  };
}

function renderPanel(options: { showWhenComplete?: boolean; client?: QueryClient } = {}) {
  const client = options.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>{children}</TenantContext.Provider>
    </QueryClientProvider>
  );
  const view = render(
    <Wrapper>
      <MemoryRouter initialEntries={["/dashboard"]}>
        <Routes>
          <Route path="/dashboard" element={<MissionsPanel showWhenComplete={options.showWhenComplete} />} />
          <Route path="/dashboard/contatos" element={<ContactsPage />} />
          <Route path="*" element={<p>outra tela</p>} />
        </Routes>
      </MemoryRouter>
    </Wrapper>,
  );
  return { ...view, client };
}

describe("MissionsPanel (F1-F2)", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    accessState.canEditSettings = true;
  });

  it("sem settings.edit: nem \"Dispensar\" nem \"Trazer de volta\" aparecem; a lista continua visível", async () => {
    accessState.canEditSettings = false;
    getMock.mockResolvedValue({ data: response({ whatsapp: "dispensada" }) });
    renderPanel();

    expect(await screen.findByText("0 de 5")).toBeInTheDocument();
    expect(screen.getByText("Cadastre seu primeiro cliente")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Dispensar:/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /dispensadas \(1\)/i }));
    const dismissed = screen.getByRole("list", { name: "Missões dispensadas" });
    expect(within(dismissed).getByText(/Conecte o WhatsApp da empresa/)).toBeInTheDocument();
    expect(within(dismissed).queryByRole("button", { name: /Trazer de volta/ })).not.toBeInTheDocument();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("mostra o progresso real \"3 de 6\" e cada missão com o porquê", async () => {
    getMock.mockResolvedValue({ data: response({ empresa: "feita", equipe: "feita", primeiro_cliente: "feita" }) });
    renderPanel();

    expect(await screen.findByText("3 de 6")).toBeInTheDocument();
    expect(getMock).toHaveBeenCalledWith("/api/onboarding/missions", expect.anything());
    const bar = screen.getByRole("progressbar", { name: /primeiros passos/i });
    expect(bar).toHaveAttribute("aria-valuenow", "3");
    expect(bar).toHaveAttribute("aria-valuemax", "6");
    expect(screen.getByText("Conecte o WhatsApp da empresa")).toBeInTheDocument();
    expect(screen.getByText(/As conversas com clientes chegam ao Atendimento/)).toBeInTheDocument();
    // Missão feita não tem botão de ação; a fazer tem.
    expect(screen.queryByRole("link", { name: "Cadastrar cliente" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir o caixa" })).toHaveAttribute("href", "/dashboard/caixa");
  });

  it("F4-PEND-SRV (I7): a missão \"Configure a emissão de notas\" aparece e o botão leva às Configurações fiscais", async () => {
    getMock.mockResolvedValue({
      data: {
        missions: [{ id: "empresa", status: "feita" }, { id: "emissao_notas", status: "a_fazer" }],
        done: 1,
        total: 2,
      } satisfies MissionsResponse,
    });
    renderPanel();

    expect(await screen.findByText("1 de 2")).toBeInTheDocument();
    expect(screen.getByText("Configure a emissão de notas")).toBeInTheDocument();
    expect(screen.getByText(/a venda vira nota fiscal com um clique/u)).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Configurar notas" });
    expect(link).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    await userEvent.click(link);
    expect(await screen.findByText("outra tela")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (axe), com e sem dispensadas abertas", async () => {
    getMock.mockResolvedValue({ data: response({ empresa: "feita", whatsapp: "dispensada" }) });
    const { container } = renderPanel();
    await screen.findByText("1 de 5");
    // F1-F3: o painel também pergunta o estado da demonstração; espera a resposta antes do axe.
    await waitFor(() => expect(getMock).toHaveBeenCalledWith("/api/demo-data", expect.anything()));
    await act(async () => {});
    await expectNoAxeViolations(container);
    await userEvent.click(screen.getByRole("button", { name: /dispensadas \(1\)/i }));
    await expectNoAxeViolations(container);
  });

  it("o botão de primeiro_cliente leva a /dashboard/contatos?novo=1 e o formulário abre", async () => {
    getMock.mockResolvedValue({ data: response() });
    renderPanel();

    const link = await screen.findByRole("link", { name: "Cadastrar cliente" });
    expect(link).toHaveAttribute("href", "/dashboard/contatos?novo=1");
    await userEvent.click(link);
    expect(await screen.findByRole("dialog", { name: "Novo cliente" })).toBeInTheDocument();
  });

  it("dispensar chama o servidor, tira a missão do total e ela volta por \"Trazer de volta\"", async () => {
    getMock.mockResolvedValue({ data: response() });
    postMock.mockImplementation(async (path: string) => ({
      data: path.endsWith("/dismiss") ? response({ whatsapp: "dispensada" }) : response(),
    }));
    renderPanel();

    expect(await screen.findByText("0 de 6")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Dispensar: Conecte o WhatsApp da empresa" }));
    expect(postMock).toHaveBeenCalledWith("/api/onboarding/missions/whatsapp/dismiss", undefined, expect.anything());
    expect(await screen.findByText("0 de 5")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Conectar WhatsApp" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /dispensadas \(1\)/i }));
    const dismissed = screen.getByRole("list", { name: "Missões dispensadas" });
    await userEvent.click(within(dismissed).getByRole("button", { name: "Trazer de volta: Conecte o WhatsApp da empresa" }));
    expect(postMock).toHaveBeenCalledWith("/api/onboarding/missions/whatsapp/restore", undefined, expect.anything());
    expect(await screen.findByText("0 de 6")).toBeInTheDocument();
  });

  it("falha ao dispensar avisa e mantém a missão", async () => {
    getMock.mockResolvedValue({ data: response() });
    postMock.mockRejectedValue(new Error("offline"));
    renderPanel();

    await userEvent.click(await screen.findByRole("button", { name: "Dispensar: Conecte o WhatsApp da empresa" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/não foi possível dispensar/i);
    expect(screen.getByText("0 de 6")).toBeInTheDocument();
  });

  it("some do Início quando tudo está feito ou dispensado", async () => {
    getMock.mockResolvedValue({ data: response({
      empresa: "feita", equipe: "feita", primeiro_cliente: "feita", whatsapp: "dispensada", primeiro_produto: "feita", primeira_venda_caixa: "feita",
    }) });
    const { container } = renderPanel();
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("em Configurações > Primeiros passos aparece mesmo completo, com as dispensadas para trazer de volta", async () => {
    getMock.mockResolvedValue({ data: response({
      empresa: "feita", equipe: "feita", primeiro_cliente: "feita", whatsapp: "dispensada", primeiro_produto: "feita", primeira_venda_caixa: "feita",
    }) });
    renderPanel({ showWhenComplete: true });
    expect(await screen.findByText("5 de 5")).toBeInTheDocument();
    expect(screen.getByText(/tudo pronto/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /dispensadas \(1\)/i })).toBeInTheDocument();
  });

  it("J2-D14: quem não pode nenhuma missão não vê nada no Início e, em Configurações, lê o motivo (nunca \"0 de 0\" nem \"Tudo pronto\")", async () => {
    getMock.mockResolvedValue({ data: { missions: [], done: 0, total: 0 } });
    const inicio = renderPanel();
    await waitFor(() => expect(getMock).toHaveBeenCalled());
    await waitFor(() => expect(inicio.container).toBeEmptyDOMElement());
    inicio.unmount();
    renderPanel({ showWhenComplete: true });
    expect(await screen.findByText(/O seu perfil não tem nenhum para fazer/u)).toBeInTheDocument();
    expect(screen.queryByText(/0 de 0|Tudo pronto/u)).not.toBeInTheDocument();
  });

  it("erro ao carregar não trava nada: mensagem curta com \"Tentar de novo\"", async () => {
    getMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ data: response() });
    renderPanel();
    await userEvent.click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("0 de 6")).toBeInTheDocument();
  });

  it("o cache é por empresa (troca de empresa não mostra o progresso da anterior)", async () => {
    getMock.mockResolvedValue({ data: response({ empresa: "feita" }) });
    const { client } = renderPanel();
    await screen.findByText("1 de 6");
    expect(client.getQueryData(missionsQueryKey("empresa-a"))).toMatchObject({ done: 1 });
    expect(missionsQueryKey("empresa-a")).not.toEqual(missionsQueryKey("empresa-b"));
  });
});

describe("MissionsPanel: missão desconhecida (F1-FIX7)", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    accessState.canEditSettings = true;
  });

  it("missão que o app não conhece (ativa ou dispensada) é ignorada, sem quebrar a tela", async () => {
    const base = response();
    const missions = [
      ...base.missions,
      { id: "missao_nova_do_servidor", status: "a_fazer" },
      { id: "__proto__", status: "dispensada" },
    ] as unknown as MissionsResponse["missions"];
    getMock.mockResolvedValue({ data: { ...base, missions } });
    renderPanel();

    expect(await screen.findByText("Cadastre seu primeiro cliente")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem").length).toBeGreaterThan(0);
    // A única dispensada é desconhecida: nem o botão "Mostrar dispensadas" aparece.
    expect(screen.queryByRole("button", { name: /dispensadas/i })).not.toBeInTheDocument();
  });
});
