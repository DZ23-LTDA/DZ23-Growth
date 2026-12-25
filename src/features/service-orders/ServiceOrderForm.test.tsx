import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiError, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ServiceOrderForm } from "./ServiceOrderForm";
import {
  CATALOG_PART_ID, CATALOG_SERVICE_ID, CUSTOMER_ID, ORDER_ID, TECHNICIAN_2, installFake, makeItem, makeOrder, newFake, renderOs, type FakeServiceOrders, type OsApiMock,
} from "./test-utils";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions, ownOnly: false } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return {
    useAccess: () => {
      const base = fakeAccess(mocks.access.options);
      if (!mocks.access.ownOnly) return base;
      // Perfil "só os seus" (técnico): o servidor manda o acesso efetivo com `ownOnly` na OS.
      return {
        ...base,
        access: {
          profileId: "p-tecnico", profileName: "Técnico", isOwner: false,
          grants: [{ resource: "service_orders", actions: ["view", "create", "edit"], ownOnly: true }],
          scopes: { bankAccountIds: "all", costCenterIds: "all" },
        },
      };
    },
  };
});

const mockedApi = api as unknown as OsApiMock;
let fake: FakeServiceOrders;
const onSaved = vi.fn();
const onOpenChange = vi.fn();

function renderNew() {
  return renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} />);
}

const opens = () => fake.bodies.filter((call) => call.method === "POST" && call.path === "/api/service-orders");

async function pickCustomer(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Cliente"), "Maria");
  await user.click(await screen.findByRole("button", { name: /Maria Souza/u }));
}

async function pickService(user: ReturnType<typeof userEvent.setup>, label = "Serviço do catálogo") {
  await user.type(screen.getByLabelText(label), "Troca");
  await user.click(await screen.findByRole("button", { name: /Troca de tela/u }));
}

beforeEach(() => {
  vi.clearAllMocks();
  setViewport(1280);
  mocks.access.options = {};
  mocks.access.ownOnly = false;
  fake = newFake();
  installFake(mockedApi, fake);
});

describe("ServiceOrderForm — abrir e editar a OS (F5-E5)", () => {
  it("serviço exige escolher o serviço no catálogo antes de salvar", async () => {
    const user = userEvent.setup();
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.click(screen.getByRole("button", { name: "Adicionar item" }));
    await user.type(screen.getByLabelText("Valor unitário"), "150,00");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(await screen.findByText("Escolha o serviço no catálogo: a venda e a nota precisam dele.")).toBeInTheDocument();
    expect(opens()).toHaveLength(0);

    await pickService(user);
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    await waitFor(() => expect(opens()).toHaveLength(1));
    const sent = opens()[0]!.body as { customerPartyId: string; reportedIssue: string; idempotencyKey: string; items: Array<Record<string, unknown>> };
    expect(sent.customerPartyId).toBe(CUSTOMER_ID);
    expect(sent.reportedIssue).toBe("Tela não acende");
    expect(sent.items).toHaveLength(1);
    expect(sent.items[0]).toMatchObject({ kind: "servico", productId: CATALOG_SERVICE_ID, qtyMilli: 1000, unitPriceCents: 15000 });
    expect(sent.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("a peça pode vir do catálogo e a quantidade usa a vírgula decimal", async () => {
    const user = userEvent.setup();
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.click(screen.getByRole("button", { name: "Adicionar item" }));
    await user.selectOptions(screen.getByLabelText("Tipo do item"), "peca");
    await user.type(screen.getByLabelText("Peça do catálogo"), "Cabo");
    await user.click(await screen.findByRole("button", { name: /Cabo flat 14 pol\./u }));
    const quantity = screen.getByLabelText("Quantidade");
    await user.clear(quantity);
    await user.type(quantity, "2,5");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    await waitFor(() => expect(opens()).toHaveLength(1));
    const sent = opens()[0]!.body as { items: Array<Record<string, unknown>> };
    expect(sent.items[0]).toMatchObject({ kind: "peca", productId: CATALOG_PART_ID, qtyMilli: 2500, unitPriceCents: 5000 });
  });

  it("sem cliente ou sem o problema relatado, mostra o que falta e não envia", async () => {
    const user = userEvent.setup();
    renderNew();
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(await screen.findByText("Escolha o cliente.")).toBeInTheDocument();
    expect(screen.getByText("Conte o problema relatado pelo cliente.")).toBeInTheDocument();
    expect(opens()).toHaveLength(0);
  });

  it("perfil sem clientes e sem produtos: a falta aparece junto do motivo e nada é enviado", async () => {
    mocks.access.options = { deny: ["customers", "products"] };
    const user = userEvent.setup();
    renderNew();
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.click(screen.getByRole("button", { name: "Adicionar item" }));
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(screen.getByRole("group", { name: "Cliente" })).toHaveAccessibleDescription("Escolha o cliente.");
    expect(screen.getByRole("group", { name: "Serviço do catálogo" })).toHaveAccessibleDescription("Escolha o serviço no catálogo: a venda e a nota precisam dele.");
    expect(opens()).toHaveLength(0);
  });

  it("mostra o erro do servidor e mantém o que a pessoa digitou", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/service-orders", () => { throw apiError(422, "SERVICE_ORDER_CUSTOMER_NOT_FOUND", "O cliente não é um cadastro ativo desta empresa. Escolha outro cliente."); });
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("O cliente não é um cadastro ativo desta empresa");
    expect(screen.getByLabelText("Problema relatado")).toHaveValue("Tela não acende");
  });

  it("editar manda só o que mudou com a versão e mantém a mão de obra gerada", async () => {
    const user = userEvent.setup();
    const labor = makeItem({ id: "dddddddd-0000-4000-8000-000000000009", kind: "mao_de_obra", productId: CATALOG_SERVICE_ID, description: "Mão de obra", qtyMilli: 1583, unitPriceCents: 12000, totalCents: 19000 });
    const order = makeOrder({ items: [makeItem(), labor], version: 7 });
    fake.orders = [order];
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={order} />);
    expect(await screen.findByRole("dialog", { name: "Editar OS-000001" })).toBeInTheDocument();
    // Total da linha do servidor, sem conta no navegador.
    expect(screen.getByText("R$ 190,00")).toBeInTheDocument();
    const issue = screen.getByLabelText("Problema relatado");
    await user.clear(issue);
    await user.type(issue, "Tela piscando");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(fake.bodies.some((call) => call.method === "PATCH")).toBe(true));
    const sent = fake.bodies.find((call) => call.method === "PATCH")!.body as { expectedVersion: number; reportedIssue: string; items: Array<{ id?: string; kind: string }> };
    expect(sent.expectedVersion).toBe(7);
    expect(sent.reportedIssue).toBe("Tela piscando");
    expect(sent.items.map((item) => item.kind)).toEqual(["servico", "mao_de_obra"]);
    expect(sent.items[1]!.id).toBe("dddddddd-0000-4000-8000-000000000009");
  });

  it("OS fora da edição não abre o formulário de edição", async () => {
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={makeOrder({ status: "concluida" })} />);
    const dialog = await screen.findByRole("dialog", { name: "Editar OS-000001" });
    expect(within(dialog).getByText(/só muda até a execução/u)).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Salvar alterações" })).toBeNull();
  });

  it("versão velha (409) pede para reabrir a OS", async () => {
    const user = userEvent.setup();
    const order = makeOrder();
    fake.forced.set(`PATCH /api/service-orders/${ORDER_ID}`, () => { throw apiError(409, "SERVICE_ORDER_CONCURRENT_UPDATE", "Outra pessoa alterou a OS. Abra de novo e refaça a mudança."); });
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={order} />);
    await user.click(await screen.findByRole("button", { name: "Salvar alterações" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Outra pessoa alterou a OS");
  });

  it("G-16: peça sem produto do catálogo é barrada antes de enviar", async () => {
    const user = userEvent.setup();
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.click(screen.getByRole("button", { name: "Adicionar item" }));
    await user.selectOptions(screen.getByLabelText("Tipo do item"), "peca");
    await user.type(screen.getByLabelText("Descrição"), "Cabo qualquer");
    await user.type(screen.getByLabelText("Valor unitário"), "50,00");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(await screen.findByText("Escolha a peça no catálogo: a baixa de estoque precisa dela.")).toBeInTheDocument();
    expect(opens()).toHaveLength(0);
  });

  it("P-b: escolhe o técnico pelo nome e o corpo leva o id", async () => {
    const user = userEvent.setup();
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    const select = screen.getByLabelText("Técnico");
    expect(await within(select).findByRole("option", { name: "Ana Ribeiro" })).toBeInTheDocument();
    expect(within(select).queryByRole("option", { name: TECHNICIAN_2 })).toBeNull();
    await user.selectOptions(select, "Ana Ribeiro");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    await waitFor(() => expect(opens()).toHaveLength(1));
    expect((opens()[0]!.body as { technicianMemberId: string }).technicianMemberId).toBe(TECHNICIAN_2);
    expect(screen.queryByLabelText("Técnico (código do membro)")).toBeNull();
  });

  it("P-b: 'só os seus' abre a OS com qualquer técnico, mas não troca o técnico na edição", async () => {
    mocks.access.ownOnly = true;
    const created = renderNew();
    expect(screen.getByLabelText("Técnico")).toBeEnabled();
    created.unmount();

    const order = makeOrder();
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={order} />);
    const select = await screen.findByLabelText("Técnico");
    expect(select).toBeDisabled();
    expect(select).toHaveValue(order.technicianMemberId);
    expect(screen.getByText(/Só quem vê todas as ordens de serviço troca o técnico/u)).toBeInTheDocument();
  });

  it("G-19: número de série sem equipamento não é descartado em silêncio", async () => {
    const user = userEvent.setup();
    renderNew();
    await pickCustomer(user);
    await user.type(screen.getByLabelText("Problema relatado"), "Tela não acende");
    await user.type(screen.getByLabelText("Número de série"), "SN-SINTETICO-99");
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    expect(await screen.findByText("Informe o equipamento para guardar o número de série.")).toBeInTheDocument();
    expect(opens()).toHaveLength(0);
  });

  it("G-19: o aviso do problema relatado é anunciado (role=alert)", async () => {
    const user = userEvent.setup();
    renderNew();
    await user.click(screen.getByRole("button", { name: "Abrir OS" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.some((alert) => alert.textContent === "Conte o problema relatado pelo cliente.")).toBe(true);
  });

  it("G-19: editar sem mexer no equipamento não manda o equipamento (comparação por campo, não por JSON)", async () => {
    const user = userEvent.setup();
    // O servidor pode devolver os campos em outra ordem: continua sendo o mesmo equipamento.
    const order = makeOrder({ equipment: { serial: "SN-SINTETICO-01", description: "Notebook Aurora 14" } as { description: string; serial: string | null } });
    fake.orders = [order];
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={order} />);
    const diagnosis = await screen.findByLabelText("Diagnóstico");
    await user.type(diagnosis, " e conector");
    await user.click(screen.getByRole("button", { name: "Salvar alterações" }));
    await waitFor(() => expect(fake.bodies.some((call) => call.method === "PATCH")).toBe(true));
    expect(fake.bodies.find((call) => call.method === "PATCH")!.body).not.toHaveProperty("equipment");
  });

  it("G-19: mudar quantidade de linha salva marca o total como recalculado ao salvar; trocar o tipo limpa descrição e preço", async () => {
    const user = userEvent.setup();
    const order = makeOrder({ items: [makeItem()] });
    renderOs(<ServiceOrderForm open onOpenChange={onOpenChange} onSaved={onSaved} order={order} />);
    expect(await screen.findByText("R$ 150,00")).toBeInTheDocument();
    const quantity = screen.getByLabelText("Quantidade");
    await user.clear(quantity);
    await user.type(quantity, "2");
    expect(screen.queryByText("R$ 150,00")).toBeNull();
    expect(screen.getByText(/recalculado ao salvar/u)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText("Tipo do item"), "peca");
    expect(screen.getByLabelText("Descrição")).toHaveValue("");
    expect(screen.getByLabelText("Valor unitário")).toHaveValue("");
  });

  it("sem violações de acessibilidade em 1280 e em 390 px", async () => {
    const user = userEvent.setup();
    const view = renderNew();
    await user.click(screen.getByRole("button", { name: "Adicionar item" }));
    await expectNoAxeViolations(view.container);
    await expectNoAxeViolations(document.body);
    setViewport(390);
    await expectNoAxeViolations(document.body);
  });
});
