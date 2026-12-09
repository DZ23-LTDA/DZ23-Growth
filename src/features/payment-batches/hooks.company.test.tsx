import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiMock, ok, routeApi } from "@/test/parties";

import { usePaymentBatches } from "./hooks";
import { makeBatch } from "./test-fixtures";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const tenant = vi.hoisted(() => ({ id: "empresa-a" }));
vi.mock("@/hooks/useTenant", () => ({ useTenant: () => ({ tenant: { company: { id: tenant.id } } }) }));

const mocked = apiMock(api);

function Probe() {
  const [, force] = useState(0);
  const list = usePaymentBatches("");
  return (
    <div>
      <button type="button" onClick={() => force((n) => n + 1)}>trocar</button>
      <p data-testid="lotes">{list.data ? list.data.items.map((item) => item.description).join("|") : "carregando"}</p>
    </div>
  );
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) fn.mockReset();
  tenant.id = "empresa-a";
});

describe("pagamento em lote — empresa na chave (F3-I6)", () => {
  it("ao trocar de empresa, o lote da anterior não aparece nem por um instante", async () => {
    let release: () => void = () => undefined;
    routeApi(mocked, {
      get: (_path) => {
        if (tenant.id === "empresa-a") return ok({ items: [makeBatch({ description: "Lote da empresa A" })], total: 1, page: 1, pageSize: 200, partial: false, truncated: false });
        return new Promise((resolve) => { release = () => resolve(ok({ items: [makeBatch({ description: "Lote da empresa B" })], total: 1, page: 1, pageSize: 200, partial: false, truncated: false })); });
      },
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("lotes")).toHaveTextContent("Lote da empresa A"));
    tenant.id = "empresa-b";
    view.rerender(<QueryClientProvider client={client}><Probe /></QueryClientProvider>);
    expect(screen.getByTestId("lotes")).not.toHaveTextContent("Lote da empresa A");
    release();
    await waitFor(() => expect(screen.getByTestId("lotes")).toHaveTextContent("Lote da empresa B"));
  });
});
