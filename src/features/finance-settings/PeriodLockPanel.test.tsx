import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { PeriodLockPanel } from "./PeriodLockPanel";
import { apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});
const posts = (path: string) => server.calls.filter((call) => call.method === "POST" && call.path === path);

describe("Fechar o mês (R27 DIN-1)", () => {
  it("fecha com a prévia que a pessoa viu e mostra a situação nova", async () => {
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Fechar um mês" });
    const facts = await within(panel).findByLabelText("O que há no período");
    expect(facts).toHaveTextContent(/1\.000,01/u);
    expect(within(panel).getByText(/sem conciliar\. Se fechar agora/u)).toBeInTheDocument();
    await user.click(within(panel).getByRole("button", { name: "Fechar o mês" }));
    expect(await screen.findByRole("heading", { name: "Financeiro fechado até 30/11/2026" })).toBeInTheDocument();
    expect(posts("/api/finance/period-lock/close")[0]!.body).toMatchObject({ closedThrough: "2026-11-30", previewHash: "a".repeat(64), idempotencyKey: expect.any(String) });
  });

  it("reabrir exige motivo e envia até onde continua fechado", async () => {
    server.period.closedThrough = "2026-11-30";
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Reabrir um mês" }));
    const panel = await screen.findByRole("dialog", { name: "Reabrir um mês" });
    await within(panel).findByLabelText("O que há no período");
    await user.click(within(panel).getByRole("button", { name: "Reabrir" }));
    expect(await within(panel).findByText("Escreva por que o mês precisa ser reaberto.")).toBeInTheDocument();
    expect(posts("/api/finance/period-lock/reopen")).toHaveLength(0);
    await user.type(within(panel).getByLabelText("Motivo (fica no histórico)"), "Faltou uma nota");
    await user.click(within(panel).getByRole("button", { name: "Reabrir" }));
    await waitFor(() => expect(posts("/api/finance/period-lock/reopen")[0]?.body).toMatchObject({ closedThrough: "2026-10-31", reason: "Faltou uma nota" }));
    expect(await screen.findByText("Faltou uma nota")).toBeInTheDocument();
  });

  it("se algo mudou no meio, mostra o aviso do servidor e busca a prévia de novo", async () => {
    server.overrides.set("POST /api/finance/period-lock/close", () => { throw apiError(409, "FINANCE_PERIOD_CHANGED", "Confira a prévia de novo."); });
    renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    await within(panel).findByLabelText("O que há no período");
    await user.click(within(panel).getByRole("button", { name: "Fechar o mês" }));
    expect(await within(panel).findByText("Confira a prévia de novo.")).toBeInTheDocument();
    await waitFor(() => expect(posts("/api/finance/period-lock/preview").length).toBeGreaterThan(1));
    await within(panel).findByLabelText("O que há no período");
  });

  it("pendência mostra valor, data do fato e quando entrou; conferir pede uma observação", async () => {
    server.period.lateFacts = [{ id: "f1", subjectKind: "baixa", description: "Mensalidade", factDate: "2026-11-28", postedOn: "2026-12-02", amountCents: 10_003 }];
    renderSettings(<PeriodLockPanel />);
    expect(await screen.findByText("Pagamento: Mensalidade")).toBeInTheDocument();
    expect(screen.getByText("Data do fato: 28/11/2026. Lançado em 02/12/2026.")).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /Marcar como conferida: Pagamento/u }));
    const panel = await screen.findByRole("dialog");
    await user.type(within(panel).getByLabelText("O que você conferiu"), "Conferi no banco");
    await user.click(within(panel).getByRole("button", { name: "Marcar como conferida" }));
    expect(await screen.findByText("Nada pendente")).toBeInTheDocument();
    expect(posts("/api/finance/late-facts/f1/resolve")[0]!.body).toEqual({ note: "Conferi no banco" });
  });

  it("quem só vê não tem botões", async () => {
    server.period.closedThrough = "2026-11-30";
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"], ["finance_setup", "approve"]] });
    renderSettings(<PeriodLockPanel />);
    await screen.findByRole("heading", { name: "Financeiro fechado até 30/11/2026" });
    await screen.findByText("Nada pendente");
    expect(screen.queryByRole("button", { name: /Fechar um mês|Reabrir um mês/u })).toBeNull();
    expect(screen.getByText(/seu perfil não permite mudar/u)).toBeInTheDocument();
  });

  it("axe: sem violações na aba e no painel", async () => {
    server.period.closedThrough = "2026-10-31";
    const { container } = renderSettings(<PeriodLockPanel />);
    const user = userEvent.setup();
    await screen.findByText("Nada pendente");
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "Fechar um mês" }));
    const panel = await screen.findByRole("dialog");
    await within(panel).findByLabelText("O que há no período");
    await expectNoAxeViolations(panel);
  });
});
