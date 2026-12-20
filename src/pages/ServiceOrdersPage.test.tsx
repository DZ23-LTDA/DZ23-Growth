import { screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { installFake, newFake, renderOs, type OsApiMock } from "@/features/service-orders/test-utils";
import { expectNoAxeViolations } from "@/test/axe";
import { setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrdersPage } from "./ServiceOrdersPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const title = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: title }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as OsApiMock;

describe("ServiceOrdersPage — /dashboard/ordens-de-servico (F5-E5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setViewport(1280);
    mocks.access.options = {};
    installFake(mockedApi, newFake());
  });

  it("tem o único h1 da página, o título da aba e a lista das ordens de serviço", async () => {
    const view = renderOs(<ServiceOrdersPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Ordens de serviço" })).toBeInTheDocument();
    expect(title).toHaveBeenCalledWith("Ordens de serviço");
    expect(await screen.findByRole("table", { name: "Ordens de serviço" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await expectNoAxeViolations(view.container);
  });

  it("FIX-O11C: leva aos modelos de checklist, dentro das ordens de serviço", async () => {
    renderOs(<ServiceOrdersPage />);
    expect(screen.getByRole("link", { name: "Modelos de checklist" })).toHaveAttribute("href", "/dashboard/ordens-de-servico/modelos-de-checklist");
    await screen.findByRole("table", { name: "Ordens de serviço" });
  });

  it("em 390 px a lista vira cartões", async () => {
    setViewport(390);
    renderOs(<ServiceOrdersPage />);
    expect(await screen.findByRole("list", { name: "Ordens de serviço" })).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
