import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { LIBRARY_COMPLETA, SINTETICO_METRIC, sinteticoResult } from "@/features/reports/test-utils";
import { ACCESS_DONO, savedView, serveApi, setServerProfile, type FakeCall, type FakeHandler } from "@/features/reports/test-utils-builder";
import { queryClient } from "@/lib/query-client";
import { apiMock, setViewport } from "@/test/parties";
import type { Tenant } from "@/types/tenant";

/**
 * FIX-W10 — a lista anda pela última linha vista: o que foi criado ou alterado depois de ela ser aberta pode ficar de fora. Quando o total
 * de uma página seguinte é outro que o da primeira, a tela avisa e oferece voltar ao começo (lendo de novo no servidor). A página é a
 * que a rota entrega, com o cliente de consultas do app; só a rede é falsa. Dados SINTETICOS.
 */
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: ACCESS_DONO, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(ACCESS_DONO, resource, action) }) };
});

import { ReportsPage } from "./ReportsPage";

const TENANT = {
  tenant: { company: { id: "empresa-1" }, workspace: { id: "ws-1" }, membership: { userId: "usuario-1", role: "owner" } } as unknown as Tenant,
  tenants: [], switchTenant: async () => undefined,
} satisfies TenantContextValue;

const VIEW = savedView({ visibility: "empresa", isMine: false });
const NOTICE = "A lista mudou desde que você abriu. Volte à primeira página para ver tudo.";
const LIBRARY_PATH = "/api/reports/library/tarefas";
const VIEW_PATH = `/api/reports/views/${VIEW.id}/run`;

/** Quantas linhas o "servidor" conta agora. */
let total = 100;
const report = (query: Record<string, string>) => {
  const page = Number(query.page ?? "1");
  return sinteticoResult({ page: { page, pageSize: 50, total, nextCursor: page * 50 < total ? `cursor-${page}` : null } });
};

let calls: FakeCall[] = [];
const reads = (path: string) => calls.filter((call) => call.path === path).map((call) => call.query);
function open(route: string, path: string, handler: FakeHandler) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/views": () => ({ items: [VIEW] }),
    "GET /api/reports/library": () => ({ items: LIBRARY_COMPLETA }),
    "GET /api/reports/metrics": () => ({ items: [SINTETICO_METRIC] }),
    [`GET ${path}`]: handler,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TenantContext.Provider value={TENANT}>
        <MemoryRouter initialEntries={[route]}><ReportsPage /></MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
}
const openLibrary = () => open("/dashboard/relatorios?aba=biblioteca&relatorio=tarefas", LIBRARY_PATH, ({ query }) => ({ report: report(query) }));
async function openView(user: ReturnType<typeof userEvent.setup>) {
  open("/dashboard/relatorios?aba=visoes-salvas", VIEW_PATH, ({ query }) => ({ view: VIEW, report: report(query) }));
  await user.click(await screen.findByRole("button", { name: `Abrir ${VIEW.name}` }));
}
const next = () => screen.getByRole("button", { name: "Próxima página" });

/** Da 1ª página (100 linhas) à 2ª, com uma linha criada no meio; o aviso leva de volta ao começo, relido. */
async function walkWithNewRow(user: ReturnType<typeof userEvent.setup>, path: string) {
  await screen.findByText("Página 1 de 2");
  expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  total = 101;
  await user.click(next());
  expect(await screen.findByText(NOTICE)).toBeInTheDocument();
  expect(screen.getByRole("status", { name: "Lista mudou" })).toHaveTextContent(NOTICE);
  const before = reads(path).length;

  await user.click(screen.getByRole("button", { name: "Voltar à primeira página" }));
  await screen.findByText("Página 1 de 3");
  expect(reads(path).slice(before)).toEqual([expect.objectContaining({ page: "1" })]);
  expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();

  await user.click(next());
  await screen.findByText("Página 2 de 3");
  expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
}

beforeEach(() => {
  queryClient.clear();
  Object.values(http).forEach((fn) => fn.mockReset());
  setServerProfile(ACCESS_DONO);
  total = 100;
  setViewport(1280);
  window.localStorage.clear();
});

describe("Relatórios — aviso de que a lista mudou no meio do caminho (FIX-W10)", () => {
  it("biblioteca: total diferente na 2ª página avisa, e o botão lê a primeira de novo", async () => {
    openLibrary();
    await walkWithNewRow(userEvent.setup(), LIBRARY_PATH);
  });

  it("visão salva compartilhada: o mesmo aviso, sem tirar o aviso de visão compartilhada", async () => {
    const user = userEvent.setup();
    await openView(user);
    await walkWithNewRow(user, VIEW_PATH);
    expect(screen.getByRole("status", { name: "Visão compartilhada" })).toBeInTheDocument();
  });

  it("total igual: nenhum aviso ao avançar e voltar", async () => {
    const user = userEvent.setup();
    openLibrary();
    await screen.findByText("Página 1 de 2");
    await user.click(next());
    await screen.findByText("Página 2 de 2");
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Página anterior" }));
    await screen.findByText("Página 1 de 2");
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it("trocar a comparação recomeça a lista: o total antigo não vale para a nova", async () => {
    const user = userEvent.setup();
    openLibrary();
    await screen.findByText("Página 1 de 2");
    await user.click(next());
    await screen.findByText("Página 2 de 2");
    total = 130;
    await user.selectOptions(screen.getByLabelText("Comparar com"), "periodo_anterior");
    await screen.findByText("Página 1 de 3");
    await user.click(next());
    await waitFor(() => expect(screen.getByText("Página 2 de 3")).toBeInTheDocument());
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });
});
