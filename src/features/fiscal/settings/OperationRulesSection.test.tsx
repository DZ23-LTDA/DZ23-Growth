import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { OperationRulesSection } from "./OperationRulesSection";
import { bindSettingsApi, makeRule, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const ruleWrites = () => fake.writes.filter((write) => write.path === "/api/fiscal/operation-rules");

function renderSection() {
  return renderFiscal(<OperationRulesSection />, "/dashboard/configuracoes/fiscal");
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("OperationRulesSection — regras por operação (F4-I5)", () => {
  it("lista as regras do ramo com o que valem e diz quando falta a validação do contador", async () => {
    fake.rules = [makeRule(), makeRule({ id: "regra-2", name: "Venda com ST", defaultKey: null, validatedBy: "Contadora Ana (CRC 123)" })];
    renderSection();
    const section = await screen.findByRole("region", { name: "Regras por operação" });
    const list = await within(section).findByRole("list", { name: "Regras de NF-e" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("Venda de mercadoria");
    expect(first).toHaveTextContent("CFOP 5102 (dentro do estado)");
    expect(first).toHaveTextContent("CFOP 6102 (outro estado)");
    expect(first).toHaveTextContent("Aguardando validação do contador");
    expect(second).toHaveTextContent("Validada por Contadora Ana (CRC 123)");
  });

  it("o que o ramo não usa fica recolhido em 'Outros tipos de nota', mas nada some", async () => {
    fake.rules = [makeRule(), makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", defaultKey: "prestacao_servico" })];
    renderSection();
    await screen.findByRole("list", { name: "Regras de NF-e" });
    const more = screen.getByText("Outros tipos de nota").closest("details");
    expect(more).not.toBeNull();
    expect(more).not.toHaveAttribute("open");
    expect(within(more!).getByText("Prestação de serviço")).toBeInTheDocument();
  });

  it("sem regras: explica e oferece criar as regras padrão (sem alíquota); depois mostra o resultado", async () => {
    const user = userEvent.setup();
    fake.rules = [];
    renderSection();
    expect(await screen.findByText(/Nenhuma regra por operação ainda/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Criar as regras padrão" }));
    expect(await screen.findByRole("status")).toHaveTextContent("2 regras padrão criadas. Elas nascem sem alíquota");
    expect(ruleWrites()).toHaveLength(0);
    expect(fake.writes.filter((write) => write.path === "/api/fiscal/operation-rules/defaults")).toHaveLength(1);
    expect(await screen.findByRole("list", { name: "Regras de NF-e" })).toBeInTheDocument();
  });

  it("o contador registra a validação e ajusta os códigos: o servidor recebe a regra inteira e a versão que ele viu", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
    await user.clear(within(dialog).getByLabelText("CFOP dentro do estado"));
    await user.type(within(dialog).getByLabelText("CFOP dentro do estado"), "5405");
    await user.type(within(dialog).getByLabelText("Quem validou (contador)"), "Contadora Ana (CRC 123)");
    await user.type(within(dialog).getByLabelText("Alíquota de ICMS (%)"), "18,5");
    await user.clear(within(dialog).getByLabelText("A partir de"));
    await user.type(within(dialog).getByLabelText("A partir de"), "2027-01-01");
    await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
    await waitFor(() => expect(ruleWrites()).toHaveLength(1));
    expect(ruleWrites()[0]!.body).toMatchObject({
      ruleId: "regra-1",
      expectedVersion: 1,
      name: "Venda de mercadoria",
      documentType: "nfe",
      purpose: "normal",
      cfopInternal: "5405",
      cfopInterstate: "6102",
      icms: { csosn: "102", ratePpm: 185000 },
      pisCofins: { cst: "49" },
      ibsCbs: { cclasstrib: "000001" },
      validFrom: "2027-01-01",
      validatedBy: "Contadora Ana (CRC 123)",
    });
    expect(await screen.findByText("Contadora Ana (CRC 123)", { exact: false })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("alíquota fora do formato e CFOP fora do formato não chamam o servidor", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
    await user.type(within(dialog).getByLabelText("Alíquota de ICMS (%)"), "dezoito");
    await user.clear(within(dialog).getByLabelText("CFOP dentro do estado"));
    await user.type(within(dialog).getByLabelText("CFOP dentro do estado"), "51");
    await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
    expect(await within(dialog).findByText("Use um valor como 18 ou 18,5 (até 4 casas).")).toBeInTheDocument();
    expect(within(dialog).getByText("O CFOP tem 4 dígitos.")).toBeInTheDocument();
    expect(ruleWrites()).toHaveLength(0);
  });

  it("outra pessoa mudou a regra antes: mostra o aviso do servidor e deixa recarregar", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
    const dialog = await screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
    fake.rules = [makeRule({ version: 2 })];
    await user.type(within(dialog).getByLabelText("Quem validou (contador)"), "Contadora Ana");
    await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A regra mudou desde que você abriu");
  });

  it("sem permissão de editar: lista, mas sem botões de criar e editar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    expect(await screen.findByRole("list", { name: "Regras de NF-e" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Editar a regra/u })).toBeNull();
  });

  it("sem permissão de editar e sem regras: também não oferece criar as regras padrão", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    fake.rules = [];
    renderSection();
    expect(await screen.findByText(/Nenhuma regra por operação ainda/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Criar as regras padrão/u })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar a regra/u })).toBeNull();
  });
  it("erro ao ler: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/fiscal/operation-rules", () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("list", { name: "Regras de NF-e" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade (lista e janela de edição)", async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
    await screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
    await expectNoAxeViolations(document.body);
  });

  describe("IPI: código de enquadramento (cEnq, ONB-T13)", () => {
    const CENQ_CODES = [
      { type: "cenq", code: "301", description: "Isenção — produtos classificados na TIPI com notação NT" },
      { type: "cenq", code: "999", description: "Tributação normal IPI; Outros" },
    ];
    const openRule = async (user: ReturnType<typeof userEvent.setup>) => {
      await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
      return screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
    };

    it("regra sem IPI não mostra o campo; ao informar o CST do IPI ele aparece com a faixa que o CST pede e o aviso da NF-e", async () => {
      const user = userEvent.setup();
      renderSection();
      const dialog = await openRule(user);
      expect(within(dialog).queryByLabelText("Código de enquadramento do IPI")).toBeNull();
      await user.type(within(dialog).getByLabelText("CST do IPI"), "02");
      const field = () => within(dialog).getByLabelText("Código de enquadramento do IPI");
      await within(dialog).findByLabelText("Código de enquadramento do IPI");
      expect(field()).toHaveAccessibleDescription(/Para o CST 02 do IPI, o código vai de 301 a 399/u);
      expect(within(dialog).getByText(/Sem esse código, a NF-e com IPI é recusada/u)).toBeInTheDocument();
      // Troca o CST sem esvaziar o campo (esvaziar o CST sem código esconde o cEnq de novo).
      const cst = within(dialog).getByLabelText("CST do IPI");
      await user.clear(cst);
      await user.type(cst, "05");
      expect(field()).toHaveAccessibleDescription(/Para o CST 05 do IPI, o código vai de 101 a 199/u);
      await user.clear(cst);
      await user.type(cst, "54");
      expect(field()).toHaveAccessibleDescription(/Para o CST 54 do IPI, o código vai de 001 a 099/u);
      await user.clear(cst);
      await user.type(cst, "00");
      expect(field()).not.toHaveAccessibleDescription(/Para o CST/u);
      // Sem CST e sem código, o campo some de novo.
      await user.clear(cst);
      expect(within(dialog).queryByLabelText("Código de enquadramento do IPI")).toBeNull();
    });

    it("busca o enquadramento na tabela oficial, escolhe pela lista e grava o código de 3 dígitos junto do CST", async () => {
      const user = userEvent.setup();
      fake.rules = [makeRule({ ipi: { cst: "02", useTipi: true } })];
      fake.fiscalCodes = CENQ_CODES;
      renderSection();
      const dialog = await openRule(user);
      await user.type(within(dialog).getByLabelText("Código de enquadramento do IPI"), "isen");
      await user.click(await within(dialog).findByRole("button", { name: /301.*Isenção/u }));
      expect(within(dialog).getByLabelText("Código de enquadramento do IPI")).toHaveValue("301");
      expect(mockedApi.get).toHaveBeenCalledWith("/api/lookups/fiscal-codes", { query: { type: "cenq", q: "isen" } });
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ ipi: { cst: "02", useTipi: true, cEnq: "301" } });
    });

    it("regra que já tem CST do IPI mostra o campo preenchido e apagar o código tira o cEnq da versão nova", async () => {
      const user = userEvent.setup();
      fake.rules = [makeRule({ ipi: { cst: "50", useTipi: false, cEnq: "999" } })];
      renderSection();
      const dialog = await openRule(user);
      expect(within(dialog).getByLabelText("CST do IPI")).toHaveValue("50");
      const field = within(dialog).getByLabelText("Código de enquadramento do IPI");
      expect(field).toHaveValue("999");
      await user.clear(field);
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      const ipi = ruleWrites()[0]!.body.ipi as Record<string, unknown>;
      expect(ipi).toEqual({ cst: "50", useTipi: false });
    });

    it("formato errado (CST com 1 dígito, código com 2) não chama o servidor e aponta cada campo", async () => {
      const user = userEvent.setup();
      renderSection();
      const dialog = await openRule(user);
      await user.type(within(dialog).getByLabelText("CST do IPI"), "2");
      await user.type(within(dialog).getByLabelText("Código de enquadramento do IPI"), "30");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      expect(await within(dialog).findByText("O CST do IPI tem 2 dígitos.")).toBeInTheDocument();
      expect(within(dialog).getByText("O código de enquadramento tem 3 dígitos.")).toBeInTheDocument();
      expect(within(dialog).getByLabelText("CST do IPI")).toHaveAttribute("aria-invalid", "true");
      expect(within(dialog).getByLabelText("Código de enquadramento do IPI")).toHaveAttribute("aria-invalid", "true");
      expect(ruleWrites()).toHaveLength(0);
    });

    it("FISCAL_OPERATION_RULE_INVALID sobre o cEnq aparece no campo (com o foco), não só no aviso geral; o servidor decide", async () => {
      const user = userEvent.setup();
      const message = "Regra de operação: O CST 02 do IPI pede cEnq de 301 a 399 (Isenção); 999 não serve (MOC 7.0 Anexo I, regra O06-10, rejeição 388).";
      fake.rules = [makeRule({ ipi: { cst: "02", useTipi: false, cEnq: "999" } })];
      fake.forced.set("POST /api/fiscal/operation-rules", () => { throw apiError(422, "FISCAL_OPERATION_RULE_INVALID", message, { detail: message.replace("Regra de operação: ", "") }); });
      renderSection();
      const dialog = await openRule(user);
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      const field = within(dialog).getByLabelText("Código de enquadramento do IPI");
      await waitFor(() => expect(field).toHaveAttribute("aria-invalid", "true"));
      expect(field).toHaveAccessibleDescription(/O CST 02 do IPI pede cEnq de 301 a 399/u);
      expect(field).toHaveFocus();
      expect(within(dialog).queryByRole("alert")).toBeNull();
      // O navegador não decidiu nada: o pedido foi ao servidor com o código digitado.
      expect(ruleWrites()).toHaveLength(1);
    });

    it("FISCAL_OPERATION_RULE_INVALID de outro assunto continua no aviso geral", async () => {
      const user = userEvent.setup();
      fake.forced.set("POST /api/fiscal/operation-rules", () => { throw apiError(422, "FISCAL_OPERATION_RULE_INVALID", "Regra de operação: CFOP interno: o CFOP 6102 não é de operação interna.", { detail: "CFOP interno: o CFOP 6102 não é de operação interna." }); });
      renderSection();
      const dialog = await openRule(user);
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent("CFOP interno");
    });

    it("regra de serviço (NFS-e) não tem IPI: nenhum dos dois campos aparece", async () => {
      fake.rules = [makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null })];
      const user = userEvent.setup();
      renderSection();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      expect(within(dialog).queryByLabelText("CST do IPI")).toBeNull();
      expect(within(dialog).queryByLabelText("Código de enquadramento do IPI")).toBeNull();
    });

    it("F4-J2: regra de serviço (NFS-e) tem o CST de PIS/COFINS, que a nota de serviço exige, e grava com o ISS", async () => {
      fake.rules = [makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, pisCofins: { cst: null } })];
      const user = userEvent.setup();
      renderSection();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      await user.type(within(dialog).getByLabelText("CST de PIS/COFINS"), "01");
      await user.type(within(dialog).getByLabelText("Alíquota de ISS (%)"), "5");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ documentType: "nfse", pisCofins: { cst: "01" }, iss: { ratePpm: 50000 } });
    });

    it("FIX-O13 (10): regra de serviço que já tem CST de PIS/COFINS: mudar só o ISS grava a versão nova com o CST mantido", async () => {
      fake.rules = [makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, pisCofins: { cst: "01" },
        iss: { lc116: "0107", ratePpm: 20000, retained: null, municipalTaxCode: null } })];
      const user = userEvent.setup();
      renderSection();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      expect(within(dialog).getByLabelText("CST de PIS/COFINS")).toHaveValue("01");
      const iss = within(dialog).getByLabelText("Alíquota de ISS (%)");
      await user.clear(iss);
      await user.type(iss, "5");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ documentType: "nfse", pisCofins: { cst: "01" }, iss: { lc116: "0107", ratePpm: 50000 } });
    });

    it("REQ-F4-026: o item da LC 116 aparece como no cadastro do serviço (01.07) e aceita as duas escritas; o servidor recebe os 4 dígitos", async () => {
      fake.rules = [makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, pisCofins: { cst: "01" },
        iss: { lc116: "0107", ratePpm: 50000, retained: null, municipalTaxCode: null } })];
      const user = userEvent.setup();
      renderSection();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      const field = within(dialog).getByLabelText("Item da LC 116");
      expect(field).toHaveValue("01.07");
      await user.clear(field);
      await user.type(field, "1.7");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      expect(await within(dialog).findByText("Use o item da lista de serviços no formato 01.07.")).toBeInTheDocument();
      expect(ruleWrites()).toHaveLength(0);
      await user.clear(field);
      await user.type(field, "17.01");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ iss: { lc116: "1701" } });
    });

    it("FIX-O13 (2): regra de serviço diz se o ISS é retido pelo tomador (sim, não ou o padrão do perfil) e o servidor recebe a escolha", async () => {
      fake.rules = [makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, pisCofins: { cst: "01" },
        iss: { lc116: "0107", ratePpm: 50000, retained: null, municipalTaxCode: null } })];
      const user = userEvent.setup();
      renderSection();
      // A lista mostra quando a regra retém.
      expect(await screen.findByText(/LC 116 01\.07 · ISS 5%/u)).toBeInTheDocument();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      const retained = within(dialog).getByLabelText("ISS retido pelo tomador");
      expect(retained).toHaveValue("padrao");
      await user.selectOptions(retained, "sim");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ iss: { lc116: "0107", ratePpm: 50000, retained: true }, pisCofins: { cst: "01" } });
    });

    it("FIX-O13 (2): 'Não' grava retido falso; 'Padrão do perfil' grava vazio; regra de produto não tem o campo", async () => {
      fake.rules = [
        makeRule({ id: "regra-s", name: "Prestação de serviço", documentType: "nfse", cfopInternal: null, cfopInterstate: null, iss: { lc116: "0107", ratePpm: 50000, retained: true, municipalTaxCode: null } }),
        makeRule(),
      ];
      const user = userEvent.setup();
      renderSection();
      expect(await screen.findByText(/ISS retido pelo tomador/u)).toBeInTheDocument();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Prestação de serviço" }));
      let dialog = await screen.findByRole("dialog", { name: "Editar a regra Prestação de serviço" });
      expect(within(dialog).getByLabelText("ISS retido pelo tomador")).toHaveValue("sim");
      await user.selectOptions(within(dialog).getByLabelText("ISS retido pelo tomador"), "nao");
      await user.click(within(dialog).getByRole("button", { name: "Salvar nova versão" }));
      await waitFor(() => expect(ruleWrites()).toHaveLength(1));
      expect(ruleWrites()[0]!.body).toMatchObject({ iss: { retained: false } });
      const product = fake.rules.find((rule) => rule.documentType !== "nfse")!;
      await user.click(await screen.findByRole("button", { name: `Editar a regra ${product.name}` }));
      dialog = await screen.findByRole("dialog", { name: `Editar a regra ${product.name}` });
      expect(within(dialog).queryByLabelText("ISS retido pelo tomador")).toBeNull();
    });

    it("sem violações de acessibilidade com o campo aberto e a lista de códigos, em 390 px", async () => {
      const user = userEvent.setup();
      setViewport(390);
      fake.rules = [makeRule({ ipi: { cst: "02", useTipi: false } })];
      fake.fiscalCodes = CENQ_CODES;
      renderSection();
      const dialog = await openRule(user);
      await user.type(within(dialog).getByLabelText("Código de enquadramento do IPI"), "isen");
      await within(dialog).findByRole("button", { name: /301.*Isenção/u });
      await expectNoAxeViolations(document.body);
    });
  });

  describe("data de hoje no fuso de Brasília", () => {
    const originalTz = process.env.TZ;
    beforeEach(() => {
      process.env.TZ = "UTC";
      vi.useFakeTimers({ toFake: ["Date"] });
      // 22h30 do dia 10 em Brasília já é dia 11 em UTC.
      vi.setSystemTime(new Date("2026-12-11T01:30:00.000Z"));
    });
    afterEach(() => {
      vi.useRealTimers();
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    it("as regras são lidas no dia de Brasília e a nova versão começa nele", async () => {
      const user = userEvent.setup();
      renderSection();
      await user.click(await screen.findByRole("button", { name: "Editar a regra Venda de mercadoria" }));
      const dialog = await screen.findByRole("dialog", { name: "Editar a regra Venda de mercadoria" });
      expect(within(dialog).getByLabelText("A partir de")).toHaveValue("2026-12-10");
      const reads = (mockedApi as unknown as { get: { mock: { calls: unknown[][] } } }).get.mock.calls.filter((call) => String(call[0]) === "/api/fiscal/operation-rules");
      expect(reads.length).toBeGreaterThan(0);
      for (const call of reads) expect((call[1] as { query?: { on?: string } } | undefined)?.query?.on).toBe("2026-12-10");
    });
  });
});
