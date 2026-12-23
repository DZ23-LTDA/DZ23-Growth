import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { restoreViewport, setViewport } from "@/features/catalog/test-utils";
import { api } from "@/lib/api";
import { fakeAccess } from "@/test/access";
import { expectNoAxeViolations } from "@/test/axe";

import { apiError, newFake, renderSettings, settingsRoutes, wireApi, type FakeSettingsServer } from "./test-utils";
import { WhatsappConsentPanel } from "./WhatsappConsentPanel";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { current: null as unknown } }));
vi.mock("@/features/access/useAccess", () => ({ useAccess: () => mocks.access.current }));

/* F7 JUNCAO-W2 (R-F7-48): a contagem dos 30 dias, quantos clientes estão sem autorização e o que fazer. Tudo vem pronto do servidor. */
const CONSENT = "GET /api/finance/dunning/whatsapp-consent";
const MANUAL = "GET /api/finance/dunning/manual-collection";
const template = { name: "cobranca_v1", language: "pt_BR", approved: true };
const transition = { mode: "transicao" as const, deadline: "2027-01-21", daysLeft: 12, customers: 20, withoutConsent: 8, template };
const maria = { partyId: "p1", partyName: "Maria SINTETICA", openCents: 123_456, oldestDueDate: "2026-12-05", installments: [{ installmentId: "i1", dueDate: "2026-12-05", openCents: 123_456 }] };

let server: FakeSettingsServer;
beforeEach(() => {
  server = newFake();
  wireApi(api, settingsRoutes(server));
  mocks.access.current = fakeAccess();
});
afterEach(() => restoreViewport());

const panel = () => screen.findByRole("region", { name: "Autorização para cobrar por WhatsApp" });

describe("Régua de cobrança: autorização na cobrança por WhatsApp (F7)", () => {
  it.each([1280, 390])("no prazo, em %i px: dias que faltam, data, contagem e o que fazer, sem violação de acessibilidade", async (width) => {
    setViewport(width);
    server.consent = transition;
    const { container } = renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Faltam 12 dias")).toBeInTheDocument();
    expect(area).toHaveTextContent("Em 21/01/2027 a autorização do cliente passa a ser exigida.");
    expect(area).toHaveTextContent("8 de 20 clientes com parcela em aberto estão sem autorização registrada.");
    const steps = within(within(area).getByRole("list", { name: "O que fazer" })).getAllByRole("listitem").map((item) => item.textContent);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatch(/Registre a autorização de quem já concordou/u);
    expect(steps[1]).toMatch(/Quem ficar sem autorização até 21\/01\/2027 deixa de receber por WhatsApp e vai para “cobrar à mão”/u);
    await expectNoAxeViolations(container);
  });

  it("falta 1 dia e 1 cliente: singular", async () => {
    server.consent = { ...transition, daysLeft: 1, customers: 1, withoutConsent: 1 };
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Falta 1 dia")).toBeInTheDocument();
    expect(area).toHaveTextContent("1 de 1 cliente com parcela em aberto está sem autorização registrada.");
  });

  it("modelo que não está aprovado entra no que fazer; sem modelo, diz que o WhatsApp está desligado", async () => {
    server.consent = { ...transition, template: { ...template, approved: false } };
    const first = renderSettings(<WhatsappConsentPanel />);
    expect(await within(await panel()).findByText(/O modelo “cobranca_v1” não aparece como aprovado pela Meta/u)).toBeInTheDocument();
    first.unmount();
    server.consent = { ...transition, template: null };
    renderSettings(<WhatsappConsentPanel />);
    expect(await within(await panel()).findByText(/A cobrança por WhatsApp está desligada/u)).toBeInTheDocument();
  });

  it("prazo vencido ou empresa nova: sem contagem de dias, e quem cobrar à mão com valor e vencimento", async () => {
    server.consent = { ...transition, mode: "exigida", deadline: null, daysLeft: null };
    server.manual = { count: 1, items: [maria] };
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Autorização exigida")).toBeInTheDocument();
    expect(area).not.toHaveTextContent(/Falta/u);
    const list = await within(area).findByRole("list", { name: "Cobrar à mão" });
    expect(list).toHaveTextContent("Maria SINTETICA");
    expect(list.textContent?.replace(/\u00a0/gu, " ")).toContain("R$ 1.234,56");
    expect(list).toHaveTextContent("05/12/2026");
  });

  it("lista longa de cobrar à mão: 10 primeiros e o botão que mostra todos", async () => {
    server.consent = { ...transition, mode: "exigida", deadline: null, daysLeft: null };
    server.manual = { count: 12, items: Array.from({ length: 12 }, (_, index) => ({ ...maria, partyId: `p${index}`, partyName: `Cliente ${index + 1}` })) };
    renderSettings(<WhatsappConsentPanel />);
    const list = await screen.findByRole("list", { name: "Cobrar à mão" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(10);
    await userEvent.setup().click(screen.getByRole("button", { name: "Mostrar os 12" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(12);
  });

  it("todos autorizados: diz que não há nada a fazer", async () => {
    server.consent = { ...transition, withoutConsent: 0 };
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Os 20 clientes com parcela em aberto têm autorização registrada.")).toBeInTheDocument();
    expect(within(area).queryByRole("list", { name: "O que fazer" })).toBeNull();
  });

  it("vazio: ninguém com parcela em aberto, e o prazo continua à vista", async () => {
    server.consent = { ...transition, customers: 0, withoutConsent: 0 };
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Nenhum cliente para autorizar agora")).toBeInTheDocument();
    expect(within(area).getByText("Faltam 12 dias")).toBeInTheDocument();
  });

  it("erro na leitura: nunca vira zero, e tentar de novo resolve", async () => {
    server.overrides.set(CONSENT, () => { throw apiError(500, "INTERNAL", "Falhou."); });
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    const retry = await within(area).findByRole("button", { name: "Tentar de novo" });
    expect(area).not.toHaveTextContent(/cliente(s)? com parcela|Nenhum cliente/u);
    server.overrides.delete(CONSENT);
    server.consent = transition;
    await userEvent.setup().click(retry);
    expect(await within(area).findByText("Faltam 12 dias")).toBeInTheDocument();
  });

  it("erro só na lista de cobrar à mão: avisa ali e mantém a contagem", async () => {
    server.consent = transition;
    server.overrides.set(MANUAL, () => { throw apiError(500, "INTERNAL", "Falhou."); });
    renderSettings(<WhatsappConsentPanel />);
    const area = await panel();
    expect(await within(area).findByText("Não foi possível ler a lista de cobrar à mão.")).toBeInTheDocument();
    expect(within(area).getByText("Faltam 12 dias")).toBeInTheDocument();
    server.overrides.delete(MANUAL);
    await userEvent.setup().click(within(area).getByRole("button", { name: "Tentar de novo" }));
    await waitFor(() => expect(within(area).getByText("Ninguém para cobrar à mão agora.")).toBeInTheDocument());
  });

  it("quem não vê cobranças não pede nem vê a lista de clientes", async () => {
    mocks.access.current = fakeAccess({ deny: ["charges"] });
    server.consent = transition;
    renderSettings(<WhatsappConsentPanel />);
    await within(await panel()).findByText("Faltam 12 dias");
    expect(screen.queryByText(/Cobrar à mão$/u)).toBeNull();
    expect(server.calls.map((call) => call.path)).toEqual(["/api/finance/dunning/whatsapp-consent"]);
  });
});