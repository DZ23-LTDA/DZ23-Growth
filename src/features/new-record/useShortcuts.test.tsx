import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommandPalette } from "@/components/system/CommandPalette";
import { usePreferencesStore } from "@/stores/preferencesStore";

import { NewRecordMenu } from "./NewRecordMenu";
import { openNewRecord } from "./openNewRecord";
import { SHORTCUT_WINDOW_MS, isEditableTarget } from "./useShortcuts";

const access = vi.hoisted(() => ({ can: (() => true) as (resource: string, action: string) => boolean }));

vi.mock("./useNewRecordAccess", () => ({ useNewRecordCan: () => access.can }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.nao_definido };
});
// O menu ("Ir para" da paleta) não importa aqui; quem decide o "Novo" é `useNewRecordCan`, mockado acima.
vi.mock("@/components/layout/useShellMenu", () => ({
  useShellMenu: () => ({ home: null, sections: [], ordered: [] }),
}));
vi.mock("@/hooks/useTenant", () => ({
  useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A" } } }),
}));
vi.mock("@/services/search.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/search.service")>();
  return { ...actual, searchRecords: vi.fn().mockResolvedValue({ results: [], tookMs: 1 }) };
});

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="local">{`${location.pathname}${location.search}`}</output>;
}

function renderShell() {
  return render(
    <MemoryRouter initialEntries={["/dashboard"]}>
      <NewRecordMenu />
      <CommandPalette />
      <LocationProbe />
    </MemoryRouter>,
  );
}

function press(key: string, init: KeyboardEventInit = {}, target: Element | Document = document.body) {
  fireEvent.keyDown(target, { key, ...init });
}

function local(): string {
  return screen.getByTestId("local").textContent ?? "";
}

describe("Atalhos N + letra (F1-G3, risco 5)", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    access.can = () => true;
    usePreferencesStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.querySelectorAll("[data-teste-campo]").forEach((element) => element.remove());
  });

  it("N C fora de campo abre o formulário de novo cliente", () => {
    renderShell();
    press("n");
    press("c");
    expect(local()).toBe("/dashboard/contatos?novo=1");
  });

  it("N S abre o formulário de serviço e N D o de despesa", () => {
    renderShell();
    press("n");
    press("s");
    expect(local()).toBe("/dashboard/produtos?novo=1&tipo=servico");
    press("n");
    press("d");
    expect(local()).toBe("/dashboard/financeiro?novo=1&tipo=pagar");
  });

  it("atalho ignorado em campo: 'n' 'c' digitados num input, textarea, select ou área editável não abrem nada", () => {
    renderShell();
    const campos: HTMLElement[] = [
      document.createElement("input"),
      document.createElement("textarea"),
      document.createElement("select"),
    ];
    const editavel = document.createElement("div");
    editavel.setAttribute("contenteditable", "true");
    const caixa = document.createElement("div");
    caixa.setAttribute("role", "combobox");
    const dentroDeCaixa = document.createElement("span");
    const caixaTexto = document.createElement("div");
    caixaTexto.setAttribute("role", "textbox");
    caixaTexto.appendChild(dentroDeCaixa);
    campos.push(editavel, caixa, dentroDeCaixa);
    for (const element of [...campos, caixaTexto]) {
      element.setAttribute("data-teste-campo", "");
      if (!element.parentElement) document.body.appendChild(element);
    }

    for (const campo of campos) {
      press("n", {}, campo);
      press("c", {}, campo);
      expect(local(), campo.outerHTML).toBe("/dashboard");
      expect(isEditableTarget(campo), campo.outerHTML).toBe(true);
    }
    expect(isEditableTarget(document.body)).toBe(false);
  });

  it("'n' num campo e 'c' fora dele também não abrem (a sequência começa fora do campo)", () => {
    renderShell();
    const campo = document.createElement("input");
    campo.setAttribute("data-teste-campo", "");
    document.body.appendChild(campo);
    press("n", {}, campo);
    press("c");
    expect(local()).toBe("/dashboard");
  });

  it("depois de 1,5 s sem a segunda tecla a sequência expira", () => {
    vi.useFakeTimers();
    renderShell();
    press("n");
    act(() => { vi.advanceTimersByTime(SHORTCUT_WINDOW_MS + 1); });
    press("c");
    expect(local()).toBe("/dashboard");
  });

  it("Ctrl+N, Alt+N, AltGr (Ctrl+Alt) e Meta não iniciam nem completam a sequência", () => {
    renderShell();
    press("n", { ctrlKey: true });
    press("c");
    press("n", { altKey: true });
    press("c");
    press("n");
    press("c", { ctrlKey: true, altKey: true });
    press("n", { metaKey: true });
    press("c");
    press("n");
    press("c", { altKey: true });
    expect(local()).toBe("/dashboard");
  });

  it("dentro de um diálogo aberto o atalho não dispara (não larga um formulário pela metade)", () => {
    renderShell();
    const dialogo = document.createElement("div");
    dialogo.setAttribute("role", "dialog");
    dialogo.setAttribute("data-teste-campo", "");
    const botao = document.createElement("button");
    dialogo.appendChild(botao);
    document.body.appendChild(dialogo);
    press("n", {}, botao);
    press("c", {}, botao);
    expect(local()).toBe("/dashboard");
  });

  it("F4-J1: N N (nota fiscal) leva às vendas, de onde a nota é emitida, para quem pode criar nota; sem fiscal.create não faz nada", () => {
    const first = renderShell();
    press("n");
    press("n");
    expect(local()).toBe("/dashboard/vendas");
    first.unmount();
    access.can = (resource, action) => !(resource === "fiscal" && action === "create");
    renderShell();
    press("n");
    press("n");
    expect(local()).toBe("/dashboard");
  });

  it("F3-J1: N T abre a nova transferência em Contas bancárias, N B a nova cobrança e N I a Conciliação na aba 'A conciliar'", () => {
    renderShell();
    press("n");
    press("t");
    expect(local()).toBe("/dashboard/bancos?novo=1");
    press("n");
    press("b");
    expect(local()).toBe("/dashboard/cobrancas?novo=1");
    press("n");
    press("i");
    expect(local()).toBe("/dashboard/conciliacao?aba=conciliar");
  });

  it("F2-J1: N V e N O abrem o formulário único; N F o cadastro de fornecedor; N L o Funil", () => {
    renderShell();
    press("n");
    press("v");
    expect(local()).toBe("/dashboard/vendas/novo?novo=venda");
    press("n");
    press("o");
    expect(local()).toBe("/dashboard/vendas/novo?novo=orcamento");
    press("n");
    press("f");
    expect(local()).toBe("/dashboard/fornecedores?novo=1");
    press("n");
    press("l");
    expect(local()).toBe("/dashboard/funil?novo=1");
  });

  it("sem permissão de criar produto, N P não abre", () => {
    access.can = (resource, action) => !(resource === "products" && action === "create");
    renderShell();
    press("n");
    press("p");
    expect(local()).toBe("/dashboard");
    press("n");
    press("c");
    expect(local()).toBe("/dashboard/contatos?novo=1");
  });

  it("desligar atalhos: com a preferência desligada, N C não abre e Ctrl+K abre a paleta", () => {
    usePreferencesStore.getState().update({ singleKeyShortcuts: false });
    renderShell();
    press("n");
    press("c");
    expect(local()).toBe("/dashboard");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "Buscar no DZ23" })).toBeInTheDocument();
  });

  it("religar volta a funcionar sem recarregar a tela", () => {
    usePreferencesStore.getState().update({ singleKeyShortcuts: false });
    renderShell();
    act(() => { usePreferencesStore.getState().update({ singleKeyShortcuts: true }); });
    press("n");
    press("c");
    expect(local()).toBe("/dashboard/contatos?novo=1");
  });

  it("openNewRecord de fora do menu (missões, paleta) passa pela mesma checagem de fase e permissão", () => {
    access.can = (resource) => resource !== "tasks";
    renderShell();
    act(() => openNewRecord("tarefa"));
    expect(local()).toBe("/dashboard");
    // F4-J1: a nota fiscal vale na fase atual; aqui só a permissão de criar decide (liberada neste teste).
    act(() => openNewRecord("nota"));
    expect(local()).toBe("/dashboard/vendas");
    // F2-J1: N K vai direto ao formulário único no modo contrato.
    act(() => openNewRecord("contrato"));
    expect(local()).toBe("/dashboard/vendas/novo?novo=contrato");
  });
});
