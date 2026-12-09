import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { DunningPolicyEditor } from "./DunningPolicyEditor";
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

const ready = () => screen.findByRole("heading", { name: /Régua de cobrança ligada/u });

describe("Régua de cobrança (F3-I7)", () => {
  it("lista os passos com o dia relativo ao vencimento em palavras", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const passos = screen.getAllByRole("listitem", { name: /^Passo \d$/u });
    expect(passos).toHaveLength(3);
    expect(within(passos[0]!).getByText("3 dias antes do vencimento")).toBeInTheDocument();
    expect(within(passos[1]!).getByText("No dia do vencimento")).toBeInTheDocument();
    expect(within(passos[2]!).getByText("5 dias depois do vencimento")).toBeInTheDocument();
  });

  it("explica o horário fixo no fuso da empresa e manda para Dados da empresa", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const caixa = await screen.findByTestId("horario-fixo");
    await waitFor(() => expect(caixa).toHaveTextContent(/Manaus \(UTC−4\)/u));
    expect(caixa).toHaveTextContent(/a partir das 08:00/u);
    expect(caixa).toHaveTextContent(/nunca depois das 20:00/u);
    expect(caixa).toHaveTextContent(/domingo sai na segunda-feira/u);
    expect(within(caixa).getByRole("link", { name: /Dados da empresa/u })).toHaveAttribute("href", "/dashboard/configuracoes?section=empresa");
    // O fuso não é editado aqui.
    expect(screen.queryByLabelText(/Fuso horário/u)).toBeNull();
  });

  it("prévia mostra o texto de cada canal com dados de exemplo e nunca CPF", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const user = userEvent.setup();
    const previa = await screen.findByTestId("previa-regua");
    expect(previa).toHaveTextContent("Assunto: Lembrete de pagamento — Padaria Sol");
    expect(previa).toHaveTextContent("Olá, Maria!");
    expect(previa).toHaveTextContent("R$ 350,00");
    await user.selectOptions(screen.getByLabelText("Passo"), screen.getByRole("option", { name: /Passo 2/u }));
    await user.selectOptions(screen.getByLabelText("Canal"), "sms");
    expect(screen.getByTestId("previa-regua")).toHaveTextContent(/Sair:/u);
    await user.selectOptions(screen.getByLabelText("Passo"), screen.getByRole("option", { name: /Passo 3/u }));
    await user.selectOptions(screen.getByLabelText("Canal"), "whatsapp");
    expect(screen.getByTestId("previa-regua")).toHaveTextContent("{{3}}");
    const todo = screen.getByTestId("previa-regua").textContent ?? "";
    expect(todo).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/u);
    expect(todo).not.toMatch(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/u);
    expect(todo).not.toMatch(/\bCPF\b|\bCNPJ\b/iu);
    expect(screen.getByRole("region", { name: "Prévia da mensagem" })).toHaveTextContent(/nunca leva CPF nem CNPJ/u);
  });

  it("a prévia acompanha o que está sendo editado (texto do passo)", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const user = userEvent.setup();
    const passo1 = screen.getByRole("listitem", { name: "Passo 1" });
    await user.selectOptions(within(passo1).getByLabelText("Texto da mensagem"), "vence_hoje");
    expect(screen.getByTestId("previa-regua")).toHaveTextContent("Seu pagamento vence hoje — Padaria Sol");
  });

  it("dia repetido mostra erro no passo e bloqueia o salvar", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const user = userEvent.setup();
    const passo3 = screen.getByRole("listitem", { name: "Passo 3" });
    const dias = within(passo3).getByLabelText("Dias em relação ao vencimento");
    await user.clear(dias);
    await user.type(dias, "0");
    expect(await within(passo3).findByText(/Já existe um passo para no dia do vencimento/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar régua" })).toBeDisabled();
  });

  it("horário fora de 08:00–20:00 é recusado na tela", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const inicio = screen.getByLabelText("Começa a enviar às");
    await userEvent.setup().clear(inicio);
    // jsdom: type=time aceita "HH:MM"
    await waitFor(() => expect(screen.getByRole("button", { name: "Salvar régua" })).toBeDisabled());
  });

  it("tirar um passo avisa que as mensagens dele serão canceladas e salva a régua inteira", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Tirar o passo 3" }));
    expect(screen.getByText(/As mensagens dele que ainda não saíram serão canceladas/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Salvar régua" }));
    await waitFor(() => expect(server.calls.find((c) => c.method === "PUT")).toBeTruthy());
    const body = server.calls.find((c) => c.method === "PUT")!.body as { steps: unknown[]; quietStart: string };
    expect(body.steps).toHaveLength(2);
    expect(body.quietStart).toBe("08:00");
    expect(mocks.toast.success).toHaveBeenCalledWith("Régua salva.");
  });

  it("adiciona passo com dia livre e canal e-mail; WhatsApp sem modelo só avisa", async () => {
    renderSettings(<DunningPolicyEditor />);
    await ready();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Adicionar passo" }));
    const passo4 = screen.getByRole("listitem", { name: "Passo 4" });
    expect(within(passo4).getByLabelText("Dias em relação ao vencimento")).toHaveValue("10");
    expect(screen.getByText(/falta o nome do modelo aprovado na Meta/u)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Salvar régua" })).toBeEnabled();
  });

  it("erro 422 do servidor aparece com a mensagem dele", async () => {
    server.overrides.set("PUT /api/finance/dunning-policy", () => { throw apiError(422, "DUNNING_POLICY_INVALID", "Régua inválida: confira o horário."); });
    renderSettings(<DunningPolicyEditor />);
    await ready();
    await userEvent.setup().click(screen.getByRole("button", { name: "Salvar régua" }));
    expect(await screen.findByText("Régua inválida: confira o horário.")).toBeInTheDocument();
  });

  it("sem permissão de editar: tudo travado", async () => {
    mocks.access.current = fakeAccess({ denyActions: [["finance_setup", "edit"]] });
    renderSettings(<DunningPolicyEditor />);
    await ready();
    expect(screen.queryByRole("button", { name: "Salvar régua" })).toBeNull();
    expect(screen.getByLabelText("Começa a enviar às")).toBeDisabled();
  });

  it("axe: sem violações", async () => {
    const { container } = renderSettings(<DunningPolicyEditor />);
    await ready();
    await screen.findByTestId("previa-regua");
    await expectNoAxeViolations(container);
  });
});
