import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { ApprovalPoliciesEditor } from "./ApprovalPoliciesEditor";
import { apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown }, toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/services/company-settings.service", () => ({ CompanySettingsApiClient: { get: vi.fn(async () => ({ businessTimezone: "America/Manaus" })) } }));

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
  Object.values(mocks.toast).forEach((fn) => fn.mockReset());
});

const ready = () => screen.findByRole("list", { name: "" }).catch(() => screen.findByLabelText("Faixa 1"));

describe("Alçadas do pagamento em lote (F3-I7)", () => {
  it("mostra as faixas gravadas em reais e o resumo", async () => {
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    expect(screen.getByLabelText("De (R$) — faixa 1")).toHaveValue("0,00");
    expect(screen.getByLabelText("Até (R$) — faixa 1")).toHaveValue("5.000,00");
    expect(screen.getByLabelText("De (R$) — faixa 2")).toHaveValue("5.000,01");
    expect(screen.getByLabelText("Até (R$) — faixa 2")).toBeDisabled();
    expect(screen.getByText(/Resumo:.*R\$ 0,00 a R\$ 5\.000,00 → 1.*acima de R\$ 5\.000,00 → 2/u)).toBeInTheDocument();
  });

  it("faixa sobreposta mostra erro e bloqueia o salvar", async () => {
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    const de = screen.getByLabelText("De (R$) — faixa 2");
    await user.clear(de);
    await user.type(de, "3.000,00");
    expect(await screen.findByText(/Sobreposta: esta faixa começa em R\$ 3\.000,00, mas a anterior vai até R\$ 5\.000,00/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar alçadas" })).toBeDisabled();
    expect(de).toHaveAttribute("aria-invalid", "true");
    expect(de).toHaveAccessibleDescription(/Sobreposta/u);
  });

  it("buraco entre faixas mostra erro com o intervalo", async () => {
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    const de = screen.getByLabelText("De (R$) — faixa 2");
    await user.clear(de);
    await user.type(de, "6.000,00");
    expect(await screen.findByText(/Buraco: de R\$ 5\.000,01 a R\$ 5\.999,99/u)).toBeInTheDocument();
  });

  it("mudar o 'Até' da primeira faixa arrasta o começo da próxima, e salva em centavos", async () => {
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    const ate = screen.getByLabelText("Até (R$) — faixa 1");
    await user.clear(ate);
    await user.type(ate, "8.000,00");
    expect(screen.getByLabelText("De (R$) — faixa 2")).toHaveValue("8.000,01");
    await user.click(screen.getByRole("button", { name: "Salvar alçadas" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PUT")).toBeTruthy());
    expect(server.calls.find((c) => c.method === "PUT")!.body).toEqual({
      policies: [{ minCents: 0, maxCents: 800_000, requiredApprovals: 1 }, { minCents: 800_001, maxCents: null, requiredApprovals: 2 }],
      version: "v1",
    });
    expect(mocks.toast.success).toHaveBeenCalledWith("Alçadas salvas.");
  });

  it("adiciona uma faixa: a anterior pede o teto, e o salvar espera estar tudo certo", async () => {
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Adicionar faixa" }));
    expect(screen.getByLabelText("Faixa 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar alçadas" })).toBeDisabled();
    const ate2 = screen.getByLabelText("Até (R$) — faixa 2");
    await user.type(ate2, "20.000,00");
    expect(screen.getByLabelText("De (R$) — faixa 3")).toHaveValue("20.000,01");
    expect(screen.getByLabelText("Aprovações — faixa 3")).toHaveValue("3");
    expect(screen.getByRole("button", { name: "Salvar alçadas" })).toBeEnabled();
  });

  it("o servidor também confere: a mensagem dele aparece", async () => {
    server.overrides.set("PUT /api/finance/approval-policies", () => { throw apiError(422, "APPROVAL_POLICY_INVALID", "Há um buraco entre as faixas: a próxima começa um centavo depois do fim da anterior."); });
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    const ate = screen.getByLabelText("Até (R$) — faixa 1");
    await user.clear(ate);
    await user.type(ate, "7.000,00");
    await user.click(screen.getByRole("button", { name: "Salvar alçadas" }));
    expect(await screen.findByText(/Há um buraco entre as faixas/u)).toBeInTheDocument();
  });

  describe("tela velha (FIX-REV-E)", () => {
    const CHANGED = "As alçadas mudaram depois que você abriu a tela. Nada foi gravado.";
    const DELA = [{ minCents: 0, maxCents: 300_000, requiredApprovals: 2 }, { minCents: 300_001, maxCents: null, requiredApprovals: 3 }];

    async function typeAndConflict(user: ReturnType<typeof userEvent.setup>) {
      renderSettings(<ApprovalPoliciesEditor />);
      await ready();
      const ate = screen.getByLabelText("Até (R$) — faixa 1");
      await user.clear(ate);
      await user.type(ate, "8.000,00");
      server.approvals = { policies: DELA, isDefault: false, version: "v2" };
      server.overrides.set("PUT /api/finance/approval-policies", () => { throw apiError(409, "APPROVAL_POLICY_CHANGED", CHANGED); });
      await user.click(screen.getByRole("button", { name: "Salvar alçadas" }));
      return screen.findByRole("list", { name: "O que está diferente" });
    }

    it("409: mostra as faixas de agora ao lado das digitadas, guarda o digitado e só grava com a versão nova", async () => {
      const user = userEvent.setup();
      const lista = await typeAndConflict(user);
      expect(lista).toHaveTextContent(/Agora: R\$\s0,00 a R\$\s3\.000,00 → 2.*Você digitou: R\$\s0,00 a R\$\s8\.000,00 → 1/u);
      expect(screen.getByRole("alert")).toHaveTextContent(CHANGED);
      expect(screen.getByLabelText("Até (R$) — faixa 1")).toHaveValue("8.000,00");
      server.overrides.clear();
      await user.click(screen.getByRole("button", { name: "Salvar com o que eu digitei" }));
      await waitFor(() => expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(2));
      expect(server.calls.filter((c) => c.method === "PUT")[1]!.body).toMatchObject({ version: "v2" });
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    });

    it("Ficar com o atual mostra as faixas de agora", async () => {
      const user = userEvent.setup();
      await typeAndConflict(user);
      await user.click(screen.getByRole("button", { name: "Ficar com o atual" }));
      expect(screen.getByLabelText("Até (R$) — faixa 1")).toHaveValue("3.000,00");
      expect(server.calls.filter((c) => c.method === "PUT")).toHaveLength(1);
    });

    it("releitura no meio da edição não apaga o digitado e vai a versão de quando a pessoa começou", async () => {
      const user = userEvent.setup();
      const { client } = renderSettings(<ApprovalPoliciesEditor />);
      await ready();
      const ate = screen.getByLabelText("Até (R$) — faixa 1");
      await user.clear(ate);
      await user.type(ate, "8.000,00");
      server.approvals = { policies: DELA, isDefault: false, version: "v2" };
      await act(() => client.refetchQueries());
      expect(screen.getByLabelText("Até (R$) — faixa 1")).toHaveValue("8.000,00");
      await user.click(screen.getByRole("button", { name: "Salvar alçadas" }));
      await waitFor(() => expect(server.calls.find((c) => c.method === "PUT")?.body).toMatchObject({ version: "v1" }));
    });
  });

  it("empresa sem faixas gravadas vê o padrão explicado", async () => {
    server.approvals.isDefault = true;
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    expect(screen.getByText(/regra padrão do DZ23/u)).toBeInTheDocument();
  });

  it("sem permissão de editar: campos travados e sem salvar", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"]] });
    renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    expect(screen.getByLabelText("De (R$) — faixa 1")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Salvar alçadas" })).toBeNull();
  });

  it("axe: sem violações (inclusive com erro na tela)", async () => {
    const { container } = renderSettings(<ApprovalPoliciesEditor />);
    await ready();
    const user = userEvent.setup();
    const de = screen.getByLabelText("De (R$) — faixa 2");
    await user.clear(de);
    await user.type(de, "3.000,00");
    await screen.findByText(/Sobreposta/u);
    await expectNoAxeViolations(container);
  });
});
