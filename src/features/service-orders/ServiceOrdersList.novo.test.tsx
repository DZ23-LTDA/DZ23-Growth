import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrdersList } from "./ServiceOrdersList";
import { installFake, makeOrder, newFake, renderOs, type OsApiMock } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const mockedApi = api as unknown as OsApiMock;

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  installFake(mockedApi, newFake({ orders: [makeOrder()] }));
});

/*
 * F5-H3: o atalho "Nova OS" (N W) e a missão "Abra a primeira OS" levam a `/dashboard/ordens-de-servico?novo=1`. A lista abre o
 * formulário só para quem pode criar (service_orders.create); sem a permissão, avisa e não abre. Nada anunciado sem funcionar.
 */
describe("ServiceOrdersList — ?novo=1 (atalho Nova OS e missão da primeira OS)", () => {
  it("abre o formulário de nova ordem de serviço para quem pode criar", async () => {
    renderOs(<ServiceOrdersList />, "/dashboard/ordens-de-servico?novo=1");
    expect(await screen.findByRole("dialog", { name: "Nova ordem de serviço" })).toBeInTheDocument();
  });

  it("sem service_orders.create não abre o formulário e explica por quê", async () => {
    mocks.access.options = { denyActions: [["service_orders", "create"]] };
    renderOs(<ServiceOrdersList />, "/dashboard/ordens-de-servico?novo=1");
    await screen.findByRole("table", { name: "Ordens de serviço" });
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", { name: "Nova ordem de serviço" })).toBeNull();
  });

  it("sem o parâmetro, o formulário continua fechado", async () => {
    renderOs(<ServiceOrdersList />, "/dashboard/ordens-de-servico");
    await screen.findByRole("table", { name: "Ordens de serviço" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
