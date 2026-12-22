import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopbarSearch } from "@/components/layout/TopbarSearch";
import { RECORD_SEARCH_DEBOUNCE_MS } from "@/features/search/useRecordSearch";
import { SEARCH_BLIND_COUNT_LABEL } from "@/services/search.service";
import type { SearchRecordsResponse } from "@/services/search.service";
import { expectNoAxeViolations } from "@/test/axe";
import { fakeAccess } from "@/test/access";
import type { User } from "@/types/auth";

import { CommandPalette } from "./CommandPalette";

/**
 * FIX-O15A (R4-M-01): durante a contagem cega, o servidor não manda o saldo do produto a quem não aprova inventário e marca
 * `blindCount: true`. A paleta mostra "Oculto (contagem cega)" ao lado do SKU, sem número. Dados SINTETICOS.
 */
const searchRecords = vi.hoisted(() => vi.fn());

vi.mock("@/services/search.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/search.service")>();
  return { ...actual, searchRecords };
});
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({ user: { id: "u1", name: "Estoquista A", email: "estoque@a.test", role: "admin", permissions: [] } satisfies User, loading: false }),
}));
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => fakeAccess(),
}));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: "empresa-a", name: "Empresa A" } } }) }));
vi.mock("@/features/branch/useBranchProfile", async () => {
  const { BRANCH_PROFILES } = await import("@/app/modules/branch-profiles");
  return { useBranchProfile: () => BRANCH_PROFILES.nao_definido };
});

function response(results: SearchRecordsResponse["results"]): SearchRecordsResponse {
  return { results, tookMs: 3 };
}

describe("FIX-O15A (R4-M-01): busca do topo durante a contagem cega", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView ??= function scrollIntoView() {};
    searchRecords.mockReset();
  });
  afterEach(() => cleanup());

  it("produto com saldo oculto mostra \"Oculto (contagem cega)\" e nenhum número; o outro produto mostra o saldo", async () => {
    expect(SEARCH_BLIND_COUNT_LABEL).toBe("Oculto (contagem cega)");
    searchRecords.mockResolvedValue(response([
      { type: "product", id: "p-1", title: "Farinha SINTETICO", subtitle: "FAR-1", href: "/dashboard/produtos?registro=p-1", blindCount: true },
      { type: "product", id: "p-2", title: "Fermento SINTETICO", subtitle: "FER-1 · Saldo 4,250", href: "/dashboard/produtos?registro=p-2" },
    ]));
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter initialEntries={["/dashboard"]}>
        <TopbarSearch />
        <CommandPalette />
      </MemoryRouter>,
    );
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByRole("combobox"), "sintetico");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, RECORD_SEARCH_DEBOUNCE_MS + 50));
    });

    const oculto = await within(dialog).findByRole("option", { name: /Farinha SINTETICO/u });
    expect(within(oculto).getByText("FAR-1 · Oculto (contagem cega)")).toBeInTheDocument();
    expect(oculto.textContent).not.toMatch(/Saldo|\d+,\d{3}/u);
    const visivel = within(dialog).getByRole("option", { name: /Fermento SINTETICO/u });
    expect(within(visivel).getByText("FER-1 · Saldo 4,250")).toBeInTheDocument();
    expect(visivel.textContent).not.toMatch(/contagem cega/u);
    await expectNoAxeViolations(container);
  });
});
