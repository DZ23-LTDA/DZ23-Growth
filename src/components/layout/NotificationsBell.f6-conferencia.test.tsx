import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderOperations } from "@/features/home/operations-test-utils";
import { api } from "@/lib/api";
import { apiError, apiMock, ok, routeApi, setViewport } from "@/test/parties";

import { NotificationsBell } from "./NotificationsBell";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const state = vi.hoisted(() => ({ isOwner: true }));
vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({ status: "ready", can: () => false, access: { profileId: "p", profileName: "SINTETICO", isOwner: state.isOwner, grants: [], scopes: { bankAccountIds: "all", costCenterIds: "all" } } }),
}));

/* F6-H1 (REQ-F6-035): o sino do dono avisa o relatório que não bate com a fonte, a partir da trilha da conferência. Dados SINTETICOS. */
const mocked = apiMock(api);
const divergent = (report: string, title: string, day = "2026-12-22", from = "2026-12-01") => ({
  id: `${report}-${day}-${from}`, action: "reports.reconciliation.divergent", resource: "report_reconciliation", recordId: day, summary: "SINTETICO",
  changes: { report: [null, report], title: [null, title], from: [null, from], to: [null, "2026-12-21"], differenceCents: [null, 100] },
});
const okEvent = (day = "2026-12-22") => ({ id: `ok-${day}`, action: "reports.reconciliation.ok", resource: "report_reconciliation", recordId: day, summary: "SINTETICO", changes: { checked: [null, 20] } });
const incomplete = (reports: string[], titles: string[], day = "2026-12-22") => ({ id: `inc-${day}`, action: "reports.reconciliation.incomplete", resource: "report_reconciliation", recordId: day, summary: "SINTETICO",
  changes: { reports: [null, reports], titles: [null, titles], codes: [null, ["REPORT_TIMEOUT"]] } });
const serve = (items: unknown[]) => routeApi(mocked, { get: (path) => (path === "/api/audit" ? ok({ items, nextCursor: null }) : ok({})) });

beforeEach(() => {
  vi.clearAllMocks();
  state.isOwner = true;
  setViewport(1280);
});

describe("sino: conferência dos relatórios (F6-H1)", () => {
  it("um aviso por relatório, do último dia, com o período, o que fazer e o caminho", async () => {
    serve([divergent("cmv", "CMV SINTETICO"), divergent("cmv", "CMV SINTETICO", "2026-12-22", "2026-11-01"), divergent("estoque", "Estoque SINTETICO"), divergent("vendas", "Vendas SINTETICO", "2026-12-21")]);
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações, 2 avisos" }));
    const item = within(await screen.findByRole("menu")).getByRole("menuitem", { name: /Relatório com diferença: CMV SINTETICO/u });
    expect(item).toHaveTextContent("O total de 01/12/2026 a 21/12/2026 não bate com a fonte. Nada foi alterado. Avise o suporte do DZ23.");
    expect(item).toHaveAttribute("href", "/dashboard/configuracoes/auditoria?resource=report_reconciliation");
  });

  it("um ok mais novo encerra o aviso", async () => {
    serve([okEvent(), divergent("cmv", "CMV SINTETICO")]);
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações" }));
    expect(await screen.findByText("Nenhum aviso agora.")).toBeInTheDocument();
  });

  it("FIX-F6-W6: relatório que ficou sem conferência avisa o dono; a diferença de ontem dele continua, a do que foi conferido hoje não", async () => {
    serve([incomplete(["vendas"], ["Vendas SINTETICO"]), divergent("vendas", "Vendas SINTETICO", "2026-12-21"), divergent("cmv", "CMV SINTETICO", "2026-12-21")]);
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações, 2 avisos" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.getByRole("menuitem", { name: /Relatório com diferença: Vendas SINTETICO/u })).toBeInTheDocument();
    expect(menu.getByRole("menuitem", { name: /Relatório sem conferência: Vendas SINTETICO/u }))
      .toHaveTextContent("O DZ23 não conseguiu conferir este relatório em 22/12/2026 e tenta de novo amanhã. Se o aviso continuar, avise o suporte do DZ23.");
  });

  it("quem não é dono, ou antes da F6: nada é pedido", async () => {
    serve([divergent("cmv", "CMV SINTETICO")]);
    renderOperations(<NotificationsBell phase="F5" />);
    state.isOwner = false;
    renderOperations(<NotificationsBell phase="F6" />);
    expect(await screen.findAllByRole("button", { name: "Notificações" })).toHaveLength(2);
    expect(mocked.get.mock.calls.map((call) => String(call[0]))).not.toContain("/api/audit");
  });

  it("falha ao ler: o sino diz que não conseguiu, nunca 'nenhum aviso'", async () => {
    routeApi(mocked, { get: (path) => { if (path === "/api/audit") throw apiError(500, "ERRO", "falhou"); return ok({}); } });
    const user = userEvent.setup();
    renderOperations(<NotificationsBell phase="F6" />);
    await user.click(await screen.findByRole("button", { name: "Notificações" }));
    expect(await screen.findByText(/Não foi possível ler os avisos de conferência dos relatórios/u)).toBeInTheDocument();
  });
});
