import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { expectNoAxeViolations } from "@/test/axe";
import { fakeServer, type FakeReply } from "@/test/fake-account-server";

import { TeamSecondFactorSection } from "./TeamSecondFactorSection";

vi.mock("@/contexts/company-zone", () => ({ useCompanyZone: () => "America/Sao_Paulo" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const POLICY = "/api/access/second-factor-policy";
const REQUESTS = "/api/access/second-factor-requests";
const PEOPLE = "/api/access/second-factor-people";
const pending = (people: object[] = [], patch: object = {}): FakeReply => ({ data: { enforced: true, canSendEmail: true, people, ...patch } });
const invited = { userId: "u2", name: "Bia", email: "bia@example.com", emailProven: false, dueAt: "2020-01-02T12:00:00.000Z" };
const request = { id: "p1", userId: "u1", name: "Ana", email: "ana@example.com", phone: "", emailVerified: true, origin: "password_reset", createdAt: "2026-12-30T12:00:00.000Z", waitUntil: "2027-01-02T12:00:00.000Z" };

function show(routes: Record<string, FakeReply | FakeReply[]>) {
  const server = fakeServer({ [`GET ${PEOPLE}`]: pending(), ...routes });
  const view = render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TeamSecondFactorSection companyId="e1" /></QueryClientProvider>);
  return { server, ...view };
}

describe("proteção das contas da equipe", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("pede de todos e diz que dono e administrador não têm dispensa", async () => {
    const { server, container } = show({ [`GET ${POLICY}`]: { data: { requiredForAll: false } }, [`PUT ${POLICY}`]: { data: { requiredForAll: true } }, [`GET ${REQUESTS}`]: { data: [] } });
    const option = await screen.findByRole("switch", { name: "Pedir também de todas as outras pessoas da empresa" });
    expect(container).toHaveTextContent(/Isso não pode ser desligado/u);
    await expectNoAxeViolations(container);
    await userEvent.setup().click(option);
    expect(await screen.findByRole("status")).toHaveTextContent(/7 dias para ativar, uma vez só: quem já teve esse prazo ativa na próxima entrada/u);
    expect(option).toBeChecked();
    expect(server.sent(`PUT ${POLICY}`)[0]!.body).toEqual({ requiredForAll: true });
  });

  it("se não salvar, a opção não muda e a tela diz", async () => {
    show({ [`GET ${POLICY}`]: { data: { requiredForAll: false } }, [`PUT ${POLICY}`]: { status: 500, code: "X" }, [`GET ${REQUESTS}`]: { data: [] } });
    const option = await screen.findByRole("switch");
    await userEvent.setup().click(option);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Nada mudou/u);
    expect(option).not.toBeChecked();
  });

  it("mostra quem falta ativar e reenvia a comprovação para o e-mail da própria pessoa", async () => {
    const send = `POST ${PEOPLE}/u2/email-proof`;
    const ana = { ...invited, userId: "u1", name: "Ana", emailProven: true, dueAt: null };
    const { server, container } = show({
      [`GET ${POLICY}`]: { data: { requiredForAll: false } }, [`GET ${REQUESTS}`]: { data: [] }, [`GET ${PEOPLE}`]: pending([invited, ana]),
      [send]: [{ status: 503, code: "X" }, { data: { requested: true } }],
    });
    const list = await screen.findByRole("list", { name: "Quem ainda não protegeu a conta" });
    expect(list).toHaveTextContent(/O prazo acabou em 02\/01\/2020.*Antes, falta comprovar o e-mail/u);
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    await expectNoAxeViolations(container);
    const user = userEvent.setup();
    const button = screen.getByRole("button", { name: "Reenviar comprovação do e-mail de Bia" });
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Não foi possível enviar/u);
    await user.click(button);
    expect(await screen.findByText(/só Bia pode usar/u)).toBeInTheDocument();
    expect(server.sent(send)).toHaveLength(2);
  });

  it("sem envio de e-mail, não promete o que não sai", async () => {
    const { container } = show({
      [`GET ${POLICY}`]: { data: { requiredForAll: false } }, [`GET ${REQUESTS}`]: { data: [] }, [`GET ${PEOPLE}`]: pending([invited], { enforced: false, canSendEmail: false }),
    });
    const list = await screen.findByRole("list", { name: "Quem ainda não protegeu a conta" });
    expect(list).toHaveTextContent(/é só uma recomendação/u);
    expect(within(list).queryByRole("button")).toBeNull();
    expect(container).toHaveTextContent(/envio de e-mail não está funcionando/u);
  });

  it("o dono libera quem perdeu o aparelho dizendo como conferiu", async () => {
    const { server, container } = show({ [`GET ${POLICY}`]: { data: { requiredForAll: false } }, [`GET ${REQUESTS}`]: [{ data: [request] }, { data: [] }], [`POST ${REQUESTS}/p1/resolve`]: { data: { resolved: true } } });
    const user = userEvent.setup();
    expect(await screen.findByText("Ana")).toBeInTheDocument();
    expect(container).toHaveTextContent(/A própria pessoa pode concluir depois de 02\/01\/2027/u);
    expect(container).not.toHaveTextContent("Empresa:");
    await user.click(screen.getByRole("button", { name: "Desligar verificação" }));
    const form = within(await screen.findByRole("dialog"));
    expect(form.getByRole("button", { name: "Desligar verificação" })).toBeDisabled();
    await user.click(form.getByRole("radio", { name: "Falei com a pessoa pessoalmente" }));
    await user.type(form.getByLabelText("Motivo"), "Perdeu o celular ontem");
    await user.click(form.getByRole("button", { name: "Desligar verificação" }));
    await vi.waitFor(() => expect(server.sent(`POST ${REQUESTS}/p1/resolve`)[0]?.body).toEqual({ decision: "release", reason: "Perdeu o celular ontem", identityCheck: "in_person" }));
  });
});
