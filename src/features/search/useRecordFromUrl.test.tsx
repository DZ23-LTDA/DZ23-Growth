import { render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessResource } from "../../../backend/shared/src/access-control";

import { useRecordFromUrl } from "./useRecordFromUrl";

const toastError = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { error: toastError } }));
// F1-FIX9: `?novo=1` respeita a permissão de criar do perfil.
const accessState = vi.hoisted(() => ({ denyCreate: [] as string[], status: "ready" as "ready" | "loading" | "error" }));
vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({
    status: accessState.status,
    access: null,
    can: (resource: string, action = "view") => accessState.status === "ready" && !(action === "create" && accessState.denyCreate.includes(resource)),
  }),
}));

interface Item {
  id: string;
  name: string;
}

const ITEMS: Item[] = [
  { id: "c1", name: "João da Silva" },
  { id: "c2", name: "Maria" },
];

type ProbeProps = {
  records: Item[];
  ready: boolean;
  onOpen: (item: Item) => void;
  onCreate?: (variant: string | null) => void;
  createResource?: AccessResource | ((variant: string | null) => AccessResource);
};

function Probe(props: ProbeProps) {
  const { onCreate, createResource = "customers", ...rest } = props;
  useRecordFromUrl(onCreate ? { ...rest, onCreate, createResource } : rest);
  const location = useLocation();
  return <output data-testid="local">{`${location.pathname}${location.search}`}</output>;
}

function renderAt(url: string, props: Parameters<typeof Probe>[0]) {
  const view = render(
    <MemoryRouter initialEntries={[url]}>
      <Probe {...props} />
    </MemoryRouter>,
  );
  return {
    ...view,
    rerenderWith: (next: Parameters<typeof Probe>[0]) =>
      view.rerender(
        <MemoryRouter initialEntries={[url]}>
          <Probe {...next} />
        </MemoryRouter>,
      ),
  };
}

describe("useRecordFromUrl (F1-G2) — a tela abre o registro achado na busca", () => {
  beforeEach(() => {
    toastError.mockReset();
    accessState.denyCreate = [];
    accessState.status = "ready";
  });

  it("?registro=<id> abre o registro e tira o parâmetro do endereço", () => {
    const onOpen = vi.fn();
    renderAt("/dashboard/contatos?registro=c2", { records: ITEMS, ready: true, onOpen });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(ITEMS[1]);
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/contatos$/u);
  });

  it("espera a lista carregar antes de decidir", () => {
    const onOpen = vi.fn();
    const view = renderAt("/dashboard/contatos?registro=c1", { records: [], ready: false, onOpen });
    expect(onOpen).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(screen.getByTestId("local")).toHaveTextContent("?registro=c1");

    view.rerenderWith({ records: ITEMS, ready: true, onOpen });
    expect(onOpen).toHaveBeenCalledWith(ITEMS[0]);
  });

  it("registro que não está na lista (excluído ou sem permissão) avisa e não abre nada", () => {
    const onOpen = vi.fn();
    renderAt("/dashboard/contatos?registro=nao-existe", { records: ITEMS, ready: true, onOpen });
    expect(onOpen).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toMatch(/Não encontramos esse registro/u);
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/contatos$/u);
  });

  it("?novo=1 abre o formulário de criação uma vez e limpa o endereço", () => {
    const onOpen = vi.fn();
    const onCreate = vi.fn();
    renderAt("/dashboard/contatos?novo=1", { records: [], ready: false, onOpen, onCreate });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/contatos$/u);
  });

  it("F1-G3: ?novo=1&tipo=<variante> passa a variante ao formulário e limpa os dois parâmetros", () => {
    const onCreate = vi.fn();
    renderAt("/dashboard/financeiro?novo=1&tipo=pagar&aba=x", { records: [], ready: false, onOpen: vi.fn(), onCreate });
    expect(onCreate).toHaveBeenCalledWith("pagar");
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/financeiro\?aba=x$/u);
  });

  it("F1-G3: ?novo=1 sem tipo passa variante nula", () => {
    const onCreate = vi.fn();
    renderAt("/dashboard/financeiro?novo=1", { records: [], ready: false, onOpen: vi.fn(), onCreate });
    expect(onCreate).toHaveBeenCalledWith(null);
  });

  it("sem parâmetro não faz nada; outros parâmetros ficam", () => {
    const onOpen = vi.fn();
    const onCreate = vi.fn();
    renderAt("/dashboard/configuracoes?section=notificacoes", { records: ITEMS, ready: true, onOpen, onCreate });
    expect(onOpen).not.toHaveBeenCalled();
    expect(onCreate).not.toHaveBeenCalled();
    expect(screen.getByTestId("local")).toHaveTextContent("?section=notificacoes");
  });

  it("F1-FIX9: ?novo=1 sem permissão de criar avisa e não abre o formulário", () => {
    accessState.denyCreate = ["customers"];
    const onCreate = vi.fn();
    renderAt("/dashboard/contatos?novo=1", { records: [], ready: false, onOpen: vi.fn(), onCreate, createResource: "customers" });
    expect(onCreate).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/^Seu perfil não permite criar/u), expect.anything());
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/contatos$/u);
  });

  it("F1-FIX9: a permissão segue a variante (?tipo=pagar exige contas a pagar)", () => {
    accessState.denyCreate = ["finance_payables"];
    const onCreate = vi.fn();
    const createResource = (variant: string | null): AccessResource => (variant === "pagar" ? "finance_payables" : "finance_receivables");
    renderAt("/dashboard/financeiro?novo=1&tipo=pagar", { records: [], ready: false, onOpen: vi.fn(), onCreate, createResource });
    expect(onCreate).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith("Seu perfil não permite criar contas a pagar.", expect.anything());
  });

  it("F1-FIX9: enquanto o acesso carrega, espera antes de decidir", () => {
    accessState.status = "loading";
    const onCreate = vi.fn();
    const view = renderAt("/dashboard/contatos?novo=1", { records: [], ready: false, onOpen: vi.fn(), onCreate });
    expect(onCreate).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    accessState.status = "ready";
    view.rerenderWith({ records: [], ready: false, onOpen: vi.fn(), onCreate });
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("F1-FIX12 item D: acesso que falhou ao carregar avisa a falha (não 'seu perfil não permite') e não abre", () => {
    accessState.status = "error";
    const onCreate = vi.fn();
    renderAt("/dashboard/contatos?novo=1", { records: [], ready: false, onOpen: vi.fn(), onCreate, createResource: "customers" });
    expect(onCreate).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toBe("Não foi possível verificar sua permissão");
    expect(toastError.mock.calls[0][0]).not.toMatch(/Seu perfil não permite/u);
    expect(screen.getByTestId("local")).toHaveTextContent(/^\/dashboard\/contatos$/u);
  });
});
