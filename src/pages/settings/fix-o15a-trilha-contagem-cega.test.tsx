import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AUDIT_BLIND_COUNT_DETAILS } from "@/features/audit/audit-details";
import { expectNoAxeViolations } from "@/test/axe";

import { AuditPage } from "./AuditPage";

/**
 * FIX-O15A (R4-B-04): o servidor tira a quantidade do alerta de validade (resumo e `changes.onHandMilli`) de quem não aprova
 * inventário enquanto o produto está em contagem cega, e marca `blindCount: true`. A tela da trilha diz o porquê no detalhe do
 * evento ("Quantidade oculta (contagem cega)") e mostra o resto normalmente. Dados SINTETICOS.
 */
const mocks = vi.hoisted(() => ({ list: vi.fn(), exportCsv: vi.fn(), members: vi.fn(), can: vi.fn() }));

vi.mock("@/services/audit.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/audit.service")>();
  return { ...original, AuditApiClient: { list: mocks.list, exportCsv: mocks.exportCsv } };
});
vi.mock("@/services/team.service", () => ({ TeamApiClient: { list: mocks.members } }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a" } } }) }));
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: vi.fn() }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => ({ can: mocks.can, access: null, status: "ready" }) }));

const oculto = {
  id: "e-15a",
  occurredAt: "2027-01-01T09:00:00.000000Z",
  actorId: "sistema:alertas-validade",
  actorKind: "system",
  action: "inventory.lot.expiry_alerted",
  resource: "inventory_lot_expiry_alerts",
  recordId: "alerta-1",
  summary: "Alerta de validade: lote L-15A vence em 7 dia(s) (faixa de 7).",
  changes: { thresholdDays: [null, 7], expiresOn: [null, "2027-01-08"] },
  blindCount: true,
  requestId: null,
  ipHash: null,
};

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/dashboard/configuracoes/auditoria"]}>
        <AuditPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: true, media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.can.mockImplementation((resource: string, action = "view") => resource === "audit" && action === "view");
  mocks.members.mockResolvedValue([]);
});

describe("FIX-O15A (R4-B-04): trilha do alerta de validade durante a contagem cega", () => {
  it("evento com a quantidade oculta: o detalhe diz \"Quantidade oculta (contagem cega)\" e não mostra número de estoque", async () => {
    expect(AUDIT_BLIND_COUNT_DETAILS).toBe("Quantidade oculta (contagem cega)");
    const user = userEvent.setup();
    mocks.list.mockResolvedValue({ items: [oculto], nextCursor: null });
    const { container } = renderPage();
    await user.click(await screen.findByText(oculto.summary));

    const painel = await screen.findByRole("dialog", { name: "Detalhe do evento" });
    expect(within(painel).getByText("Quantidade oculta (contagem cega)")).toBeInTheDocument();
    expect(within(painel).queryByText(/em estoque/u)).not.toBeInTheDocument();
    expect(within(painel).queryByText("Detalhes restritos ao seu perfil")).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it("evento sem a marca: nenhum aviso de contagem cega", async () => {
    const user = userEvent.setup();
    const { blindCount: _ignorado, ...visivel } = oculto;
    mocks.list.mockResolvedValue({ items: [{ ...visivel, summary: "Alerta de validade: lote L-15B vence hoje (faixa de 0)." }], nextCursor: null });
    renderPage();
    await user.click(await screen.findByText("Alerta de validade: lote L-15B vence hoje (faixa de 0)."));
    const painel = await screen.findByRole("dialog", { name: "Detalhe do evento" });
    expect(within(painel).queryByText("Quantidade oculta (contagem cega)")).not.toBeInTheDocument();
  });
});
