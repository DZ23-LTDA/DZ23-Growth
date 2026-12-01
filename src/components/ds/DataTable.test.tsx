import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { expectNoAxeViolations } from "@/test/axe";

interface Cliente {
  id: string;
  nome: string;
  cidade: string;
  demo?: boolean;
}

const ROWS: Cliente[] = [
  { id: "c1", nome: "Padaria Sol", cidade: "Recife" },
  { id: "c2", nome: "Mercado Lua", cidade: "Olinda", demo: true },
];

const COLUMNS: DataTableColumn<Cliente>[] = [
  { id: "nome", header: "Nome", cell: (row) => row.nome },
  { id: "cidade", header: "Cidade", cell: (row) => row.cidade },
];

const matchMediaOriginal = window.matchMedia;
const larguraOriginal = window.innerWidth;

/** Simula a largura da janela: `innerWidth` e `matchMedia` de min/max-width coerentes. */
function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query);
      const max = /max-width:\s*(\d+)px/.exec(query);
      const matches =
        (min ? width >= Number(min[1]) : true) && (max ? width <= Number(max[1]) : true);
      return {
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

function renderTable(extra: Partial<React.ComponentProps<typeof DataTable<Cliente>>> = {}) {
  return render(
    <DataTable<Cliente>
      label="Clientes"
      columns={COLUMNS}
      rows={ROWS}
      getRowId={(row) => row.id}
      state="ready"
      emptyState={<p>Nenhum cliente ainda.</p>}
      isDemo={(row) => Boolean(row.demo)}
      {...extra}
    />,
  );
}

describe("DataTable", () => {
  beforeEach(() => {
    setViewport(1280);
  });

  afterEach(() => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: matchMediaOriginal,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      writable: true,
      value: larguraOriginal,
    });
  });

  it("em 390 px (matchMedia falso) vira lista de cartões, sem tabela", async () => {
    setViewport(390);
    expect(window.matchMedia("(min-width: 640px)").matches).toBe(false);
    const { container } = renderTable();
    const lista = screen.getByRole("list", { name: "Clientes" });
    expect(within(lista).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByRole("table")).toBeNull();
    expect(within(lista).getAllByText("Cidade")).toHaveLength(2);
    await expectNoAxeViolations(container);
  });

  it("em 1280 px renderiza tabela com cabeçalhos", async () => {
    const { container } = renderTable();
    const tabela = screen.getByRole("table", { name: "Clientes" });
    expect(within(tabela).getAllByRole("columnheader").map((th) => th.textContent)).toEqual([
      "Nome",
      "Cidade",
    ]);
    expect(within(tabela).getAllByRole("row")).toHaveLength(3);
    expect(screen.queryByRole("list")).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("linha de demonstração mostra o selo Demonstração (tabela e cartões)", () => {
    const { unmount } = renderTable();
    const linhas = screen.getAllByRole("row");
    expect(within(linhas[2]).getByText("Demonstração")).toBeInTheDocument();
    expect(within(linhas[1]).queryByText("Demonstração")).toBeNull();
    unmount();

    setViewport(390);
    renderTable();
    const itens = screen.getAllByRole("listitem");
    expect(within(itens[1]).getByText("Demonstração")).toBeInTheDocument();
    expect(within(itens[0]).queryByText("Demonstração")).toBeNull();
  });

  it("F3: sem isDemo, registro do servidor com __demo: true já mostra o selo (e o real não)", () => {
    type Registro = { id: string; name: string; __demo?: unknown };
    const registros: Registro[] = [
      { id: "r1", name: "Cliente de verdade" },
      { id: "r2", name: "Cliente Exemplo 1", __demo: true },
      { id: "r3", name: "Marca em texto", __demo: "true" },
    ];
    const tabela = (largura: number) => {
      setViewport(largura);
      return render(
        <DataTable<Registro>
          label="Clientes"
          columns={[{ id: "name", header: "Nome", cell: (row) => row.name }]}
          rows={registros}
          getRowId={(row) => row.id}
          state="ready"
          emptyState={<p>Nenhum cliente ainda.</p>}
        />,
      );
    };
    const largo = tabela(1280);
    const linhas = screen.getAllByRole("row");
    expect(within(linhas[2]).getByText("Demonstração")).toBeInTheDocument();
    expect(within(linhas[1]).queryByText("Demonstração")).toBeNull();
    expect(within(linhas[3]).queryByText("Demonstração")).toBeNull();
    largo.unmount();
    tabela(390);
    const itens = within(screen.getByRole("list", { name: "Clientes" })).getAllByRole("listitem");
    expect(itens.map((item) => within(item).queryByText("Demonstração") !== null)).toEqual([false, true, false]);
  });

  it("lista vazia mostra o emptyState", () => {
    renderTable({ rows: [] });
    expect(screen.getByText("Nenhum cliente ainda.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("carregando marca aria-busy e não mostra as linhas nem o vazio", () => {
    const { container } = renderTable({ state: "loading" });
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.getByText("Carregando…")).toBeInTheDocument();
    expect(screen.queryByText("Padaria Sol")).toBeNull();
    expect(screen.queryByText("Nenhum cliente ainda.")).toBeNull();
  });

  it("linha clicável responde a clique e a Enter, na tabela e nos cartões", async () => {
    const abrir = vi.fn();
    const { container, unmount } = renderTable({ onRowClick: abrir });
    const linha = screen.getByText("Padaria Sol").closest("tr") as HTMLElement;
    fireEvent.click(linha);
    fireEvent.keyDown(linha, { key: "Enter" });
    expect(abrir).toHaveBeenCalledTimes(2);
    expect(abrir).toHaveBeenLastCalledWith(ROWS[0]);
    await expectNoAxeViolations(container);
    unmount();

    setViewport(390);
    const cartoes = renderTable({ onRowClick: abrir });
    const botao = screen.getByRole("button", { name: /Mercado Lua/ });
    fireEvent.click(botao);
    expect(abrir).toHaveBeenLastCalledWith(ROWS[1]);
    await expectNoAxeViolations(cartoes.container);
  });

  it("FIX1: clique ou Enter num controle dentro da linha (botão, link, input) não abre a linha", () => {
    const abrir = vi.fn();
    const excluir = vi.fn();
    const columns: DataTableColumn<Cliente>[] = [
      ...COLUMNS,
      {
        id: "acoes",
        header: "Ações",
        cell: (row) => (
          <span>
            <button type="button" onClick={() => excluir(row.id)}>Excluir {row.nome}</button>
            <a href="#detalhe">Ver {row.nome}</a>
            <input aria-label={`Nota de ${row.nome}`} />
          </span>
        ),
      },
    ];
    renderTable({ onRowClick: abrir, columns });

    const botao = screen.getByRole("button", { name: "Excluir Padaria Sol" });
    fireEvent.click(botao);
    fireEvent.keyDown(botao, { key: "Enter" });
    fireEvent.click(screen.getByRole("link", { name: "Ver Padaria Sol" }));
    const campo = screen.getByRole("textbox", { name: "Nota de Padaria Sol" });
    fireEvent.click(campo);
    fireEvent.keyDown(campo, { key: "Enter" });
    fireEvent.keyDown(campo, { key: " " });

    expect(excluir).toHaveBeenCalledWith("c1");
    expect(abrir).not.toHaveBeenCalled();

    // A linha em si continua abrindo.
    fireEvent.click(screen.getByText("Padaria Sol").closest("td") as HTMLElement);
    expect(abrir).toHaveBeenCalledWith(ROWS[0]);
  });
});
