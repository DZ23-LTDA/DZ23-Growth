import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { ApiKeysTab } from "./ApiKeysTab";

const keys = vi.hoisted(() => ({ data: [] as object[] }));
vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("@/services/hooks/useDeveloper", () => {
  const change = () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() });
  return { useApiKeys: () => ({ data: keys.data, isError: false, isLoading: false }), useCreateApiKey: change, useRevokeApiKey: change, useToggleApiKey: change };
});

it("mostra quando a chave de quem não protegeu a conta para, ou desde quando parou", () => {
  const key = (name: string, creatorProtection: object) => ({
    id: name, name, environment: "sandbox", prefix: "dz23_test_", maskedToken: "dz23_test_abcd", permissions: [], ipAllowlist: [], active: true, createdAt: "2027-01-01T12:00:00.000Z", creatorProtection,
  });
  keys.data = [
    key("Loja", { stopsAt: "2027-01-09T15:00:00.000Z", stopped: false }), key("Site", { stopsAt: "2027-01-01T15:00:00.000Z", stopped: true }), key("Aplicativo", { stopsAt: null, stopped: false }),
    key("Parceiro", { stopsAt: "2027-02-01T15:00:00.000Z", stopped: false, waitingNotice: true }),
  ];
  render(<QueryClientProvider client={new QueryClient()}><ApiKeysTab /></QueryClientProvider>);
  expect(screen.getByRole("row", { name: /Loja/u })).toHaveTextContent(/Para de funcionar em 09\/01\/2027/u);
  // Sob o nome: na tela estreita, as outras colunas ficam fora da vista.
  for (const name of [/Loja/u, /Site/u, /Parceiro/u]) expect(within(screen.getByRole("row", { name })).getAllByRole("cell")[0]).toHaveTextContent(/não protegeu a conta/u);
  expect(screen.getByRole("row", { name: /Parceiro/u })).toHaveTextContent(/no máximo, em 01\/02\/2027.*aviso por e-mail ainda não foi entregue/u);
  expect(screen.getByRole("row", { name: /Site/u })).toHaveTextContent(/Parada desde 01\/01\/2027/u);
  expect(screen.getByRole("row", { name: /Aplicativo/u })).not.toHaveTextContent(/Para|Parada/u);
});
