/**
 * F2-G1 — apoio dos testes de pessoas: dados sintéticos e um "servidor" falso por caminho.
 * Os testes trocam `@/lib/api` por `vi.fn()` e ligam `routeApi` nele.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import type { Mock } from "vitest";

import { ApiError, codeFromStatus } from "@/lib/http/ApiError";

import type { Party, PartySummary } from "@/features/parties/api";

export function makeParty(overrides: Partial<Party> = {}): Party {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "pf",
    roles: ["customer"],
    name: "Maria Souza",
    email: "maria@exemplo.com",
    phone: "(11) 3333-4444",
    document: { kind: "cpf", value: "52998224725" },
    taxpayerIndicator: "nao_contribuinte",
    tags: [],
    addresses: [],
    contacts: [],
    creditLimitCents: null,
    creditStatus: "sem_consulta",
    active: true,
    ownerId: "u1",
    isDemo: false,
    createdAt: "2026-11-01T12:00:00.000Z",
    updatedAt: "2026-11-01T12:00:00.000Z",
    ...overrides,
  };
}

export function makeSummary(overrides: Partial<PartySummary> = {}): PartySummary {
  return {
    partyId: "11111111-1111-4111-8111-111111111111",
    salesCount: 0,
    lastSaleAt: null,
    totalSoldCents: 0,
    openReceivablesCents: 0,
    overdueReceivablesCents: 0,
    quotesOpen: 0,
    creditStatus: "sem_consulta",
    lastCreditCheckAt: null,
    anonymized: false,
    restricted: [],
    ...overrides,
  };
}

/** Envelope de sucesso do servidor. */
export function ok<T>(data: T) {
  return { success: true, data };
}

/** Erro como o cliente HTTP real entrega (código do servidor em `details.serverCode`). */
export function apiError(status: number, serverCode: string, message: string, details: Record<string, unknown> = {}) {
  return new ApiError({ code: codeFromStatus(status), httpStatus: status, message, details: { ...details, serverCode } });
}

type Handler = (path: string, arg?: unknown) => unknown;
type Method = "get" | "post" | "patch" | "delete";
export type ApiRoutes = Partial<Record<Method, Handler>>;
/** O `api` falso (`vi.mock("@/lib/api")`) com o tipo dos `vi.fn()`. */
export type ApiMock = Record<Method, Mock<(path: string, arg?: unknown, options?: unknown) => Promise<unknown>>>;

export function apiMock(api: unknown): ApiMock {
  return api as ApiMock;
}

/**
 * Liga os `vi.fn()` do `api` falso a funções por método. A função recebe o caminho e o 2º
 * argumento (opções no GET/DELETE, corpo no POST/PATCH). Lançar = erro HTTP.
 */
export function routeApi(api: ApiMock, routes: ApiRoutes): void {
  for (const method of ["get", "post", "patch", "delete"] as const) {
    const handler = routes[method];
    api[method].mockImplementation(async (path: string, arg?: unknown) => {
      if (!handler) throw new Error(`chamada inesperada: ${method.toUpperCase()} ${path}`);
      return handler(path, arg);
    });
  }
}

export function renderWithProviders(ui: ReactElement, options: { url?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.url ?? "/"]}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, client };
}

/** Simula a largura da janela (`matchMedia` coerente com min/max-width). */
export function setViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const min = /min-width:\s*(\d+)px/u.exec(query);
      const max = /max-width:\s*(\d+)px/u.exec(query);
      const matches = (min ? width >= Number(min[1]) : true) && (max ? width <= Number(max[1]) : true);
      return {
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}
