import { describe, expect, it, vi } from "vitest";

/*
 * FIX-O12B (T-O11-01): com contagem cega ativa, a rota antiga GET /api/inventory/movements entrega a linha do produto contado
 * SEM `quantity`, `previousStock` e `resultingStock` (`blindCount: true`) para quem não aprova inventário. O consumidor
 * (`inventoryService.getMovements` → relatório "Movimentações de estoque") repassa a linha como veio, sem inventar número, e
 * o saldo derivado ignora a linha sem saldo. A tabela do relatório já mostra "—" para campo ausente (ReportsPage, `r[k] ?? "—"`).
 */
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("@/lib/tenantStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tenantStorage")>()),
  getActiveTenantId: () => "company-1",
}));

const blindRow = { id: "m1", productId: "p1", type: "entrada", reason: "SINTETICO", createdAt: "2026-12-10T12:00:00.000Z", blindCount: true };
const openRow = { id: "m2", productId: "p2", type: "saida", quantity: 2, previousStock: 5, resultingStock: 3, createdAt: "2026-12-10T12:00:00.000Z" };

describe("FIX-O12B (T-O11-01): movimento em contagem cega sem quantidade", () => {
  it("getMovements repassa a linha oculta sem inventar quantidade nem saldo", async () => {
    const { inventoryService } = await import("./inventory.service");
    api.get.mockResolvedValueOnce({ data: [blindRow, openRow] });
    const rows = await inventoryService.getMovements();
    expect(rows[0]).toEqual(blindRow);
    expect((rows[0] as unknown as Record<string, unknown>).quantity).toBeUndefined();
    expect(rows[1]).toMatchObject({ quantity: 2, resultingStock: 3 });
  });

  it("o saldo derivado ignora a linha oculta (nenhum saldo do produto em contagem)", async () => {
    const { stockBalancesFromMovements } = await import("./inventory.service");
    const rows = [blindRow, openRow] as unknown as Parameters<typeof stockBalancesFromMovements>[0];
    expect(stockBalancesFromMovements(rows)).toEqual({ p2: 3 });
  });

  it("JUNCAO-O12: a lista móvel antiga mostra \"—\" na quantidade da linha oculta (não fica em branco)", async () => {
    const { createElement } = await import("react");
    const { render, screen } = await import("@testing-library/react");
    const { InventoryMovementMobileList } = await import("@/features/inventory/LegacyMobileLists");
    render(createElement(InventoryMovementMobileList, { movements: [blindRow, openRow] as unknown as Parameters<typeof InventoryMovementMobileList>[0]["movements"], productName: (id: string) => `Produto ${id}` }));
    const amounts = screen.getAllByText(/^Quantidade:$/u).map((label) => label.parentElement?.querySelector("strong")?.textContent);
    expect(amounts).toEqual(["—", "2"]);
  });
});
