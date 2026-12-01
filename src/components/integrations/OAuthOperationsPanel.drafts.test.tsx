import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OAuthOperationsPanel } from "@/components/integrations/OAuthOperationsPanel";
import { TenantContext, type TenantContextValue } from "@/contexts/tenant-context";
import { buildDraftKey } from "@/features/drafts/draft-storage";
import * as operations from "@/services/oauth-operations.service";
import type { Tenant } from "@/types/tenant";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/services/oauth-operations.service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/services/oauth-operations.service")>();
  return { ...original, useOAuthCalendarEvents: vi.fn(), useCreateOAuthCalendarEvent: vi.fn() };
});

const mocked = vi.mocked(operations);
const mutateAsync = vi.fn();

function ComEmpresa({ children }: { children: ReactNode }) {
  const value = useMemo<TenantContextValue>(() => ({
    tenant: {
      company: { id: "a", name: "A", slug: "a", plan: "free", branding: { brandName: "DZ23", accent: "#000" }, createdAt: "" },
      workspace: { id: "ws-a", companyId: "a", name: "ws", slug: "ws" },
      membership: { id: "m", userId: "usuario-1", companyId: "a", workspaceId: "ws-a", role: "owner" },
    } as Tenant,
    tenants: [],
    switchTenant: async () => undefined,
  }), []);
  return <TenantContext.Provider value={value}>{children}</TenantContext.Provider>;
}

const chave = buildDraftKey({ tenantId: "ws-a", companyId: "a", userId: "usuario-1" }, "agenda:google:novo-compromisso");

describe("OAuthOperationsPanel — rascunho do compromisso (F1-H1)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mutateAsync.mockReset();
    mocked.useOAuthCalendarEvents.mockReturnValue({ data: { items: [] }, isLoading: false, isError: false, refetch: vi.fn() } as unknown as ReturnType<typeof operations.useOAuthCalendarEvents>);
    mocked.useCreateOAuthCalendarEvent.mockReturnValue({ mutateAsync, isPending: false } as unknown as ReturnType<typeof operations.useCreateOAuthCalendarEvent>);
  });
  afterEach(() => vi.useRealTimers());

  it("o título digitado volta ao remontar e criar o compromisso limpa o rascunho", async () => {
    const primeiro = render(<ComEmpresa><OAuthOperationsPanel providerId="google_workspace" connected /></ComEmpresa>);
    fireEvent.change(screen.getByLabelText(/Título do compromisso/), { target: { value: "Reunião com contador" } });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chave)).toContain("Reunião com contador");
    primeiro.unmount();

    render(<ComEmpresa><OAuthOperationsPanel providerId="google_workspace" connected /></ComEmpresa>);
    expect(screen.getByLabelText(/Título do compromisso/)).toHaveValue("Reunião com contador");
    expect(screen.getByText("Recuperamos o que você estava preenchendo")).toBeInTheDocument();

    mutateAsync.mockResolvedValueOnce({});
    fireEvent.change(screen.getByLabelText(/Início/), { target: { value: "2026-12-02T10:00" } });
    fireEvent.change(screen.getByLabelText(/Término/), { target: { value: "2026-12-02T11:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Criar compromisso" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByLabelText(/Título do compromisso/)).toHaveValue(""));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(localStorage.getItem(chave)).toBeNull();
  });
});
