import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { renderWithClient } from "@/features/catalog/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError } from "@/test/parties";

import type { DreLayout } from "./api";
import { DreLayoutEditor } from "./DreLayoutEditor";
import { LAYOUT_COPIA, LAYOUT_PADRAO, copyLayout, layout } from "./test-fixtures";
import { serve, type Call } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: fake } = await import("@/test/access");
  return { useAccess: () => fake(accessState.options) };
});

let calls: Call[] = [];
const patches = () => calls.filter((call) => call.method === "PATCH");

beforeEach(() => {
  accessState.options = {};
});

function open(target: DreLayout = copyLayout(), extra: Partial<Parameters<typeof DreLayoutEditor>[0]> = {}) {
  const onOpenChange = vi.fn();
  const onSaved = vi.fn();
  const view = renderWithClient(<DreLayoutEditor open layout={target} onOpenChange={onOpenChange} onSaved={onSaved} {...extra} />);
  return { onOpenChange, onSaved, ...view };
}

const dialog = () => screen.findByRole("dialog", { name: "Modelo de DRE" });
const keysOf = (call: Call) => (call.body!.lines as Array<{ key: string }>).map((line) => line.key);

describe("editor do DRE gerencial", () => {
  it("o modelo padrão não se edita: oferece 'Duplicar para editar' e abre a cópia", async () => {
    calls = serve(api);
    const { onSaved } = open(layout());
    const panel = await dialog();
    expect(within(panel).getByText(/este é o modelo padrão/i)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Salvar modelo" })).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Apagar modelo" })).toBeNull();

    await userEvent.click(within(panel).getByRole("button", { name: "Duplicar para editar" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.path).toBe(`/api/finance/dre-layouts/${LAYOUT_PADRAO}/duplicate`);
    expect(post.body).toMatchObject({ name: "Cópia de DRE padrão" });
    expect(typeof post.body!.idempotencyKey).toBe("string");
  });

  it("renomeia e salva com as linhas na ordem", async () => {
    calls = serve(api);
    const { onSaved } = open();
    const panel = await dialog();
    const name = within(panel).getByLabelText("Nome do modelo");
    await userEvent.clear(name);
    await userEvent.type(name, "DRE da loja 2");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]!.path).toBe(`/api/finance/dre-layouts/${LAYOUT_COPIA}`);
    expect(patches()[0]!.body).toMatchObject({ name: "DRE da loja 2" });
    expect(keysOf(patches()[0]!)).toEqual(["receita_bruta", "despesas_operacionais", "resultado"]);
    expect(patches()[0]!.body!.lines).toEqual(copyLayout().lines.map(({ key, label, kind, dreGroups, categoryIds, formula, showPercent }) => ({ key, label, kind, dreGroups, categoryIds, formula, showPercent })));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
  });

  it("reordena com as setas do teclado e avisa a nova posição", async () => {
    calls = serve(api);
    open();
    const panel = await dialog();
    const handle = within(panel).getByRole("button", { name: /Mover “\(−\) Despesas operacionais”/ });
    handle.focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(within(panel).getByRole("status")).toHaveTextContent("“(−) Despesas operacionais” agora é a linha 1 de 3");
    // o foco acompanha a linha que se mexeu
    expect(within(panel).getByRole("button", { name: /Mover “\(−\) Despesas operacionais”/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    expect(within(panel).getByRole("status")).toHaveTextContent("agora é a linha 3 de 3");
    await userEvent.keyboard("{ArrowDown}");
    expect(within(panel).getByRole("status")).toHaveTextContent("agora é a linha 3 de 3");

    await userEvent.click(within(panel).getByRole("button", { name: "Subir “(−) Despesas operacionais”" }));
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(keysOf(patches()[0]!)).toEqual(["receita_bruta", "despesas_operacionais", "resultado"]);
  });

  it("arrastar uma linha para cima de outra também reordena", async () => {
    calls = serve(api);
    open();
    const panel = await dialog();
    const items = within(panel).getAllByRole("listitem").filter((item) => item.hasAttribute("draggable"));
    expect(items).toHaveLength(3);
    const { fireEvent } = await import("@testing-library/react");
    fireEvent.dragStart(items[2]!);
    fireEvent.dragOver(items[0]!);
    fireEvent.drop(items[0]!);
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(keysOf(patches()[0]!)).toEqual(["resultado", "receita_bruta", "despesas_operacionais"]);
  });

  it("fórmula circular é recusada com a mensagem e nada é enviado", async () => {
    calls = serve(api);
    open();
    const panel = await dialog();
    await userEvent.selectOptions(within(panel).getByLabelText("Linha 2 da fórmula de “= Resultado”"), "resultado");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent(/“= Resultado”/);
    expect(alert).toHaveTextContent(/circular/i);
    expect(patches()).toHaveLength(0);
  });

  it("linha de grupos sem nenhum grupo pede para escolher", async () => {
    calls = serve(api);
    open();
    const panel = await dialog();
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar linha" }));
    await userEvent.type(within(panel).getByLabelText("Nome da linha 4"), "Pró-labore");
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(/escolha ao menos um grupo/i);
    expect(patches()).toHaveLength(0);
  });

  it("linha nova sai com chave tirada do nome", async () => {
    calls = serve(api);
    open();
    const panel = await dialog();
    await userEvent.click(within(panel).getByRole("button", { name: "Adicionar linha" }));
    await userEvent.type(within(panel).getByLabelText("Nome da linha 4"), "Pró-labore");
    const group = within(within(panel).getByRole("group", { name: "Grupos da linha 4" })).getByRole("checkbox", { name: "Despesas operacionais" });
    await userEvent.click(group);
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(keysOf(patches()[0]!).at(-1)).toBe("pro_labore");
  });

  it("recusa do servidor: a mensagem dele aparece inteira", async () => {
    const message = "O modelo de DRE tem erro: veja as linhas apontadas (chave repetida, fórmula com linha que não existe ou circular, categoria em duas linhas).";
    calls = serve(api, { errors: { [`PATCH /api/finance/dre-layouts/${LAYOUT_COPIA}`]: apiError(422, "DRE_LAYOUT_INVALID", message, { errors: [{ key: "resultado", code: "FORMULA_CYCLE" }] }) } });
    open();
    const panel = await dialog();
    await userEvent.click(within(panel).getByRole("button", { name: "Salvar modelo" }));
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent(message);
    expect(alert).toHaveTextContent(/“= Resultado”/);
  });

  it("usar como padrão e apagar (com confirmação) só existem para cópias", async () => {
    calls = serve(api);
    const { onOpenChange } = open();
    const panel = await dialog();
    expect(within(panel).getByText(/mês já fechado no financeiro continua com o modelo de antes/iu)).toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: "Usar como padrão" }));
    await waitFor(() => expect(patches().at(-1)!.body).toEqual({ isDefault: true }));

    await userEvent.click(within(panel).getByRole("button", { name: "Apagar modelo" }));
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(within(confirm).getByRole("button", { name: "Apagar" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && call.path === `/api/finance/dre-layouts/${LAYOUT_COPIA}`)).toBe(true));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("fechar com mudança pergunta antes de descartar", async () => {
    calls = serve(api);
    const { onOpenChange } = open();
    const panel = await dialog();
    await userEvent.type(within(panel).getByLabelText("Nome do modelo"), " novo");
    await userEvent.click(within(panel).getByRole("button", { name: "Fechar" }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("Descartar edições?");
    await userEvent.click(within(ask).getByRole("button", { name: "Continuar editando" }));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    await userEvent.click(within(panel).getByRole("button", { name: "Fechar" }));
    await userEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Descartar" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("sem acesso para editar: só leitura", async () => {
    accessState.options = { denyActions: [["finance_setup", "edit"]] };
    calls = serve(api);
    open();
    const panel = await dialog();
    expect(within(panel).getByText(/você pode ver o modelo, mas não alterar/i)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Salvar modelo" })).toBeNull();
    expect(within(panel).getByLabelText("Nome do modelo")).toBeDisabled();
  });

  it("sem violações de acessibilidade (axe)", async () => {
    calls = serve(api);
    const { baseElement } = open();
    await dialog();
    await expectNoAxeViolations(baseElement);
  });
});
