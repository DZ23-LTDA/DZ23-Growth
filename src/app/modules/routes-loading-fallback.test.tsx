import type { ReactElement } from "react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { buildModuleRoutes } from "@/app/modules/routes";
import { MODULE_REGISTRY } from "@/app/modules/registry";
import type { ModuleEntry } from "@/app/modules/types";

/*
 * F1-FIX8 item 4: entre a troca de rotas o `main` ficava vazio por um instante, enquanto o pedaço da
 * tela nova carregava. O `Suspense` de cada rota mostra um esqueleto acessível: uma região
 * `role="status"` que diz "Carregando a tela…" e a área ocupada marcada com `aria-busy`.
 */
vi.mock("@/features/access/useAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/access/useAccess")>()),
  useAccess: () => ({ status: "ready", access: null, can: () => true }),
}));

function slowEntry(): { entry: ModuleEntry; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const page = new Promise<{ default: () => ReactElement }>((done) => {
    resolve = () => done({ default: () => <h1>Tela carregada</h1> });
  });
  const base = MODULE_REGISTRY.find((item) => item.id === "financeiro")!;
  return { entry: { ...base, page: () => page }, resolve };
}

describe("rotas de módulo: esqueleto acessível enquanto a tela carrega (F1-FIX8)", () => {
  it("mostra role=status com aria-busy, nunca o main vazio, e some quando a tela chega", async () => {
    const { entry, resolve } = slowEntry();
    const [route] = buildModuleRoutes([entry]);
    const { container } = render(<MemoryRouter><main>{route!.element}</main></MemoryRouter>);

    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Carregando a tela…");
    const busy = status.closest("[aria-busy='true']");
    expect(busy).not.toBeNull();
    expect(container.querySelector("main")!.childElementCount).toBeGreaterThan(0);
    // O esqueleto visual não é lido como conteúdo.
    expect(busy!.querySelector("[aria-hidden='true']")).not.toBeNull();

    await act(async () => {
      resolve();
    });
    expect(await screen.findByRole("heading", { name: "Tela carregada" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).toBeNull();
    expect(container.querySelector("[aria-busy='true']")).toBeNull();
  });
});
