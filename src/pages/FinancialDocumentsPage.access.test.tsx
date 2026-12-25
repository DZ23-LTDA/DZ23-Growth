import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { FinancialDocumentsPage } from "./FinancialDocumentsPage";

/*
 * F1-FIX6 item 10: "Novo documento" só aparece para quem pode criar documentos. O servidor decide
 * o acesso; a tela só esconde o que ele já nega.
 */
const accessState = vi.hoisted(() => ({ allowed: new Set<string>() }));

vi.mock("@/features/access/useAccess", () => ({
  useAccess: () => ({
    can: (resource: string, action = "view") => accessState.allowed.has(`${resource}:${action}`),
    access: null,
    status: "ready",
  }),
}));

vi.mock("@/hooks/usePageTitle", () => ({ usePageTitle: () => undefined }));

vi.mock("@/services/hooks/useFinancialDocuments", () => {
  const mutation = { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false };
  return {
    useFinancialDocuments: () => ({ data: [] }),
    useCreateFinancialDocument: () => mutation,
    useUpdateFinancialDocument: () => mutation,
    useDeleteFinancialDocument: () => mutation,
  };
});

describe("FinancialDocumentsPage — permissão de criar", () => {
  beforeEach(() => {
    accessState.allowed = new Set(["documents:view"]);
  });

  it("sem permissão de criar documentos, 'Novo documento' não aparece", () => {
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><FinancialDocumentsPage /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByRole("heading", { name: "Documentos Financeiros" })).toBeInTheDocument();
    expect(screen.queryByText("Novo documento")).not.toBeInTheDocument();
  });

  it("com permissão de criar documentos, 'Novo documento' aparece", () => {
    accessState.allowed = new Set(["documents:view", "documents:create"]);
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><FinancialDocumentsPage /></MemoryRouter></QueryClientProvider>);
    expect(screen.getByText("Novo documento")).toBeInTheDocument();
  });
});
