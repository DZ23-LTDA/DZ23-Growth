import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { EstablishmentsSection } from "./EstablishmentsSection";
import { bindSettingsApi, makeEstablishment, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const creates = () => fake.writes.filter((write) => write.method === "POST" && write.path === "/api/establishments");
const patches = () => fake.writes.filter((write) => write.method === "PATCH");

function renderSection() {
  return renderFiscal(<EstablishmentsSection />, "/dashboard/configuracoes/fiscal");
}

async function fillCommon(dialog: HTMLElement, user: ReturnType<typeof userEvent.setup>, overrides: { name?: string; cnpj?: string } = {}) {
  await user.type(within(dialog).getByLabelText("Nome do estabelecimento"), overrides.name ?? "Filial Centro");
  await user.type(within(dialog).getByLabelText("CNPJ"), overrides.cnpj ?? "11.222.333/0002-62");
  await user.type(within(dialog).getByLabelText("Inscrição estadual (ou ISENTO)"), "987654321");
  await user.selectOptions(within(dialog).getByLabelText("UF"), "SP");
  await user.type(within(dialog).getByLabelText("Município (código IBGE, 7 dígitos)"), "3550308");
  await user.type(within(dialog).getByLabelText("Rua"), "Rua das Palmeiras");
  await user.type(within(dialog).getByLabelText("Número"), "55");
  await user.type(within(dialog).getByLabelText("Bairro"), "Centro");
  await user.type(within(dialog).getByLabelText("CEP"), "01001-000");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("EstablishmentsSection — matriz e filiais (F4-I5)", () => {
  it("lista cada estabelecimento com CNPJ, inscrição e se o cadastro está completo", async () => {
    renderSection();
    const section = await screen.findByRole("region", { name: "Estabelecimentos" });
    const list = await within(section).findByRole("list", { name: "Estabelecimentos da empresa" });
    const item = within(list).getByRole("listitem");
    expect(item).toHaveTextContent("Matriz");
    expect(item).toHaveTextContent("11.222.333/0001-81");
    expect(item).toHaveTextContent("IE 123456789 (SP)");
    expect(item).toHaveTextContent("Cadastro completo para emitir");
  });

  it("diz em palavras o que falta no cadastro", async () => {
    fake.establishments = [makeEstablishment({ missingFiscalData: ["postalCode", "cityIbge"] })];
    renderSection();
    expect(await screen.findByText("Falta informar: CEP e município (IBGE).")).toBeInTheDocument();
  });

  it("sem estabelecimento: explica o primeiro passo e a primeira unidade é a matriz", async () => {
    const user = userEvent.setup();
    fake.establishments = [];
    renderSection();
    expect(await screen.findByText(/Nenhum estabelecimento cadastrado/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cadastrar estabelecimento" }));
    const dialog = await screen.findByRole("dialog", { name: "Cadastrar estabelecimento" });
    const head = within(dialog).getByRole("checkbox", { name: "É a matriz da empresa" });
    expect(head).toBeChecked();
    expect(head).toBeDisabled();
  });

  it("cadastra uma filial: CNPJ só com dígitos, inscrição, endereço e a chave de idempotência", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Cadastrar estabelecimento" }));
    const dialog = await screen.findByRole("dialog", { name: "Cadastrar estabelecimento" });
    expect(within(dialog).getByRole("checkbox", { name: "É a matriz da empresa" })).not.toBeChecked();
    await fillCommon(dialog, user);
    await user.click(within(dialog).getByRole("button", { name: "Salvar estabelecimento" }));
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(creates()[0]!.body).toMatchObject({
      name: "Filial Centro",
      cnpj: "11222333000262",
      isHeadOffice: false,
      stateRegistration: "987654321",
      stateRegistrationUf: "SP",
      municipalRegistration: null,
      cityIbge: "3550308",
      uf: "SP",
      address: { street: "Rua das Palmeiras", number: "55", district: "Centro", postalCode: "01001000" },
    });
    expect((creates()[0]!.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText("Filial Centro")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("campos obrigatórios e formatos são conferidos antes de chamar o servidor", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Cadastrar estabelecimento" }));
    const dialog = await screen.findByRole("dialog", { name: "Cadastrar estabelecimento" });
    await user.click(within(dialog).getByRole("button", { name: "Salvar estabelecimento" }));
    expect(await within(dialog).findByText("Informe o nome do estabelecimento.")).toBeInTheDocument();
    expect(within(dialog).getByText("O CNPJ tem 14 dígitos.")).toBeInTheDocument();
    expect(within(dialog).getByText("Escolha a UF.")).toBeInTheDocument();
    expect(within(dialog).getByText("O município tem 7 dígitos (código IBGE).")).toBeInTheDocument();
    expect(within(dialog).getByText("O CEP tem 8 dígitos.")).toBeInTheDocument();
    expect(creates()).toHaveLength(0);
  });

  it("recusa do servidor (CNPJ repetido) aparece como veio e a janela fica aberta", async () => {
    const user = userEvent.setup();
    fake.forced.set("POST /api/establishments", () => {
      throw apiError(409, "ESTABLISHMENT_CNPJ_DUPLICATE", "Já existe um estabelecimento com este CNPJ.");
    });
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Cadastrar estabelecimento" }));
    const dialog = await screen.findByRole("dialog", { name: "Cadastrar estabelecimento" });
    await fillCommon(dialog, user);
    await user.click(within(dialog).getByRole("button", { name: "Salvar estabelecimento" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Já existe um estabelecimento com este CNPJ.");
  });

  it("edita: manda só o que mudou (o CNPJ igual não vai)", async () => {
    const user = userEvent.setup();
    fake.establishments = [makeEstablishment({ missingFiscalData: ["postalCode"], address: null })];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Editar Matriz" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar Matriz" });
    await user.type(within(dialog).getByLabelText("Rua"), "Rua das Flores");
    await user.type(within(dialog).getByLabelText("Número"), "100");
    await user.type(within(dialog).getByLabelText("Bairro"), "Centro");
    await user.type(within(dialog).getByLabelText("CEP"), "01001000");
    await user.click(within(dialog).getByRole("button", { name: "Salvar estabelecimento" }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    const body = patches()[0]!.body;
    expect(body).toMatchObject({ address: { street: "Rua das Flores", number: "100", district: "Centro", postalCode: "01001000" } });
    expect(body).not.toHaveProperty("cnpj");
    expect(body).not.toHaveProperty("name");
    expect(await screen.findByText("Cadastro completo para emitir")).toBeInTheDocument();
  });

  it("sem permissão de editar: só a lista", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    expect(await screen.findByRole("list", { name: "Estabelecimentos da empresa" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cadastrar estabelecimento" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Editar Matriz" })).toBeNull();
  });

  it("erro ao ler: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/establishments", () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("list", { name: "Estabelecimentos da empresa" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (lista e janela)", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("list", { name: "Estabelecimentos da empresa" });
    await expectNoAxeViolations(document.body);
    await user.click(screen.getByRole("button", { name: "Cadastrar estabelecimento" }));
    await screen.findByRole("dialog", { name: "Cadastrar estabelecimento" });
    await expectNoAxeViolations(document.body);
  });
});
