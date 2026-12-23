import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { ReactElement } from "react";

import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { financeSettingsKeys } from "@/features/finance-settings/keys";
import type { Tenant } from "@/types/tenant";

/** Empresa A do teste: o rascunho (`useDraftForm`) só grava com empresa, workspace e usuário. */
const TEST_TENANT = {
  company: { id: "empresa-a", name: "Empresa A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
  workspace: { id: "ws-a", companyId: "empresa-a", name: "ws", slug: "ws" },
  membership: { id: "m-a", userId: "usuario-1", companyId: "empresa-a", workspaceId: "ws-a", role: "owner" },
} as unknown as Tenant;

const tenantValue: TenantContextValue = { tenant: TEST_TENANT, tenants: [TEST_TENANT], switchTenant: async () => undefined };

function newTestClient(timeZone: string | null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  // FUSO-TELAS: o "hoje" da tela é o da empresa; a empresa A do teste está em Brasília (o fuso já lido, sem chamada de rede).
  // `timeZone: null` não semeia nada: a tela lê o fuso pela consulta (carregando ou com erro, conforme o teste).
  if (timeZone !== null) client.setQueryData(financeSettingsKeys.timezone("empresa-a"), { businessTimezone: timeZone });
  return client;
}

/** Monta com React Query (sem nova tentativa), empresa A e roteador de memória. */
export function renderSales(ui: ReactElement, url = "/", options: { timeZone?: string | null } = {}) {
  const client = newTestClient(options.timeZone === undefined ? "America/Sao_Paulo" : options.timeZone);
  const result = render(
    <QueryClientProvider client={client}>
      <TenantContext.Provider value={tenantValue}>
        <MemoryRouter initialEntries={[url]}>{ui}</MemoryRouter>
      </TenantContext.Provider>
    </QueryClientProvider>,
  );
  return { client, ...result };
}
