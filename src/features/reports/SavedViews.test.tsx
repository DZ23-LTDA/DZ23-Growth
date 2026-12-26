import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { MembershipRole } from "@/types/tenant";

import { LIBRARY_COMPLETA, SINTETICO_METRIC, sinteticoResult } from "./test-utils";
import {
  ACCESS_ADMIN, ACCESS_DONO, ACCESS_FINANCEIRO, ACCESS_PERSONALIZADO, ACCESS_SOMENTE_LEITURA, ACCESS_VENDEDORA, READ_PERMISSIONS, builderResult, definitionView, renderBuilder, savedView, serveApi, setServerPermissions, setServerProfile,
  type FakeCall, type FakeHandler,
} from "./test-utils-builder";

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: http }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let profile: EffectiveAccess | null = ACCESS_DONO;
vi.mock("@/features/access/useAccess", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/features/access/useAccess")>();
  return { ...original, useAccess: () => ({ access: profile, status: "ready" as const, can: (resource: Parameters<typeof original.canAccess>[1], action?: Parameters<typeof original.canAccess>[2]) => original.canAccess(profile, resource, action) }) };
});

import { SavedViews } from "./SavedViews";

const MINE = savedView();
const SHARED = savedView({ id: "a2a2a2a2-2222-4222-8222-222222222222", name: "Vendas da empresa SINTETICO", visibility: "empresa", isMine: false, ownerId: "usuario-9", version: 4 });
const CUSTOM = savedView({
  id: "a3a3a3a3-3333-4333-8333-333333333333", name: "Produtos do ano SINTETICO", target: { kind: "personalizado", definitionId: "d1d1d1d1-1111-4111-8111-111111111111" },
  filters: { period: { preset: "ano_atual" } },
});

let calls: FakeCall[] = [];
let items = [MINE, SHARED, CUSTOM];

function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/views": () => ({ items }),
    "GET /api/reports/views/:id/run": ({ params }) => ({ view: items.find((item) => item.id === params.id) ?? MINE, report: sinteticoResult() }),
    "GET /api/reports/library": () => ({ items: LIBRARY_COMPLETA }),
    "GET /api/reports/library/:key": () => ({ report: sinteticoResult() }),
    "GET /api/reports/definitions": () => ({ items: [definitionView()] }),
    "GET /api/reports/metrics": () => ({ items: [SINTETICO_METRIC] }),
    "GET /api/reports/metrics/:key": () => ({ metric: SINTETICO_METRIC }),
    ...extra,
  });
}
const callsTo = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

function open(role: MembershipRole = "owner", access: EffectiveAccess | null = ACCESS_DONO) {
  profile = access;
  setServerProfile(access);
  return renderBuilder(<SavedViews />, { role });
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  Object.values(toast).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
  setServerProfile(ACCESS_DONO);
  items = [MINE, SHARED, CUSTOM];
  setViewport(1280);
  window.localStorage.clear();
});

describe("SavedViews — a lista de visões", () => {
  it("lista as próprias e as da empresa, com o relatório de cada uma pelo nome e a situação", async () => {
    serve();
    open();
    const table = await screen.findByRole("table", { name: "Visões salvas" });
    const row = (name: string) => within(table).getByText(name).closest("tr") as HTMLElement;
    expect(within(row(MINE.name)).getByText("Vendas por canal")).toBeInTheDocument();
    expect(within(row(MINE.name)).getByText("Privada")).toBeInTheDocument();
    expect(within(row(SHARED.name)).getByText("Da empresa")).toBeInTheDocument();
    expect(within(row(SHARED.name)).getByText("Outra pessoa")).toBeInTheDocument();
    expect(within(row(CUSTOM.name)).getByText("Vendas por produto SINTETICO")).toBeInTheDocument();
  });

  it("sem visões: explica o que fazer em seguida", async () => {
    items = [];
    serve();
    open();
    expect(await screen.findByText("Nenhuma visão salva ainda")).toBeInTheDocument();
    expect(screen.getByText(/Biblioteca/u)).toBeInTheDocument();
  });

  it("erro ao carregar: mensagem e 'Tentar de novo'", async () => {
    serve({ "GET /api/reports/views": () => { throw apiError(503, "REPORT_TIMEOUT", "O relatório demorou demais."); } });
    open();
    expect(await screen.findByRole("button", { name: "Tentar de novo" })).toBeInTheDocument();
  });

  it("sem acesso a relatórios: sem permissão e nenhuma leitura", async () => {
    serve();
    open("agent", { ...ACCESS_VENDEDORA, grants: [] });
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });
});

describe("SavedViews — abrir uma visão (sempre com o acesso de quem abre)", () => {
  it("visão compartilhada aberta por vendedora: mostra o aviso 'mostrando só o que o seu acesso permite' e os números do servidor", async () => {
    serve({ "GET /api/reports/views/:id/run": () => ({ view: SHARED, report: sinteticoResult({ partial: true, totals: { vendas: 1, faturamentoCents: 50000 } }) }) });
    open("agent", ACCESS_VENDEDORA);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${SHARED.name}` }));

    const notice = await screen.findByRole("status", { name: "Visão compartilhada" });
    expect(notice).toHaveTextContent("mostrando só o que o seu acesso permite");
    expect(within(screen.getByRole("group", { name: "Faturamento" })).getByText("R$ 500,00")).toBeInTheDocument();
    expect(screen.getByText("Parte dos dados não aparece pelo seu acesso.")).toBeInTheDocument();
    expect(callsTo("GET", `/api/reports/views/${SHARED.id}/run`)[0]?.query).toEqual({ page: "1", pageSize: "50" });
  });

  it("a visão que é minha, ainda privada, abre sem o aviso de compartilhada", async () => {
    serve();
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${MINE.name}` }));
    await screen.findByRole("table", { name: "Vendas por canal" });
    expect(screen.queryByRole("status", { name: "Visão compartilhada" })).toBeNull();
  });

  it("F6-FECHO-REQ: a lista da visão avança pela última linha vista (cursor) e volta; cursor vencido leva de volta à primeira página", async () => {
    let stale = false;
    serve({ "GET /api/reports/views/:id/run": ({ query }) => {
      if (stale && query?.cursor) throw apiError(400, "REPORT_CURSOR_INVALID", "Esta continuação não vale mais SINTETICO.");
      const page = Number(query?.page);
      return { view: MINE, report: sinteticoResult({ page: { page, pageSize: 50, total: 120, nextCursor: page < 3 ? `cursor-${page}` : null } }) };
    } });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Abrir ${MINE.name}` }));
    const last = () => callsTo("GET", `/api/reports/views/${MINE.id}/run`).at(-1)!.query;
    await screen.findByText("Página 1 de 3");
    expect(last()).toEqual({ page: "1", pageSize: "50" });
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    await screen.findByText("Página 2 de 3");
    expect(last()).toEqual({ page: "2", pageSize: "50", cursor: "cursor-1" });
    stale = true;
    await user.click(screen.getByRole("button", { name: "Próxima página" }));
    expect(await screen.findByText("Esta continuação não vale mais SINTETICO.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Voltar à primeira página" }));
    expect(await screen.findByText("Página 1 de 3")).toBeInTheDocument();
  });

  it("visão de relatório personalizado abre o relatório do servidor", async () => {
    serve({ "GET /api/reports/views/:id/run": () => ({ view: CUSTOM, report: builderResult() }) });
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${CUSTOM.name}` }));
    expect(await screen.findByText("P1 SINTETICO")).toBeInTheDocument();
    expect(screen.getByText("R$ 420,00")).toBeInTheDocument();
  });

  it("a visão deixou de existir ou de ser permitida (404): diz o que aconteceu e o próximo passo", async () => {
    serve({ "GET /api/reports/views/:id/run": () => { throw apiError(404, "REPORT_NOT_FOUND", "Relatório não encontrado. Volte à biblioteca e escolha outro."); } });
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Abrir ${MINE.name}` }));
    expect(await screen.findByText("Esta visão não abre mais para você")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Voltar às visões" })).toBeInTheDocument();
  });

  it("voltar leva de volta à lista", async () => {
    serve();
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Abrir ${MINE.name}` }));
    await screen.findByRole("table", { name: "Vendas por canal" });
    await user.click(screen.getByRole("button", { name: "Voltar às visões" }));
    expect(await screen.findByRole("table", { name: "Visões salvas" })).toBeInTheDocument();
  });
});

describe("SavedViews — quem vê os botões", () => {
  it("dono compartilha a privada dele; o diálogo de prévia abre", async () => {
    serve({ "POST /api/reports/views/:id/share/preview": () => ({ preview: { viewId: MINE.id, version: 1, name: MINE.name, target: MINE.target, filters: MINE.filters, comparison: "nenhuma", audience: "empresa", notice: "n" }, previewHash: "c".repeat(64) }) });
    open();
    await userEvent.setup().click(await screen.findByRole("button", { name: `Compartilhar com a empresa: ${MINE.name}` }));
    expect(await screen.findByRole("dialog", { name: "Compartilhar com a empresa" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Compartilhar com a empresa: ${SHARED.name}` })).toBeNull();
  });

  it("financeiro NÃO vê 'Compartilhar com a empresa' (R-F6-01), mas edita e arquiva a própria visão", async () => {
    serve();
    open("agent", ACCESS_FINANCEIRO);
    await screen.findByText(MINE.name);
    expect(screen.queryByRole("button", { name: /com a empresa/u })).toBeNull();
    expect(screen.getByRole("button", { name: `Editar ${MINE.name}` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Arquivar ${MINE.name}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Editar ${SHARED.name}` })).toBeNull();
  });

  it("administrador edita a visão da empresa", async () => {
    serve();
    open("admin", ACCESS_ADMIN);
    expect(await screen.findByRole("button", { name: `Editar ${SHARED.name}` })).toBeInTheDocument();
  });

  it("vendedora só abre: nada de editar, arquivar ou compartilhar a visão alheia", async () => {
    serve();
    open("agent", ACCESS_VENDEDORA);
    await screen.findByText(SHARED.name);
    expect(screen.queryByRole("button", { name: `Editar ${SHARED.name}` })).toBeNull();
    expect(screen.queryByRole("button", { name: `Arquivar ${SHARED.name}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Abrir ${SHARED.name}` })).toBeInTheDocument();
  });

  it("perfil PERSONALIZADO com editar e excluir, mas o servidor informa papel só de leitura: nenhum botão de escrita nas visões", async () => {
    serve();
    setServerPermissions(READ_PERMISSIONS);
    open("owner", ACCESS_PERSONALIZADO);
    await screen.findByText(MINE.name);
    for (const label of [/^Editar /u, /^Arquivar /u, /com a empresa$/u]) expect(screen.queryByRole("button", { name: label })).toBeNull();
    expect(screen.getByRole("button", { name: `Abrir ${SHARED.name}` })).toBeInTheDocument();
  });

  it("perfil só-leitura: só abre; nenhum botão de escrita que daria erro", async () => {
    serve();
    setServerPermissions(READ_PERMISSIONS);
    open("viewer", ACCESS_SOMENTE_LEITURA);
    await screen.findByText(MINE.name);
    for (const label of [/^Editar /u, /^Arquivar /u, /com a empresa$/u]) expect(screen.queryByRole("button", { name: label })).toBeNull();
    expect(screen.getByRole("button", { name: `Abrir ${MINE.name}` })).toBeInTheDocument();
  });
});

describe("SavedViews — editar e arquivar", () => {
  it("editar a visão da empresa avisa antes de salvar que ela volta a ser privada", async () => {
    serve({ "PATCH /api/reports/views/:id": () => ({ view: { ...SHARED, visibility: "privada", version: 5 } }) });
    open("admin", ACCESS_ADMIN);
    await userEvent.setup().click(await screen.findByRole("button", { name: `Editar ${SHARED.name}` }));
    const panel = await screen.findByRole("dialog", { name: "Editar visão" });
    expect(within(panel).getByRole("status")).toHaveTextContent("volta a ser privada");
  });

  it("arquivar pede confirmação e só então usa a rota de arquivar; a lista é recarregada", async () => {
    serve({ "DELETE /api/reports/views/:id": () => ({ view: { ...MINE, archivedAt: "2026-12-22T10:00:00.000Z" }, replayed: false }) });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Arquivar ${MINE.name}` }));
    const confirm = await screen.findByRole("alertdialog", { name: "Arquivar esta visão?" });
    expect(callsTo("DELETE", `/api/reports/views/${MINE.id}`)).toHaveLength(0);
    items = [SHARED, CUSTOM];
    await user.click(within(confirm).getByRole("button", { name: "Arquivar" }));
    await waitFor(() => expect(callsTo("DELETE", `/api/reports/views/${MINE.id}`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText(MINE.name)).toBeNull());
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/arquivada/u));
  });

  it("arquivar sem permissão (403): mostra a mensagem do servidor e a visão continua na lista", async () => {
    serve({ "DELETE /api/reports/views/:id": () => { throw apiError(403, "ACCESS_OWN_ONLY", "Você só pode alterar o que é seu."); } });
    open();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Arquivar ${MINE.name}` }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Arquivar" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Você só pode alterar o que é seu."));
    expect(screen.getByText(MINE.name)).toBeInTheDocument();
  });
});

describe("SavedViews — 390 px e acessibilidade", () => {
  it("1280 px: lista e visão aberta sem violação de acessibilidade", async () => {
    serve();
    const { container } = open();
    await screen.findByText(MINE.name);
    await expectNoAxeViolations(container);
    await userEvent.setup().click(screen.getByRole("button", { name: `Abrir ${SHARED.name}` }));
    await screen.findByRole("status", { name: "Visão compartilhada" });
    await expectNoAxeViolations(container);
  });

  it("390 px: a lista vira cartões e a visão aberta não tem tabela larga", async () => {
    setViewport(390);
    serve();
    const { container } = open();
    await screen.findByText(MINE.name);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
    await userEvent.setup().click(screen.getByRole("button", { name: `Abrir ${MINE.name}` }));
    await screen.findByRole("group", { name: "Faturamento" });
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
