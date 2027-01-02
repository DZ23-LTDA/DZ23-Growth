import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { hojeNoFuso } from "@/lib/date-br";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { IcmsBaseSection } from "./IcmsBaseSection";
import { bindSettingsApi, makeIcmsBase, makeIcmsBaseChoice, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const PATH = "/api/fiscal/v2/tax-rules/icms-base";
const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const open = async (partial: Parameters<typeof makeIcmsBase>[0] = {}) => {
  fake = newSettingsFake({ icmsBase: makeIcmsBase(partial) });
  bindSettingsApi(mockedApi, fake);
  const view = renderFiscal(<IcmsBaseSection />, "/dashboard/configuracoes/fiscal");
  const area = await screen.findByRole("region", { name: "CBS e IBS na base do ICMS" });
  await waitFor(() => expect(within(area).queryByText(/Carregando/u)).not.toBeInTheDocument());
  return { ...view, area };
};
const today = () => hojeNoFuso("America/Sao_Paulo", new Date());

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
});

describe("IcmsBaseSection — escolha por estado (PEND-257)", () => {
  it("explica o que muda no preço, mostra o exemplo do servidor e manda confirmar com o contador", async () => {
    const { area, container } = await open();
    expect(area).toHaveTextContent(/O preço combinado com o cliente não muda/u);
    expect(area).toHaveTextContent(/Confirme com o seu contador antes de responder/u);
    expect(area).toHaveTextContent(/o DZ23 não indica qual usar/u);
    const inside = within(area).getByRole("group", { name: "Exemplo com a CBS e o IBS dentro da base do ICMS" });
    expect(inside).toHaveTextContent(/ICMS.*180,00.*CBS e IBS.*67,02.*Sobra para a empresa.*752,98/u);
    const outside = within(area).getByRole("group", { name: "Exemplo com a CBS e o IBS fora da base do ICMS" });
    expect(outside).toHaveTextContent(/167,76.*68,02.*764,22/u);
    await expectNoAxeViolations(container);
  });

  it("mostra a situação de cada estado da empresa: sem resposta, ato do estado ou escolha", async () => {
    const { area } = await open({ companyStates: ["PR", "RJ", "SP"], choices: [makeIcmsBaseChoice()] });
    const items = within(within(area).getByRole("list", { name: "Estados da sua empresa" })).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent(/PR.*Dentro da base.*a partir de 01\/01\/2027.*Boletim SINTETICO/u);
    expect(items[1]).toHaveTextContent(/RJ.*Não há norma deste estado conferida no DZ23.*Falta a resposta da sua empresa/u);
    expect(items[2]).toHaveTextContent(/SP.*Fora da base.*a partir de 26\/12\/2026.*Orientação SINTETICA.*Ainda não confirmada com o contador/u);
    expect(items[2]).toHaveTextContent(/SP.*Não há norma deste estado conferida no DZ23/u);
    expect(items[0]).not.toHaveTextContent(/Não há norma/u);
    expect(area).not.toHaveTextContent(/não publicou|sobra menos|cobrar a diferença/u);
  });

  it("grava estado, resposta, dia, motivo e a confirmação do contador; o dia já vem com hoje", async () => {
    const user = userEvent.setup();
    const { area } = await open({ choices: [makeIcmsBaseChoice()] });
    expect(within(area).getByLabelText("Estado")).toHaveValue("SP");
    expect(within(area).getByLabelText("Vale a partir de")).toHaveValue(today());
    await user.click(within(area).getByRole("radio", { name: "Dentro da base do ICMS" }));
    await user.type(within(area).getByLabelText("Motivo da escolha"), "Parecer SINTETICO do contador");
    await user.click(within(area).getByRole("checkbox", { name: /Já confirmei esta escolha com o contador/u }));
    await user.click(within(area).getByRole("button", { name: "Salvar escolha para SP" }));
    expect(await within(area).findByRole("status")).toHaveTextContent(/Escolha salva para SP.*Venda já confirmada e nota já emitida ficam como estão/u);
    expect(fake.writes).toEqual([{ method: "POST", path: PATH, body: { uf: "SP", answer: "dentro", validFrom: today(), reason: "Parecer SINTETICO do contador", accountantConfirmed: true,
      seen: ["99999999-0000-4000-8000-0000000000b1@v1"] } }]);
  });

  it("sem resposta marcada ou sem motivo, aponta o campo e não envia", async () => {
    const user = userEvent.setup();
    const { area } = await open();
    await user.click(within(area).getByRole("button", { name: /Salvar escolha/u }));
    expect(within(area).getByRole("alert")).toHaveTextContent(/Escolha dentro ou fora/u);
    await user.click(within(area).getByRole("radio", { name: "Fora da base do ICMS" }));
    await user.type(within(area).getByLabelText("Motivo da escolha"), "curto");
    await user.click(within(area).getByRole("button", { name: /Salvar escolha/u }));
    expect(within(area).getByRole("alert")).toHaveTextContent(/motivo/u);
    expect(fake.writes).toEqual([]);
  });

  it("estado que já respondeu por ato: diz qual é e não oferece escolha", async () => {
    const user = userEvent.setup();
    const { area } = await open();
    await user.selectOptions(within(area).getByLabelText("Estado"), "PR");
    expect(area).toHaveTextContent(/PR já respondeu por ato oficial.*Boletim SINTETICO/u);
    expect(within(area).queryByRole("button", { name: /Salvar escolha/u })).not.toBeInTheDocument();
  });

  it("orientação da Receita do estado: mostra que não é ato oficial, que a nota sai com aviso, e não oferece escolha", async () => {
    const user = userEvent.setup();
    const act = "Orientação oficial da Receita do PR: Boletim SINTETICO";
    const { area } = await open({ companyStates: ["PR"], acts: [{ uf: "PR", answer: "dentro", act, guidance: true, validFrom: "2027-01-01", validTo: null }] });
    const [item] = within(within(area).getByRole("list", { name: "Estados da sua empresa" })).getAllByRole("listitem");
    expect(item).toHaveTextContent(/Orientação oficial da Receita do PR.*não cita lei nem decreto.*confirme com o contador.*a nota sai, com um aviso/u);
    await user.selectOptions(within(area).getByLabelText("Estado"), "PR");
    expect(area).toHaveTextContent(/PR já respondeu: dentro da base.*Orientação oficial da Receita do PR/u);
    expect(area).not.toHaveTextContent(/ato oficial/u);
    expect(within(area).queryByRole("button", { name: /Salvar escolha/u })).not.toBeInTheDocument();
  });

  describe("exceção à orientação do estado", () => {
    const guidance = (uf: string) => ({ uf, answer: "dentro" as const, act: `Orientação oficial da Receita do ${uf}: Boletim SINTETICO`, guidance: true, validFrom: "2027-01-01", validTo: null });
    const exception = makeIcmsBaseChoice({ validFrom: "2027-01-01", notes: "Liminar SINTETICA 123", exception: { kind: "decisao_judicial", confirmedBy: "Contadora SINTETICA" },
      match: { operationId: "base-do-icms:cbs-ibs", ufOrigin: "PR" } });

    it.each(["PR", "GO"])("%s: dono registra com tipo do motivo, quem confirmou, último dia e motivo, com o risco à vista", async (uf) => {
      const user = userEvent.setup();
      const { area, container } = await open({ companyStates: [uf], acts: [guidance(uf)], mayMakeException: true });
      await user.selectOptions(within(area).getByLabelText("Estado"), uf);
      expect(within(area).queryByRole("radio", { name: "Dentro da base do ICMS" })).not.toBeInTheDocument();
      await user.click(within(area).getByRole("radio", { name: "Fora da base do ICMS" }));
      expect(within(area).getByRole("note")).toHaveTextContent(new RegExp(`contraria a orientação da Receita do ${uf}.*multa e juros`, "u"));
      const button = within(area).getByRole("button", { name: `Registrar exceção para ${uf}` });
      await user.click(button);
      expect(within(area).getByRole("alert")).toHaveTextContent(/decisão judicial ou orientação do contador/u);
      await user.click(within(area).getByRole("radio", { name: "Decisão judicial" }));
      await user.click(button);
      expect(within(area).getByRole("alert")).toHaveTextContent(/quem confirmou/u);
      await user.type(within(area).getByLabelText("Quem confirmou"), "Contadora SINTETICA");
      await user.type(within(area).getByLabelText("Último dia da exceção (opcional)"), "2099-12-31");
      await user.type(within(area).getByLabelText("Motivo da exceção"), "Liminar SINTETICA 123");
      await expectNoAxeViolations(container);
      await user.click(button);
      expect(await within(area).findByRole("status")).toHaveTextContent(new RegExp(`Exceção registrada para ${uf}`, "u"));
      const validFrom = today() > "2027-01-01" ? today() : "2027-01-01";
      expect(fake.writes).toEqual([{ method: "POST", path: PATH, body: { uf, answer: "fora", validFrom, reason: "Liminar SINTETICA 123", accountantConfirmed: false, seen: [],
        exception: { kind: "decisao_judicial", confirmedBy: "Contadora SINTETICA", lastDay: "2099-12-31" } } }]);
    });

    it("a exceção aparece na situação do estado com motivo, quem confirmou, quem registrou e o risco; dá para voltar a seguir o estado", async () => {
      const user = userEvent.setup();
      const { area } = await open({ companyStates: ["PR"], acts: [guidance("PR")], mayMakeException: true, choices: [exception] });
      const [item] = within(within(area).getByRole("list", { name: "Estados da sua empresa" })).getAllByRole("listitem");
      expect(item).toHaveTextContent(/Exceção à orientação do estado: fora da base do ICMS.*01\/01\/2027.*Decisão judicial, confirmada por Contadora SINTETICA.*Liminar SINTETICA 123.*Dona SINTETICA.*contraria a orientação/u);
      await user.selectOptions(within(area).getByLabelText("Estado"), "PR");
      await user.click(within(area).getByRole("radio", { name: "Dentro da base do ICMS" }));
      await user.type(within(area).getByLabelText("Motivo para voltar a seguir o estado"), "A liminar SINTETICA caiu");
      await user.click(within(area).getByRole("button", { name: "Voltar a seguir o estado" }));
      expect(await within(area).findByRole("status")).toHaveTextContent(/Exceção encerrada para PR/u);
      expect(fake.writes[0]!.body).toMatchObject({ uf: "PR", answer: "dentro", seen: [`${exception.id}@v1`] });
      expect(fake.writes[0]!.body).not.toHaveProperty("exception");
    });

    it("quem não é dono nem contador lê quem pode registrar; lei ou decreto não oferece exceção", async () => {
      const user = userEvent.setup();
      const first = await open({ acts: [guidance("PR")], mayMakeException: false });
      await user.selectOptions(within(first.area).getByLabelText("Estado"), "PR");
      expect(first.area).toHaveTextContent(/só o dono da empresa ou o contador registra a exceção/u);
      expect(within(first.area).queryByRole("radio")).not.toBeInTheDocument();
      first.unmount();
      const second = await open({ mayMakeException: true });
      await user.selectOptions(within(second.area).getByLabelText("Estado"), "PR");
      expect(second.area).toHaveTextContent(/ato oficial.*Não há o que escolher/u);
      expect(within(second.area).queryByRole("radio")).not.toBeInTheDocument();
    });
  });

  it("recusa do servidor aparece com o que fazer; escolha que mudou recarrega a lista", async () => {
    const user = userEvent.setup();
    const { area } = await open();
    const fill = async () => {
      await user.click(within(area).getByRole("radio", { name: "Fora da base do ICMS" }));
      await user.clear(within(area).getByLabelText("Motivo da escolha"));
      await user.type(within(area).getByLabelText("Motivo da escolha"), "Parecer SINTETICO do contador");
      await user.click(within(area).getByRole("button", { name: /Salvar escolha/u }));
    };
    fake.forced.set(`POST ${PATH}`, () => { throw apiError(409, "TAX_RULE_VERSION_CONFLICT", "A regra mudou."); });
    await fill();
    expect(await within(area).findByRole("alert")).toHaveTextContent(/A regra mudou.*recarregada/u);
    expect(within(area).getByLabelText("Motivo da escolha")).toHaveValue("Parecer SINTETICO do contador");
  });

  it("quem só vê não escolhe; empresa que não precisa escolher é avisada", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    const { area, unmount } = await open();
    expect(within(area).queryByRole("button", { name: /Salvar escolha/u })).not.toBeInTheDocument();
    expect(area).toHaveTextContent(/dono da empresa ou quem cuida do fiscal/u);
    unmount();
    mocks.access.options = {};
    const other = await open({ applies: false });
    expect(other.area).toHaveTextContent(/não precisa escolher/u);
    expect(within(other.area).queryByLabelText("Estado")).not.toBeInTheDocument();
  });
});
