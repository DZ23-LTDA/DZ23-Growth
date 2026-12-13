import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { CompanyTaxRulesSection } from "./CompanyTaxRulesSection";
import { RULE_ID, bindSettingsApi, makePendingSourceRule, makeTaxRule, makeValidatedTaxRule, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0] & { get: { mock: { calls: unknown[][] } } };
let fake: FakeSettings;

const validations = () => fake.writes.filter((write) => /\/validate$/u.test(write.path));

function renderSection() {
  return renderFiscal(<CompanyTaxRulesSection />, "/dashboard/configuracoes/fiscal");
}

const section = () => screen.findByRole("region", { name: "Regras tributárias da empresa" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake({ taxRules: { companyRules: [makeTaxRule(), makeValidatedTaxRule()], pendingSource: [makePendingSourceRule()] } });
  bindSettingsApi(mockedApi, fake);
});

describe("CompanyTaxRulesSection — regras tributárias da empresa (F4-H2 TELAS, item 3)", () => {
  it("lista cada regra com a fonte, a origem, a explicação do servidor e quem validou; avisa que regra não validada impede a emissão automática", async () => {
    renderSection();
    const area = await section();
    expect(within(area).getByText(/regra da empresa que o contador ainda não validou impede a emissão automática/iu)).toBeInTheDocument();
    const list = await within(area).findByRole("list", { name: "Regras configuradas pela empresa" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("ISS");
    expect(items[0]).toHaveTextContent("EXPLICACAO DO SERVIDOR: configuração da empresa ainda não validada pelo contador.");
    expect(items[0]).toHaveTextContent("Configuração da empresa");
    expect(items[0]).toHaveTextContent("Aguardando validação do contador");
    expect(items[0]).toHaveTextContent("3%");
    expect(items[0]).toHaveTextContent("A partir de 01/01/2026");
    expect(within(items[0]!).getByRole("link", { name: /Ver a fonte/u })).toHaveAttribute("href", "https://empresa.exemplo/regra");
    expect(items[1]).toHaveTextContent("ICMS");
    expect(items[1]).toHaveTextContent("Validada por contador-1");
    expect(items[1]).not.toHaveTextContent("Aguardando validação do contador");
  });

  it("quem validou aparece pelo NOME (lista de pessoas da empresa), também na explicação do servidor; sem a lista, o identificador", async () => {
    fake.members = [{ id: "contador-1", name: "Carla Contadora" }];
    renderSection();
    const area = await section();
    const list = await within(area).findByRole("list", { name: "Regras configuradas pela empresa" });
    const second = within(list).getAllByRole("listitem")[1]!;
    await waitFor(() => expect(second).toHaveTextContent("Validada por Carla Contadora"));
    expect(second).toHaveTextContent("EXPLICACAO DO SERVIDOR: validada pelo contador (Carla Contadora).");
    expect(second).not.toHaveTextContent("contador-1");
  });

  it("quem validou: usa validatedByName do servidor (também na explicação) e não pede a lista de pessoas", async () => {
    fake.taxRules = { companyRules: [makeTaxRule(), makeValidatedTaxRule({ validatedByName: "Carla Do Servidor" })], pendingSource: [] };
    fake.members = [{ id: "contador-1", name: "Nome Da Lista Que Nao Vale" }];
    renderSection();
    const area = await section();
    const list = await within(area).findByRole("list", { name: "Regras configuradas pela empresa" });
    const second = within(list).getAllByRole("listitem")[1]!;
    expect(second).toHaveTextContent("Validada por Carla Do Servidor");
    expect(second).toHaveTextContent("EXPLICACAO DO SERVIDOR: validada pelo contador (Carla Do Servidor).");
    expect(second).not.toHaveTextContent("contador-1");
    expect(second).not.toHaveTextContent("Nome Da Lista");
    expect(mockedApi.get.mock.calls.filter((entry) => entry[0] === "/api/users")).toHaveLength(0);
  });
  it("sem acesso à lista de pessoas: o identificador de quem validou continua visível, discreto", async () => {
    fake.members = null;
    renderSection();
    const area = await section();
    const list = await within(area).findByRole("list", { name: "Regras configuradas pela empresa" });
    const second = within(list).getAllByRole("listitem")[1]!;
    expect(await within(second).findByText("contador-1", { selector: "span[title]" })).toHaveAttribute("title", "O nome não está disponível para o seu perfil de acesso.");
    expect(second).toHaveTextContent("Validada por contador-1");
  });
  it("as regras sem fonte oficial aparecem à parte, com a explicação do servidor", async () => {
    renderSection();
    const area = await section();
    const block = await within(area).findByRole("region", { name: "Sem fonte oficial ainda" });
    expect(within(block).getByText(/EXPLICACAO DO SERVIDOR: aguardando ato oficial/u)).toBeInTheDocument();
    expect(within(block).queryByRole("button", { name: /Validar/u })).toBeNull();
    // Não se mistura com a lista das regras da empresa.
    const own = within(area).getByRole("list", { name: "Regras configuradas pela empresa" });
    expect(within(own).queryByText(/aguardando ato oficial/u)).toBeNull();
  });

  it("Validar: pede confirmação, manda a versão que a pessoa viu e atualiza a lista", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: /Validar a regra de ISS/u }));
    const dialog = await screen.findByRole("dialog", { name: "Validar a regra de ISS?" });
    expect(validations()).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Validar a regra" }));
    await waitFor(() => expect(validations()).toHaveLength(1));
    expect(validations()[0]).toMatchObject({ path: `/api/fiscal/v2/tax-rules/${RULE_ID}/validate`, body: { expectedVersion: 3 } });
    expect(await screen.findByText("Regra validada.")).toBeInTheDocument();
    const list = await screen.findByRole("list", { name: "Regras configuradas pela empresa" });
    await waitFor(() => expect(within(list).queryByText("Aguardando validação do contador")).toBeNull());
    expect(screen.queryByRole("button", { name: /Validar a regra de ISS/u })).toBeNull();
  });

  it("só tem Validar quem aguarda validação; regra já validada não tem o botão", async () => {
    renderSection();
    await screen.findByRole("list", { name: "Regras configuradas pela empresa" });
    expect(screen.getAllByRole("button", { name: /^Validar a regra de/u })).toHaveLength(1);
  });

  it("outra pessoa mudou a regra (TAX_RULE_VERSION_CONFLICT): recarrega a lista e avisa", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/tax-rules/${RULE_ID}/validate`, () => {
      fake.taxRules = { ...fake.taxRules, companyRules: [makeTaxRule({ version: 4, explanation: "EXPLICACAO DO SERVIDOR: versão nova." }), makeValidatedTaxRule()] };
      throw apiError(409, "TAX_RULE_VERSION_CONFLICT", "A regra mudou enquanto você validava. Atualize a lista.");
    });
    renderSection();
    await user.click(await screen.findByRole("button", { name: /Validar a regra de ISS/u }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Validar a regra" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A regra mudou enquanto você validava.");
    expect(alert).toHaveTextContent(/A lista foi recarregada/u);
    expect(await screen.findByText("EXPLICACAO DO SERVIDOR: versão nova.")).toBeInTheDocument();
    expect(screen.queryByText("Regra validada.")).toBeNull();
    // A nova tentativa leva a versão nova.
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: /Validar a regra de ISS/u }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Validar a regra" }));
    await waitFor(() => expect(validations()).toHaveLength(2));
    expect(validations()[1]?.body).toEqual({ expectedVersion: 4 });
  });

  it("regra recusada pelo servidor (TAX_RULE_INVALID): mostra o motivo no diálogo e não diz que validou", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/tax-rules/${RULE_ID}/validate`, () => { throw apiError(422, "TAX_RULE_INVALID", "Regra oficial já tem o ato como fonte; não precisa de validação."); });
    renderSection();
    await user.click(await screen.findByRole("button", { name: /Validar a regra de ISS/u }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Validar a regra" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("não precisa de validação");
    expect(screen.queryByText("Regra validada.")).toBeNull();
  });

  it("clique duplo em confirmar manda uma só validação", async () => {
    const user = userEvent.setup();
    let release: (value: unknown) => void = () => undefined;
    fake.forced.set(`POST /api/fiscal/v2/tax-rules/${RULE_ID}/validate`, () => new Promise((resolve) => { release = resolve; }));
    renderSection();
    await user.click(await screen.findByRole("button", { name: /Validar a regra de ISS/u }));
    await user.dblClick(within(await screen.findByRole("dialog")).getByRole("button", { name: "Validar a regra" }));
    expect(validations()).toHaveLength(1);
    release({ success: true, data: { rule: makeValidatedTaxRule({ id: RULE_ID, version: 4 }) } });
    expect(await screen.findByText("Regra validada.")).toBeInTheDocument();
  });

  it("quem não edita as configurações fiscais vê as regras e a fonte, mas não o botão Validar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"], ["fiscal_setup", "approve"]] };
    renderSection();
    const area = await section();
    await within(area).findByRole("list", { name: "Regras configuradas pela empresa" });
    expect(within(area).queryByRole("button", { name: /Validar/u })).toBeNull();
    expect(within(area).getByText(/Só quem pode editar as configurações fiscais \(o contador\) valida as regras/u)).toBeInTheDocument();
  });

  it("sem regra da empresa: diz que não há; sem regra pendente: diz que não há", async () => {
    fake.taxRules = { companyRules: [], pendingSource: [] };
    renderSection();
    expect(await screen.findByText("A empresa ainda não configurou regras tributárias próprias.")).toBeInTheDocument();
    expect(screen.getByText("Nenhuma regra aguardando ato oficial.")).toBeInTheDocument();
  });

  it("erro ao ler: causa do servidor e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/fiscal/v2/tax-rules", () => { throw apiError(500, "INTERNAL", "Erro interno do servidor."); });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("list", { name: "Regras configuradas pela empresa" })).toBeInTheDocument();
  });

  it("sem permissão para ver (403): explica", async () => {
    fake.forced.set("GET /api/fiscal/v2/tax-rules", () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderSection();
    expect(await screen.findByText("Sem permissão para ver esta parte")).toBeInTheDocument();
  });

  it("carregando: mostra o estado de carregamento", async () => {
    fake.forced.set("GET /api/fiscal/v2/tax-rules", () => new Promise(() => undefined));
    renderSection();
    expect(await screen.findByText("Carregando as regras tributárias…")).toBeInTheDocument();
  });

  it("sem violações de acessibilidade: lista, diálogo e 390 px", async () => {
    const user = userEvent.setup();
    const view = renderSection();
    await screen.findByRole("list", { name: "Regras configuradas pela empresa" });
    await expectNoAxeViolations(view.container);
    setViewport(390);
    await expectNoAxeViolations(view.container);
    await user.click(screen.getByRole("button", { name: /Validar a regra de ISS/u }));
    await screen.findByRole("dialog");
    await expectNoAxeViolations(document.body);
  });
});
