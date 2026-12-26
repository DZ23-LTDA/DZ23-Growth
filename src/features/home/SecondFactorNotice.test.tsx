import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { TotpApiClient } from "@/services/auth/totp-api-client";
import { useAuthStore } from "@/stores/authStore";

import { SecondFactorNotice } from "./SecondFactorNotice";

vi.mock("@/config/runtime", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/config/runtime")>();
  return { ...original, runtime: { ...original.runtime, USE_REST_API: true } };
});

let status: MockInstance<typeof TotpApiClient.status>;

function show(role: ReturnType<typeof useAuthStore.getState>["effectiveRole"]) {
  useAuthStore.setState({ effectiveRole: role });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><MemoryRouter><SecondFactorNotice /></MemoryRouter></QueryClientProvider>);
}

const answer = (enabled: boolean) => ({ enabled, pendingSetup: false, recoveryCodesRemaining: 0 });

describe("SecondFactorNotice", () => {
  beforeEach(() => {
    status = vi.spyOn(TotpApiClient, "status");
    useAuthStore.setState({ effectiveRole: null });
  });

  it("chama quem administra a empresa e entra só com a senha", async () => {
    status.mockResolvedValue(answer(false));
    show("admin");
    expect(await screen.findByRole("link", { name: "Ligar verificação em duas etapas" }))
      .toHaveAttribute("href", "/dashboard/configuracoes?section=seguranca");
  });

  it("não aparece para quem já ligou nem quando o servidor não responde", async () => {
    status.mockResolvedValueOnce(answer(true));
    const first = show("admin");
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("region", { name: "Proteção da conta" })).toBeNull();
    first.unmount();

    status.mockRejectedValueOnce(new Error("fora do ar"));
    show("admin");
    await waitFor(() => expect(status).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("region", { name: "Proteção da conta" })).toBeNull();
  });

  it("não pergunta nada para quem não administra", () => {
    show("operator");
    expect(status).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Proteção da conta" })).toBeNull();
  });
});