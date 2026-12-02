import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { ReactElement } from "react";

/** Monta com React Query (sem nova tentativa) e roteador de memória. */
export function renderWithClient(ui: ReactElement, url = "/") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return { client, ...render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter></QueryClientProvider>) };
}

const matchMediaOriginal = window.matchMedia;

/** Simula a largura da janela (`matchMedia` de min/max-width coerente), como no teste da DataTable. */
export function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query);
      const max = /max-width:\s*(\d+)px/.exec(query);
      const matches = (min ? width >= Number(min[1]) : true) && (max ? width <= Number(max[1]) : true);
      return {
        matches, media: query, onchange: null,
        addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });
}

export function restoreViewport() {
  Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMediaOriginal });
}
