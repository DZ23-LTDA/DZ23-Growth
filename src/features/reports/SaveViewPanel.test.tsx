import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EffectiveAccess } from "../../../backend/shared/src/access-control";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, apiMock, setViewport } from "@/test/parties";
import type { MembershipRole } from "@/types/tenant";

import type { ReportQuery } from "./api";
import { LIBRARY_COMPLETA, SINTETICO_METRIC, sinteticoResult } from "./test-utils";
import {
  ACCESS_DONO, ACCESS_FINANCEIRO, ACCESS_PERSONALIZADO, ACCESS_SOMENTE_LEITURA, READ_PERMISSIONS, renderBuilder, savedView, serveApi, setServerPermissions, setServerProfile, type FakeCall, type FakeHandler,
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

import { ReportViewerWithViews, SaveViewPanel } from "./SaveViewPanel";

const QUERY: ReportQuery = { preset: "mes_atual", from: "", to: "", comparison: "periodo_anterior", page: 1, pageSize: 50, filters: { canal: "todos", agruparPor: "canal" } };
const DEF_ID = "d1d1d1d1-1111-4111-8111-111111111111";
const KEY = /^.{16,128}$/u;

let calls: FakeCall[] = [];
function serve(extra: Record<string, FakeHandler> = {}) {
  calls = serveApi(apiMock(http), {
    "GET /api/reports/library": () => ({ items: LIBRARY_COMPLETA }),
    "GET /api/reports/library/:key": () => ({ report: sinteticoResult() }),
    "GET /api/reports/metrics": () => ({ items: [SINTETICO_METRIC] }),
    "GET /api/reports/metrics/:key": () => ({ metric: SINTETICO_METRIC }),
    ...extra,
  });
}
const posts = (path: string) => calls.filter((call) => call.method === "POST" && call.path === path);

function renderPanel(props: Partial<React.ComponentProps<typeof SaveViewPanel>> = {}, role: MembershipRole = "owner") {
  const onSaved = vi.fn();
  const onOpenChange = vi.fn();
  const view = renderBuilder(<SaveViewPanel open onOpenChange={onOpenChange} onSaved={onSaved} {...props} />, { role });
  return { ...view, onSaved, onOpenChange };
}

beforeEach(() => {
  Object.values(http).forEach((fn) => fn.mockReset());
  Object.values(toast).forEach((fn) => fn.mockReset());
  profile = ACCESS_DONO;
  setServerProfile(ACCESS_DONO);
  setViewport(1280);
  window.localStorage.clear();
});

describe("SaveViewPanel — salvar a visão do relatório que a pessoa está vendo", () => {
  it("abre com o período, a comparação e os filtros da tela e salva com o alvo, os filtros e a chave de idempotência", async () => {
    serve({ "POST /api/reports/views": ({ body }) => ({ view: savedView({ name: (body as { name: string }).name }), replayed: false }) });
    const { onSaved, onOpenChange } = renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const user = userEvent.setup();

    const panel = await screen.findByRole("dialog", { name: "Salvar visão" });
    expect(await within(panel).findByText("Vendas por canal")).toBeInTheDocument();
    expect(within(panel).getByLabelText("Período")).toHaveValue("mes_atual");
    expect(within(panel).getByLabelText("Comparar com")).toHaveValue("periodo_anterior");
    expect(within(panel).getByLabelText("Canal")).toHaveValue("todos");
    expect(within(panel).getByText(/só o período, os filtros e a comparação/iu)).toBeInTheDocument();

    await user.type(within(panel).getByLabelText("Nome da visão"), "Vendas do mês SINTETICO");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const body = posts("/api/reports/views")[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "Vendas do mês SINTETICO", target: { kind: "biblioteca", reportKey: "vendas" },
      filters: { preset: "mes_atual", canal: "todos", agruparPor: "canal" }, comparison: "periodo_anterior",
    });
    expect(String(body.idempotencyKey)).toMatch(KEY);
    expect(toast.success).toHaveBeenCalledWith(expect.stringMatching(/Visão salva/u));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("período personalizado leva as duas datas; trocar um filtro vai no corpo", async () => {
    serve({ "POST /api/reports/views": () => ({ view: savedView(), replayed: false }) });
    renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog");
    await user.type(within(panel).getByLabelText("Nome da visão"), "Quinzena SINTETICO");
    await user.selectOptions(within(panel).getByLabelText("Período"), "personalizado");
    await user.type(within(panel).getByLabelText("De"), "2026-12-01");
    await user.type(within(panel).getByLabelText("Até"), "2026-12-15");
    await user.selectOptions(within(panel).getByLabelText("Canal"), "pdv");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    await waitFor(() => expect(posts("/api/reports/views")).toHaveLength(1));
    expect((posts("/api/reports/views")[0]?.body as { filters: unknown }).filters).toEqual({ preset: "personalizado", from: "2026-12-01", to: "2026-12-15", canal: "pdv", agruparPor: "canal" });
  });

  it("sem nome não envia nada e diz o que falta; sem as duas datas do personalizado também não", async () => {
    serve();
    renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    expect(await within(panel).findByText("Informe o nome da visão.")).toBeInTheDocument();
    await user.type(within(panel).getByLabelText("Nome da visão"), "X SINTETICO");
    await user.selectOptions(within(panel).getByLabelText("Período"), "personalizado");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    expect(await within(panel).findByText("Escolha as duas datas do período.")).toBeInTheDocument();
    expect(posts("/api/reports/views")).toHaveLength(0);
  });

  it("falha ao salvar: mostra a mensagem do servidor, mantém o nome digitado e a nova tentativa leva a MESMA chave", async () => {
    let attempts = 0;
    serve({
      "POST /api/reports/views": () => {
        attempts += 1;
        if (attempts === 1) throw apiError(503, "REPORT_TIMEOUT", "O servidor não respondeu. Tente de novo.");
        return { view: savedView(), replayed: false };
      },
    });
    const { onSaved } = renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog");
    await user.type(within(panel).getByLabelText("Nome da visão"), "Vendas do mês SINTETICO");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("O servidor não respondeu. Tente de novo.");
    expect(within(panel).getByLabelText("Nome da visão")).toHaveValue("Vendas do mês SINTETICO");

    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const [first, second] = posts("/api/reports/views").map((call) => (call.body as { idempotencyKey: string }).idempotencyKey);
    expect(second).toBe(first);
  });
});

describe("SaveViewPanel — visão de um relatório personalizado", () => {
  it("o alvo é a definição; o período vai como preset ou como datas, e não há filtros da biblioteca", async () => {
    serve({ "POST /api/reports/views": () => ({ view: savedView({ target: { kind: "personalizado", definitionId: DEF_ID } }), replayed: false }) });
    renderPanel({ definition: { id: DEF_ID, name: "Vendas por produto SINTETICO" } });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog", { name: "Salvar visão" });
    expect(within(panel).getByText("Vendas por produto SINTETICO")).toBeInTheDocument();
    expect(within(panel).queryByLabelText("Canal")).toBeNull();
    await user.type(within(panel).getByLabelText("Nome da visão"), "Produtos do ano SINTETICO");
    await user.selectOptions(within(panel).getByLabelText("Período"), "ano_atual");
    await user.click(within(panel).getByRole("button", { name: "Salvar visão" }));
    await waitFor(() => expect(posts("/api/reports/views")).toHaveLength(1));
    expect(posts("/api/reports/views")[0]?.body).toMatchObject({ target: { kind: "personalizado", definitionId: DEF_ID }, filters: { period: { preset: "ano_atual" } }, comparison: "nenhuma" });
  });
});

describe("SaveViewPanel — editar uma visão que já existe", () => {
  const shared = savedView({ visibility: "empresa", version: 3, name: "Vendas da empresa SINTETICO" });

  it("visão compartilhada: o aviso aparece ANTES de salvar e só grava depois da confirmação", async () => {
    serve({ "PATCH /api/reports/views/:id": () => ({ view: { ...shared, visibility: "privada", version: 4 } }) });
    const { onSaved } = renderPanel({ view: shared });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog", { name: "Editar visão" });
    expect(within(panel).getByRole("status")).toHaveTextContent("Esta visão é compartilhada com a empresa. Ao salvar, ela volta a ser privada e precisa ser compartilhada de novo.");

    await user.clear(within(panel).getByLabelText("Nome da visão"));
    await user.type(within(panel).getByLabelText("Nome da visão"), "Vendas (novo nome) SINTETICO");
    await user.click(within(panel).getByRole("button", { name: "Salvar alterações" }));
    const confirm = await screen.findByRole("alertdialog", { name: "Salvar e voltar a privada?" });
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
    await user.click(within(confirm).getByRole("button", { name: "Salvar e deixar privada" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(calls.find((call) => call.method === "PATCH")?.body).toMatchObject({ expectedVersion: 3, name: "Vendas (novo nome) SINTETICO", comparison: "nenhuma", filters: { preset: "mes_atual", canal: "todos", agruparPor: "canal" } });
  });

  it("conflito de versão: mostra o que houve e o próximo passo, e o que foi digitado continua", async () => {
    const mine = savedView({ version: 2 });
    serve({
      "PATCH /api/reports/views/:id": () => { throw apiError(409, "REPORT_CONCURRENT_UPDATE", "Outra pessoa mudou este item depois que você abriu."); },
      "GET /api/reports/views": () => ({ items: [{ ...mine, version: 7 }] }),
    });
    renderPanel({ view: mine });
    const user = userEvent.setup();
    const panel = await screen.findByRole("dialog");
    await user.type(within(panel).getByLabelText("Nome da visão"), " (minha)");
    await user.click(within(panel).getByRole("button", { name: "Salvar alterações" }));

    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("Outra pessoa mudou esta visão depois que você abriu.");
    expect(alert).toHaveTextContent("O que você digitou continua aqui.");
    expect(within(panel).getByLabelText("Nome da visão")).toHaveValue("Vendas do mês SINTETICO (minha)");

    await user.click(within(alert).getByRole("button", { name: "Manter o que digitei e atualizar a versão" }));
    await waitFor(() => expect(within(panel).queryByRole("alert")).toBeNull());
    await user.click(within(panel).getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(2));
    expect(calls.filter((call) => call.method === "PATCH")[1]?.body).toMatchObject({ expectedVersion: 7, name: "Vendas do mês SINTETICO (minha)" });
  });
});

describe("ReportViewerWithViews — o botão 'Salvar visão' do visualizador", () => {
  async function openViewer(role: MembershipRole, access: EffectiveAccess, permissions?: readonly string[]) {
    profile = access;
  setServerProfile(access);
    serve();
    if (permissions) setServerPermissions(permissions);
    renderBuilder(<ReportViewerWithViews reportKey="vendas" onBack={() => undefined} />, { role });
    await screen.findByRole("group", { name: "Faturamento" });
  }

  it("quem pode salvar: o botão abre o painel já com o que está na tela", async () => {
    await openViewer("owner", ACCESS_DONO);
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Salvar visão" });
    expect(button).toBeEnabled();
    await user.click(button);
    const panel = await screen.findByRole("dialog", { name: "Salvar visão" });
    expect(within(panel).getByLabelText("Período")).toHaveValue("mes_atual");
    expect(within(panel).getByLabelText("Comparar com")).toHaveValue("nenhuma");
  });

  it("perfil só-leitura: o botão não salva (nada abre, nada é enviado)", async () => {
    await openViewer("viewer", ACCESS_SOMENTE_LEITURA, READ_PERMISSIONS);
    const button = screen.queryByRole("button", { name: "Salvar visão" });
    if (button) {
      expect(button).toBeDisabled();
      await userEvent.setup().click(button);
    }
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(posts("/api/reports/views")).toHaveLength(0);
  });

  it("perfil PERSONALIZADO que vê relatórios, mas o servidor informa papel só de leitura: não há botão Salvar visão", async () => {
    await openViewer("owner", ACCESS_PERSONALIZADO, READ_PERMISSIONS);
    expect(screen.queryByRole("button", { name: "Salvar visão" })).toBeNull();
    expect(posts("/api/reports/views")).toHaveLength(0);
  });

  it("financeiro cujo `membership.role` virou 'viewer' pelo mapeamento do navegador ainda salva visão (vale o perfil, não o rótulo)", async () => {
    await openViewer("viewer", ACCESS_FINANCEIRO);
    expect(screen.getByRole("button", { name: "Salvar visão" })).toBeEnabled();
  });
  it("financeiro também salva visão (relatórios: ver basta; o papel não é só leitura)", async () => {
    await openViewer("agent", ACCESS_FINANCEIRO);
    expect(screen.getByRole("button", { name: "Salvar visão" })).toBeEnabled();
  });
});

describe("SaveViewPanel — 390 px e acessibilidade", () => {
  it("sem violação de acessibilidade em 1280 e em 390 px", async () => {
    serve();
    renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const panel = await screen.findByRole("dialog");
    await within(panel).findByText("Vendas por canal");
    await expectNoAxeViolations(document.body);
  });

  it("390 px: o painel abre inteiro e usa os mesmos campos", async () => {
    setViewport(390);
    serve();
    renderPanel({ request: { reportKey: "vendas", query: QUERY } });
    const panel = await screen.findByRole("dialog");
    await within(panel).findByText("Vendas por canal");
    expect(within(panel).getByLabelText("Nome da visão")).toBeInTheDocument();
    await expectNoAxeViolations(document.body);
  });
});
