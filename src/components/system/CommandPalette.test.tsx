import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopbarSearch } from "@/components/layout/TopbarSearch";
import { RECORD_SEARCH_DEBOUNCE_MS } from "@/features/search/useRecordSearch";
import { ApiError } from "@/lib/http/ApiError";
import type { SearchRecordsResponse } from "@/services/search.service";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";
import type { User } from "@/types/auth";

import { CommandPalette } from "./CommandPalette";

const state = vi.hoisted(() => ({
  user: null as unknown,
  access: null as unknown,
  companyId: "empresa-a",
}));

const searchRecords = vi.hoisted(() => vi.fn());

vi.mock("@/services/search.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/search.service")>();
  return { ...actual, searchRecords };
});
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: state.user, loading: false }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => (state.access as ReturnType<typeof fakeAccess> | null) ?? fakeAccess(),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: state.companyId, name: `Empresa ${state.companyId}` } } }),
}));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.nao_definido };
});

function makeUser(): User {
  return { id: "u1", name: "Dona A", email: "dona@a.test", role: "admin", permissions: [] };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="local">{`${location.pathname}${location.search}`}</output>;
}

function App() {
  return (
    <MemoryRouter initialEntries={["/dashboard"]}>
      <TopbarSearch />
      <CommandPalette />
      <LocationProbe />
    </MemoryRouter>
  );
}

function renderApp() {
  return render(<App />);
}

function pressCtrlK(init: KeyboardEventInit = {}) {
  fireEvent.keyDown(document, { key: "k", ctrlKey: true, ...init });
}

function paletteInput(): HTMLInputElement {
  return within(screen.getByRole("dialog")).getByRole("combobox") as HTMLInputElement;
}

/**
 * Digita na paleta e espera a busca terminar DENTRO do act: o debounce de 200 ms e a resposta do
 * servidor (mock) acontecem aqui, e não soltos depois do teste. Sem isso, com a máquina carregada,
 * o temporizador dispara fora do act e o React avisa (a suíte exige 0 avisos).
 */
async function typeSearch(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.type(paletteInput(), text);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, RECORD_SEARCH_DEBOUNCE_MS + 50));
  });
}

function response(results: SearchRecordsResponse["results"]): SearchRecordsResponse {
  return { results, tookMs: 4 };
}

/** Promessa controlada pelo teste, para simular resposta lenta do servidor. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("CommandPalette (F1-G2) — uma só paleta", () => {
  beforeEach(() => {
    // O cmdk rola o item selecionado para a vista; o jsdom não implementa rolagem.
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    state.user = makeUser();
    state.access = null;
    state.companyId = "empresa-a";
    searchRecords.mockReset();
    searchRecords.mockResolvedValue(response([]));
  });

  afterEach(() => {
    // Desmonta antes de voltar aos relógios reais: o efeito da busca cancela o temporizador e a
    // requisição pendentes, então nada chega depois do fim do teste.
    cleanup();
    for (const [, opcoes] of searchRecords.mock.calls) {
      const sinal = (opcoes as { signal?: AbortSignal } | undefined)?.signal;
      expect(sinal === undefined || sinal.aborted).toBe(true);
    }
    vi.useRealTimers();
  });

  it("Ctrl+K e Cmd+K abrem; tecla sozinha, AltGr (Ctrl+Alt) e K dentro de campo sem Ctrl não abrem", () => {
    renderApp();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(document, { key: "k" });
    fireEvent.keyDown(document, { key: "k", ctrlKey: true, altKey: true });
    const campo = document.createElement("input");
    document.body.appendChild(campo);
    campo.focus();
    fireEvent.keyDown(campo, { key: "k" });
    campo.remove();
    expect(screen.queryByRole("dialog")).toBeNull();

    pressCtrlK();
    expect(screen.getByRole("dialog", { name: "Buscar no DZ23" })).toBeInTheDocument();
    pressCtrlK();
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(document, { key: "K", metaKey: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("o campo do topo abre a paleta; Esc fecha e devolve o foco ao gatilho", async () => {
    const user = userEvent.setup();
    renderApp();
    const gatilho = screen.getByRole("button", { name: /Buscar no sistema/u });

    await user.click(gatilho);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(paletteInput()).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(gatilho).toHaveFocus());
  });

  it("digitar 'jo' chama o servidor uma vez, 200 ms depois, e cancela a busca anterior", async () => {
    vi.useFakeTimers();
    const primeira = deferred<SearchRecordsResponse>();
    searchRecords.mockReturnValueOnce(primeira.promise).mockResolvedValue(response([]));
    renderApp();
    pressCtrlK();

    fireEvent.change(paletteInput(), { target: { value: "j" } });
    fireEvent.change(paletteInput(), { target: { value: "jo" } });
    act(() => {
      vi.advanceTimersByTime(199);
    });
    expect(searchRecords).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(searchRecords).toHaveBeenCalledTimes(1);
    const [termo, opcoes] = searchRecords.mock.calls[0];
    expect(termo).toBe("jo");
    expect(opcoes.companyId).toBe("empresa-a");
    const sinalAnterior = opcoes.signal as AbortSignal;
    expect(sinalAnterior.aborted).toBe(false);

    fireEvent.change(paletteInput(), { target: { value: "joa" } });
    expect(sinalAnterior.aborted).toBe(true);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(searchRecords).toHaveBeenCalledTimes(2);
    expect(searchRecords.mock.calls[1][0]).toBe("joa");
    // Deixa a segunda resposta chegar dentro do act (sem aviso no fim do teste).
    await act(async () => {
      await Promise.resolve();
    });
  });

  it("menos de 2 letras não busca no servidor", () => {
    vi.useFakeTimers();
    renderApp();
    pressCtrlK();
    fireEvent.change(paletteInput(), { target: { value: "j" } });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(searchRecords).not.toHaveBeenCalled();
  });

  it("resultado aparece como opção e leva ao href do registro; demonstração tem selo", async () => {
    const user = userEvent.setup();
    searchRecords.mockResolvedValue(response([
      { type: "customer", id: "c1", title: "João da Silva", subtitle: "joao@a.test", href: "/dashboard/contatos?registro=c1" },
      { type: "product", id: "p9", title: "Joia de exemplo", href: "/dashboard/produtos?registro=p9", isDemo: true },
    ]));
    renderApp();
    pressCtrlK();
    await typeSearch(user, "jo");

    const opcao = await screen.findByRole("option", { name: /João da Silva/u });
    const demo = screen.getByRole("option", { name: /Joia de exemplo/u });
    expect(within(demo).getByText("Demonstração")).toBeInTheDocument();
    expect(within(opcao).queryByText("Demonstração")).toBeNull();

    await user.click(opcao);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard/contatos?registro=c1");
  });

  it("F4-I7: a nota fiscal achada pela chave aparece como 'Nota fiscal' e abre o detalhe dela (desde a virada da F4; antes, o endereço que o servidor mandou)", async () => {
    const user = userEvent.setup();
    const key = "35261212345678000195550010000012341000012345";
    searchRecords.mockResolvedValue(response([
      { type: "fiscal_document", id: "n1", title: "Nota 1234", subtitle: "Padaria Sol", href: "/dashboard/fiscal?registro=n1" },
    ]));
    renderApp();
    pressCtrlK();
    await typeSearch(user, key);
    const opcao = await screen.findByRole("option", { name: /Nota 1234/u });
    expect(within(opcao).getByText("Nota fiscal")).toBeInTheDocument();
    expect(searchRecords).toHaveBeenCalledWith(key, expect.objectContaining({ companyId: "empresa-a" }));
    await user.click(opcao);
    // F4-J1: com a fase em F4 o resultado abre `/dashboard/fiscal/:id` (o endereço do servidor só vale em fase anterior; ver search-results.test.ts).
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard/fiscal/n1");
  });
  it("'novo cli' lista 'Novo cliente', que abre o formulário na tela de clientes", async () => {
    const user = userEvent.setup();
    renderApp();
    pressCtrlK();
    await typeSearch(user, "novo cli");

    const criar = screen.getByRole("group", { name: "Criar" });
    const novoCliente = within(criar).getByRole("option", { name: /Novo cliente/u });
    expect(within(criar).queryByRole("option", { name: /Nova oportunidade/u })).toBeNull();

    await user.click(novoCliente);
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard/contatos?novo=1");
  });

  it("acentos e maiúsculas não atrapalham a busca local ('inicio' acha 'Início')", async () => {
    const user = userEvent.setup();
    renderApp();
    pressCtrlK();
    await typeSearch(user, "inicio");
    expect(within(screen.getByRole("group", { name: "Ir para" })).getByRole("option", { name: /Início/u })).toBeInTheDocument();
  });

  it("tela sem permissão de ver não aparece em 'Ir para' nem em 'Criar'", () => {
    // F1-FIX7 item 8: o Financeiro abre com receber OU pagar; some só sem os dois.
    state.access = fakeAccess({ deny: ["finance_receivables", "finance_payables", "customers"] });
    renderApp();
    pressCtrlK();

    const irPara = screen.getByRole("group", { name: "Ir para" });
    expect(within(irPara).queryByRole("option", { name: /Financeiro/u })).toBeNull();
    expect(within(irPara).queryByRole("option", { name: /^Clientes/u })).toBeNull();
    expect(within(irPara).getByRole("option", { name: /Produtos/u })).toBeInTheDocument();
    const criar = screen.getByRole("group", { name: "Criar" });
    expect(within(criar).queryByRole("option", { name: /Novo cliente/u })).toBeNull();
    expect(within(criar).getByRole("option", { name: /Novo produto/u })).toBeInTheDocument();
  });

  it("'Ir para' leva à tela", async () => {
    const user = userEvent.setup();
    renderApp();
    pressCtrlK();
    await user.click(within(screen.getByRole("group", { name: "Ir para" })).getByRole("option", { name: /Financeiro/u }));
    expect(screen.getByTestId("local")).toHaveTextContent("/dashboard/financeiro");
  });

  it("erro da busca mostra 'Não foi possível buscar agora' sem esconder as seções locais", async () => {
    const user = userEvent.setup();
    searchRecords.mockRejectedValue(new ApiError({ code: "server", message: "x", httpStatus: 500 }));
    renderApp();
    pressCtrlK();
    await typeSearch(user, "pr");

    expect(await screen.findByText(/Não foi possível buscar agora/u)).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Ir para" })).getByRole("option", { name: /Produtos/u })).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Criar" })).getByRole("option", { name: /Novo produto/u })).toBeInTheDocument();
  });

  it("busca sem resultado (inclusive quando o acesso ainda não libera nada) explica o porquê", async () => {
    const user = userEvent.setup();
    renderApp();
    pressCtrlK();
    await typeSearch(user, "zzz");

    expect(await screen.findByText(/Nenhum registro encontrado para “zzz”/u)).toBeInTheDocument();
    expect(screen.getByText(/só aparecem registros que você tem permissão para ver/iu)).toBeInTheDocument();
  });

  it("403 de empresa diferente da sessão vira aviso claro", async () => {
    const user = userEvent.setup();
    searchRecords.mockRejectedValue(new ApiError({
      code: "forbidden", message: "x", httpStatus: 403, details: { serverCode: "SEARCH_COMPANY_NOT_IN_SESSION" },
    }));
    renderApp();
    pressCtrlK();
    await typeSearch(user, "jo");
    expect(await screen.findByText(/A busca vale só para a empresa aberta/u)).toBeInTheDocument();
  });

  it("risco 1: ao trocar de empresa, o resultado da anterior some e a paleta fecha", async () => {
    const user = userEvent.setup();
    searchRecords.mockResolvedValue(response([
      { type: "customer", id: "c1", title: "Cliente da A", href: "/dashboard/contatos?registro=c1" },
    ]));
    const { rerender } = renderApp();
    pressCtrlK();
    await typeSearch(user, "cliente");
    expect(await screen.findByRole("option", { name: /Cliente da A/u })).toBeInTheDocument();

    state.companyId = "empresa-b";
    searchRecords.mockResolvedValue(response([]));
    rerender(<App />);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Cliente da A")).toBeNull();

    pressCtrlK();
    expect(paletteInput()).toHaveValue("");
    expect(screen.queryByText("Cliente da A")).toBeNull();
  });

  it("risco 1: resposta atrasada da empresa anterior nunca aparece depois da troca", async () => {
    const user = userEvent.setup();
    const atrasada = deferred<SearchRecordsResponse>();
    searchRecords.mockReturnValueOnce(atrasada.promise);
    const { rerender } = renderApp();
    pressCtrlK();
    await typeSearch(user, "cl");
    await waitFor(() => expect(searchRecords).toHaveBeenCalledTimes(1));
    const sinal = searchRecords.mock.calls[0][1].signal as AbortSignal;

    state.companyId = "empresa-b";
    rerender(<App />);
    expect(sinal.aborted).toBe(true);

    pressCtrlK();
    await act(async () => {
      atrasada.resolve(response([{ type: "customer", id: "c1", title: "Cliente da A", href: "/dashboard/contatos?registro=c1" }]));
    });
    expect(screen.queryByText("Cliente da A")).toBeNull();
  });

  it("existe um só diálogo de comandos montado (o campo do topo reusa a mesma paleta)", async () => {
    const user = userEvent.setup();
    renderApp();
    await user.click(screen.getByRole("button", { name: /Buscar no sistema/u }));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.querySelectorAll("[cmdk-root]")).toHaveLength(1);
  });

  it("só a paleta usa o componente de comandos no app", () => {
    const fontes = import.meta.glob<string>(["/src/**/*.tsx", "!/src/**/*.test.tsx", "!/src/components/ui/**"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const usam = Object.entries(fontes)
      .filter(([, codigo]) => /from "@\/components\/ui\/command"|from "cmdk"/u.test(codigo))
      .map(([arquivo]) => arquivo);
    expect(usam).toEqual(["/src/components/system/CommandPalette.tsx"]);
  });

  it("sem violações de acessibilidade com a paleta aberta e resultados", async () => {
    const user = userEvent.setup();
    searchRecords.mockResolvedValue(response([
      { type: "customer", id: "c1", title: "João da Silva", href: "/dashboard/contatos?registro=c1" },
    ]));
    renderApp();
    pressCtrlK();
    await typeSearch(user, "jo");
    await screen.findByRole("option", { name: /João da Silva/u });
    await expectNoAxeViolations(document.body);
  });
});
