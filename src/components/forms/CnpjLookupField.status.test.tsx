import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * F1-FIX3 item 9: o CnpjLookupField avisa o andamento da consulta pela prop
 * `onStatusChange(status, error?)` (consultando, achou, falhou), e o OnboardingPage usa essa prop
 * no lugar de ler o cache de mutações do React Query (`useMutationState`).
 */
const { lookupCnpj, toastSuccess, toastError } = vi.hoisted(() => ({
  lookupCnpj: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock("@/services/public-apis/cnpj.service", () => ({ lookupCnpj }));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));

import { CnpjLookupField } from "./CnpjLookupField";

function renderField(onStatusChange: (status: string, error?: Error) => void, onResolved = vi.fn()) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <CnpjLookupField id="cnpj" onStatusChange={onStatusChange} onResolved={onResolved} />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "11.222.333/0001-81" } });
  fireEvent.click(screen.getByRole("button", { name: "Buscar dados pelo CNPJ" }));
}

describe("CnpjLookupField onStatusChange (F1-FIX3 item 9)", () => {
  beforeEach(() => {
    for (const mock of [lookupCnpj, toastSuccess, toastError]) mock.mockReset();
  });

  it("avisa consultando e depois achou, junto com onResolved", async () => {
    let resolve!: (value: unknown) => void;
    lookupCnpj.mockImplementation(() => new Promise((done) => { resolve = done; }));
    const onStatusChange = vi.fn();
    const onResolved = vi.fn();
    renderField(onStatusChange, onResolved);

    await waitFor(() => expect(onStatusChange).toHaveBeenCalledWith("pending"));
    expect(lookupCnpj).toHaveBeenCalledWith("11222333000181");
    resolve({ cnpj: "11222333000181", razaoSocial: "Empresa Teste" });
    await waitFor(() => expect(onStatusChange).toHaveBeenLastCalledWith("success"));
    expect(onResolved).toHaveBeenCalledWith(expect.objectContaining({ razaoSocial: "Empresa Teste" }));
  });

  it("avisa a falha com o erro (a página mostra a mensagem e segue em modo manual)", async () => {
    lookupCnpj.mockRejectedValue(new Error("CNPJ não encontrado na base pública."));
    const onStatusChange = vi.fn();
    renderField(onStatusChange);

    await waitFor(() => expect(onStatusChange).toHaveBeenLastCalledWith("error", expect.objectContaining({ message: "CNPJ não encontrado na base pública." })));
    expect(onStatusChange.mock.calls.map((call) => call[0])).toEqual(["pending", "error"]);
  });

  it("o OnboardingPage usa onStatusChange e não lê mais o cache de mutações (useMutationState)", () => {
    const page = readFileSync(resolve(process.cwd(), "src/pages/OnboardingPage.tsx"), "utf8");
    expect(page).not.toContain("useMutationState");
    expect(page).toMatch(/<CnpjLookupField[\s\S]*?onStatusChange=\{/u);
  });
});
