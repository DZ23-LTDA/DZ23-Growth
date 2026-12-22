import { readFileSync } from "node:fs";

import { screen, within } from "@testing-library/react";
import { Store } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LUCAS, NOW, agendaUser, installAgendaFake, newAgendaFake, renderAgenda, type AgendaApiMock, type AgendaFake } from "@/features/appointments/test-utils";
import { ClosingDialog } from "@/features/pos/ClosingDialog";
import { POS_SETTINGS_PATH } from "@/features/pos/PosSettingsForm";
import { SHIFT, fakeApi, installPosFake, makeShift, makeTef, newPosFake, renderPos } from "@/features/pos/test-utils";
import { api } from "@/lib/api";
import { CalendarPage } from "@/pages/CalendarPage";
import { POS_SETTINGS_PATH as SETTINGS_POS_PATH, SETTINGS_PAGE_LINKS, visibleSettingsPageLinks } from "@/pages/settings/settings-navigation";
import { useAuthStore } from "@/stores/authStore";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";
import { deriveRouterRouteInventory } from "../../scripts/lib/router-route-inventory.mjs";

/*
 * Junção da correção da onda 8 da F5 (FIX-O8), lado do navegador:
 *   - P-D7-c: Configurações › Caixa (rota protegida por pos.view; entrada no menu de Configurações só para quem aprova: pos.approve);
 *   - P-E6-a: a agenda lista os profissionais pela rota da própria agenda (`GET /api/appointments/professionals`), no formato que o
 *     servidor do Lote A devolve (`{ items: [{ id, name }] }`), e nunca pela lista de técnicos das OS;
 *   - P-D7-b: o fechamento do turno mostra o resumo da maquininha que o servidor do Lote A devolve em `{ summary }`
 *     (`approved.debito` e `approved.credito` sempre presentes; `feeCents` só para quem vê a conciliação de cartões).
 * As respostas falsas destes testes copiam o envelope do servidor (`successResponse`: `{ success, data, requestId, meta }`).
 */
vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/services/hooks/useHolidays", () => ({ useHolidays: () => ({ data: [] }) }));
vi.mock("@/features/modules/workspaceModulesApi", () => ({ useEffectiveModuleActiveMap: () => ({ crm: true, inbox: true, whatsapp: true }) }));
vi.mock("@/stores/whatsappStore", () => ({
  useWhatsappStore: (selector: (state: { startConversation: () => Promise<null>; sendMessage: () => Promise<false> }) => unknown) =>
    selector({ startConversation: async () => null, sendMessage: async () => false }),
}));
vi.mock("@/stores/whatsappChannelPreferenceStore", () => ({ useWhatsAppChannelPreferenceStore: (selector: (state: { provider: null }) => unknown) => selector({ provider: null }) }));
vi.mock("@/features/crm/api", () => ({ createOpportunity: vi.fn(), getOpportunity: vi.fn() }));
vi.mock("@/services/hooks", () => ({ useCreateTask: () => ({ mutateAsync: vi.fn(), isPending: false }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

const router = readFileSync("src/app/router.tsx", "utf8");
/** O envelope de `successResponse` do servidor (backend/api/src/core/responses.ts). */
const serverResponse = <T,>(data: T) => ({ success: true as const, data, requestId: "req-juncao-fix-o8", meta: {} });

describe("junção FIX-O8: Configurações › Caixa (P-D7-c)", () => {
  it("entrada no menu de Configurações, grupo Operação, só para quem aprova no caixa (pos.approve)", () => {
    expect(POS_SETTINGS_PATH).toBe("/dashboard/configuracoes/caixa");
    // A navegação de Configurações tem a própria constante (os roteiros de scripts/ leem o arquivo no Node): o mesmo valor do D7.
    expect(SETTINGS_POS_PATH).toBe(POS_SETTINGS_PATH);
    const caixa = SETTINGS_PAGE_LINKS.find((link) => link.id === "caixa");
    expect(caixa).toMatchObject({ id: "caixa", label: "Caixa", to: POS_SETTINGS_PATH, group: "Operação", access: { resource: "pos", action: "approve" } });
    expect(caixa?.icon).toBe(Store);
    const ids = (can: (resource: string, action?: string) => boolean) => visibleSettingsPageLinks(can).map((link) => link.id);
    expect(ids(() => true)).toContain("caixa");
    // O operador de caixa (pos.view sem aprovar) não vê a entrada; quem não tem o caixa, também não.
    expect(ids((resource, action) => resource !== "pos" || action !== "approve")).not.toContain("caixa");
    expect(ids((resource) => resource !== "pos")).not.toContain("caixa");
  });

  it("rota protegida por pos.view com a página PosSettingsPage", () => {
    expect(router).toMatch(/const PosSettingsPage = lazyNamed\(\(\) => import\("@\/pages\/settings\/PosSettingsPage"\), "PosSettingsPage"\);/u);
    expect(router).toMatch(/protectedRoute\("dashboard\/configuracoes\/caixa", <PosSettingsPage \/>, \{ access: \{ resource: "pos", action: "view" \} \}\)/u);
  });

  it("o inventário de rotas da auditoria conhece a rota nova (estática, auditável)", () => {
    expect(deriveRouterRouteInventory(router)).toContainEqual(expect.objectContaining({
      path: POS_SETTINGS_PATH, scope: "authenticated", auditable: true,
    }));
  });
});

describe("junção FIX-O8: a agenda lista a equipe pela rota da agenda (P-E6-a, contrato do Lote A)", () => {
  const mockedApi = api as unknown as AgendaApiMock;
  let fake: AgendaFake;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    setViewport(1280);
    mocks.access.options = {};
    useAuthStore.setState({ user: agendaUser("usuario-dono", "Dona da empresa") });
    fake = newAgendaFake();
    installAgendaFake(mockedApi, fake);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("perfil só de agenda: uma coluna por profissional da resposta { items: [{ id, name }] }, sem a lista de técnicos das OS", async () => {
    // Exatamente o que `GET /api/appointments/professionals` devolve (plugins/appointments.ts → service.professionals): só id e nome.
    fake.forced.set("GET /api/appointments/professionals", () => serverResponse({ items: [{ id: LUCAS, name: "Lucas da equipe (SINTETICO)" }] }));
    mocks.access.options = { deny: ["service_orders"] } as FakeAccessOptions;
    renderAgenda(<CalendarPage />);
    const coluna = await screen.findByRole("region", { name: "Agenda de Lucas da equipe (SINTETICO)" });
    expect(within(coluna).getByRole("article", { name: /Instalação do roteador/u })).toBeInTheDocument();
    expect(fake.calls.filter((call) => call.path === "/api/appointments/professionals")).toHaveLength(1);
    expect(fake.calls.some((call) => call.path === "/api/service-orders/technicians")).toBe(false);
    expect(screen.queryByText(/Não foi possível carregar os nomes da equipe/u)).toBeNull();
  });
});

describe("junção FIX-O8: o fechamento mostra o resumo da maquininha do servidor (P-D7-b, contrato do Lote A)", () => {
  const mockedApi = fakeApi(api);

  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    mocks.access.options = {};
  });

  it("lê { summary } de GET /api/pos/v2/tef/shifts/:shiftId/summary e mostra quantidade e valor sem somar no navegador", async () => {
    const server = newPosFake();
    // Uma cobrança na lista; o resumo do servidor diz 3 (outras páginas): a tela mostra o do servidor.
    server.tef = [makeTef({ status: "aprovada", amountCents: 4990, nsu: "123456" })];
    installPosFake(mockedApi, server);
    const original = mockedApi.get.getMockImplementation()!;
    mockedApi.get.mockImplementation(async (path: string, ...rest: unknown[]) => {
      if (path !== `/api/pos/v2/tef/shifts/${SHIFT}/summary`) return original(path, ...rest);
      // Exatamente `summaryView` (plugins/pos-tef.ts) para quem não vê a conciliação de cartões: as duas formas, sem `feeCents`.
      return serverResponse({
        summary: {
          approved: { debito: { count: 0, amountCents: 0 }, credito: { count: 3, amountCents: 14_970 } },
          open: { pendente: 0, incerta: 0, desfazendo: 0 },
          approvedWithoutSale: 0,
        },
      });
    });
    const shift = makeShift({ status: "fechando" });
    server.current = shift;
    renderPos(<ClosingDialog open onOpenChange={vi.fn()} shift={shift} canApprove={false} onDone={vi.fn()} />);
    const dialog = await screen.findByRole("dialog", { name: "Fechar o turno" });
    const credit = await within(dialog).findByRole("group", { name: "Crédito" });
    expect(await within(credit).findByText("Aprovado na maquininha: 3 cobranças · R$ 149,70")).toBeInTheDocument();
    expect(within(credit).getByText(/Registrado no caixa: R\$\s*49,90/u)).toBeInTheDocument();
    expect(within(dialog).queryByText(/Na maquininha: .* em aberto/u)).toBeNull();
    expect(mockedApi.get).toHaveBeenCalledWith(`/api/pos/v2/tef/shifts/${SHIFT}/summary`, expect.anything());
  });
});
