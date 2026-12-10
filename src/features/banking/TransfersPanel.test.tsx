import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithClient } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, ok, routeApi } from "@/test/parties";

import type { TransferRow } from "./api";
import { ACCOUNTS, TRANSFER_ATIVA, TRANSFER_DESFEITA, transferRow } from "./test-fixtures";
import { TransfersPanel } from "./TransfersPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const mocked = apiMock(api);
let rows: TransferRow[];
let calls: Array<{ method: string; path: string; body?: unknown; query?: Record<string, unknown> }>;

function serve(initial: TransferRow[] = [TRANSFER_ATIVA, TRANSFER_DESFEITA], reverseError?: unknown) {
  rows = initial.map((row) => ({ ...row }));
  calls = [];
  routeApi(mocked, {
    get: (path, arg) => {
      const query = (arg as { query?: Record<string, unknown> } | undefined)?.query;
      calls.push({ method: "GET", path, ...(query ? { query } : {}) });
      if (path === "/api/finance/transfers") return ok({ items: rows, total: rows.length, page: 1, pageSize: 50, partial: false });
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, arg) => {
      calls.push({ method: "POST", path, body: arg });
      const match = /^\/api\/finance\/transfers\/([^/]+)\/reverse$/u.exec(path);
      if (!match) throw new Error(`POST inesperado ${path}`);
      if (reverseError) throw reverseError;
      rows = rows.filter((row) => row.id !== match[1]);
      return ok({ transfer: { id: match[1] }, entries: [] });
    },
  });
}

function renderPanel() {
  return renderWithClient(<TransfersPanel open onOpenChange={() => undefined} accounts={ACCOUNTS} />);
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  for (const fn of Object.values(toasts)) fn.mockReset();
});

describe("Desfazer transferência (FIX-TELAS3 item 3)", () => {
  it("lista só as transferências ativas, com contas, valor, data e quem fez", async () => {
    serve();
    renderPanel();
    const dialog = await screen.findByRole("dialog", { name: "Desfazer transferência" });
    const list = await within(dialog).findByRole("list", { name: "Transferências que dá para desfazer" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(within(items[0]!).getByText("Reforço do caixa")).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Itaú Empresa/u)).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Caixa da loja/u)).toBeInTheDocument();
    expect(within(items[0]!).getByText(/R\$\s*300,00/u)).toBeInTheDocument();
    expect(within(items[0]!).getByText(/05\/12\/2026/u)).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Carla Souza/u)).toBeInTheDocument();
    expect(within(dialog).queryByText("Transferência já desfeita")).not.toBeInTheDocument();
    expect(calls.find((call) => call.path === "/api/finance/transfers")?.query).toMatchObject({ status: "ativa" });
  });

  it("'Desfazer' pede o motivo (mínimo 3 letras) e só então manda o estorno", async () => {
    serve();
    renderPanel();
    const user = userEvent.setup();
    const dialog = await screen.findByRole("dialog", { name: "Desfazer transferência" });
    await user.click(await within(dialog).findByRole("button", { name: /Desfazer: Reforço do caixa/u }));
    const reason = await screen.findByRole("dialog", { name: "Desfazer esta transferência?" });
    await user.type(within(reason).getByLabelText("Motivo"), "ab");
    await user.click(within(reason).getByRole("button", { name: "Sim, desfazer" }));
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    await user.clear(within(reason).getByLabelText("Motivo"));
    await user.type(within(reason).getByLabelText("Motivo"), "Valor lançado errado");
    await user.click(within(reason).getByRole("button", { name: "Sim, desfazer" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.path).toBe(`/api/finance/transfers/${TRANSFER_ATIVA.id}/reverse`);
    expect(post.body).toEqual({ reason: "Valor lançado errado" });
    expect(toasts.success).toHaveBeenCalledWith("Transferência desfeita.");
    expect(await screen.findByText("Nenhuma transferência para desfazer.")).toBeInTheDocument();
  });

  it("o servidor recusa (409): a mensagem dele aparece no diálogo e a transferência continua na lista", async () => {
    serve([TRANSFER_ATIVA], apiError(409, "TRANSFER_ALREADY_REVERSED", "Esta transferência já foi desfeita."));
    renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /Desfazer: Reforço do caixa/u }));
    const reason = await screen.findByRole("dialog", { name: "Desfazer esta transferência?" });
    await user.type(within(reason).getByLabelText("Motivo"), "Valor lançado errado");
    await user.click(within(reason).getByRole("button", { name: "Sim, desfazer" }));
    expect(await within(reason).findByText("Esta transferência já foi desfeita.")).toBeInTheDocument();
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("sem transferência ativa: diz que não há nada para desfazer", async () => {
    serve([TRANSFER_DESFEITA]);
    renderPanel();
    expect(await screen.findByText("Nenhuma transferência para desfazer.")).toBeInTheDocument();
  });

  it("perfil com escopo vê o aviso de que a lista é parcial", async () => {
    serve();
    routeApi(mocked, { get: () => ok({ items: [transferRow()], total: 1, page: 1, pageSize: 50, partial: true }) });
    renderPanel();
    expect(await screen.findByText(/Você vê só as transferências entre contas do seu perfil/u)).toBeInTheDocument();
  });

  it("erro de leitura: 'Tentar de novo' busca outra vez", async () => {
    let attempts = 0;
    serve();
    routeApi(mocked, { get: () => { attempts += 1; if (attempts === 1) throw apiError(500, "INTERNAL", "Falha."); return ok({ items: [transferRow()], total: 1, page: 1, pageSize: 50, partial: false }); } });
    renderPanel();
    await userEvent.setup().click(await screen.findByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Reforço do caixa")).toBeInTheDocument();
  });

  it("sem violação de acessibilidade (axe)", async () => {
    serve();
    const { container } = renderPanel();
    await screen.findByText("Reforço do caixa");
    await expectNoAxeViolations(container.ownerDocument.body);
  });
});
