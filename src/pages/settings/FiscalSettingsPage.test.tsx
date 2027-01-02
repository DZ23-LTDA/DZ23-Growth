import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  ESTAB_MATRIZ,
  bindSettingsApi,
  makeCertificate,
  makeEstablishment,
  makeProfile,
  makeStatus,
  newSettingsFake,
  type FakeSettings,
} from "@/features/fiscal/settings/settings-test-support";
import { ESTAB_FILIAL, makeModels, renderFiscal } from "@/features/fiscal/test-utils";
import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { FiscalSettingsPage } from "./FiscalSettingsPage";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess: build } = await import("@/test/access");
  return { useAccess: () => build(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0] & { get: { mock: { calls: unknown[][] } } };
let fake: FakeSettings;

const URL = "/dashboard/configuracoes/fiscal";
const getCalls = (pattern: RegExp) => mockedApi.get.mock.calls.filter((call) => pattern.test(String(call[0])));

function renderPage(url = URL) {
  return renderFiscal(<FiscalSettingsPage />, url);
}

const steps = async () => within(await screen.findByRole("list", { name: "Passo a passo da configuração fiscal" })).getAllByRole("listitem");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("Configurações › Fiscal (F4-I5)", () => {
  it("título, passo a passo e o que falta em destaque (só falta o certificado)", async () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Configurações fiscais" })).toBeInTheDocument();
    expect(document.title).toMatch(/Configurações fiscais/u);
    const items = await steps();
    expect(items.map((item) => item.querySelector("a")?.textContent)).toEqual([
      "Dados da empresa e inscrição estadual",
      "Regime tributário",
      "Certificado digital A1",
      "Emissor e ambiente",
      "Regras por operação",
    ]);
    await waitFor(() => expect(items[2]).toHaveTextContent("Falta: envie o certificado digital A1."));
    expect(items[0]).toHaveTextContent("Pronto");
    expect(items[1]).toHaveTextContent("Pronto");
    expect(items[3]).toHaveTextContent("Pronto");
    expect(items[4]).toHaveTextContent("Pronto");
    expect(await screen.findByRole("status", { name: "Situação da configuração" })).toHaveTextContent("Falta configurar: Certificado digital A1.");
    expect(within(items[2]!).getByRole("link")).toHaveAttribute("href", "#certificado");
    // As seções existem com os mesmos âncoras do passo a passo.
    for (const name of ["Estabelecimentos", "Regime tributário", "Certificado digital A1", "Emissor e ambiente", "Regras por operação", "Regras tributárias da empresa", "Envio automático da nota", "Emissão automática de notas"]) {
      expect(screen.getByRole("region", { name })).toBeInTheDocument();
    }
  });

  it("tudo configurado: diz que está pronto (e em que ambiente)", async () => {
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 200 }));
    renderPage();
    await waitFor(() => expect(screen.getByRole("status", { name: "Situação da configuração" })).toHaveTextContent("Tudo pronto para emitir em homologação (sem valor fiscal)."));
  });

  it("certificado vencido, emissor desligado, regime e regras faltando: cada passo diz o que fazer", async () => {
    fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: -3, expired: true }));
    fake.profiles.set(ESTAB_MATRIZ, []);
    fake.rules = [];
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    fake.establishments = [makeEstablishment({ missingFiscalData: ["postalCode"] })];
    renderPage();
    const items = await steps();
    await waitFor(() => expect(items[2]).toHaveTextContent("Falta: o certificado está vencido; envie um novo."));
    expect(items[0]).toHaveTextContent("Falta: complete o cadastro de Matriz.");
    expect(items[1]).toHaveTextContent("Falta: informe o regime e a data de início.");
    expect(items[3]).toHaveTextContent("Falta: conecte o emissor de notas.");
    expect(items[4]).toHaveTextContent("Falta: crie as regras por operação.");
    expect(await screen.findByRole("status", { name: "Situação da configuração" })).toHaveTextContent("Falta configurar: Dados da empresa e inscrição estadual, Regime tributário, Certificado digital A1, Emissor e ambiente, Regras por operação.");
  });

  it("com mais de um estabelecimento ativo escolhe qual configurar; ?estabelecimento= já abre o certo", async () => {
    const user = userEvent.setup();
    fake.establishments = [makeEstablishment(), makeEstablishment({ id: ESTAB_FILIAL, name: "Filial Norte", isHeadOffice: false, cnpj: "11222333000262" })];
    fake.profiles.set(ESTAB_FILIAL, [makeProfile({ establishmentId: ESTAB_FILIAL })]);
    renderPage(`${URL}?estabelecimento=${ESTAB_FILIAL}`);
    const select = await screen.findByLabelText("Estabelecimento a configurar");
    await waitFor(() => expect(select).toHaveValue(ESTAB_FILIAL));
    await waitFor(() => expect(getCalls(new RegExp(`/certificates/${ESTAB_FILIAL}$`, "u")).length).toBeGreaterThan(0));
    expect(getCalls(new RegExp(`/certificates/${ESTAB_MATRIZ}$`, "u"))).toHaveLength(0);
    await user.selectOptions(select, ESTAB_MATRIZ);
    await waitFor(() => expect(getCalls(new RegExp(`/certificates/${ESTAB_MATRIZ}$`, "u")).length).toBeGreaterThan(0));
  });

  it("menu enxuto por ramo: no comércio (que usa NFC-e) o CSC já aparece", async () => {
    renderPage();
    expect(await screen.findByRole("region", { name: "CSC da NFC-e" })).toBeInTheDocument();
  });

  it("ramo de serviços (sem NFC-e) não vê o CSC até pedir: nada some, só fica recolhido", async () => {
    const user = userEvent.setup();
    fake.models = makeModels("servicos");
    renderPage();
    const show = await screen.findByRole("button", { name: "Mostrar o CSC da NFC-e" });
    expect(screen.queryByRole("region", { name: "CSC da NFC-e" })).toBeNull();
    await user.click(show);
    expect(await screen.findByRole("region", { name: "CSC da NFC-e" })).toBeInTheDocument();
  });

  it("sem estabelecimento: o primeiro passo é cadastrar e as seções por estabelecimento não aparecem", async () => {
    fake.establishments = [];
    renderPage();
    const items = await steps();
    await waitFor(() => expect(items[0]).toHaveTextContent("Falta: cadastre o estabelecimento que vai emitir."));
    expect(screen.getByRole("region", { name: "Estabelecimentos" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Certificado digital A1" })).toBeNull();
  });

  it("sem permissão de ver as configurações fiscais: tela de sem permissão e nenhuma consulta", async () => {
    mocks.access.options = { deny: ["fiscal_setup"] };
    renderPage();
    expect(await screen.findByText(/Sem permissão/u)).toBeInTheDocument();
    expect(mockedApi.get.mock.calls).toHaveLength(0);
  });

  it("FIX-J2: quem não vê as notas fiscais não pede o ramo nem a frota, lê o motivo e continua com o CSC e o RNTRC", async () => {
    mocks.access.options = { deny: ["fiscal"] };
    renderPage();
    expect(await screen.findByRole("region", { name: "CSC da NFC-e" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /RNTRC/u })).toBeInTheDocument();
    expect(screen.getByText(/Restrito ao seu perfil: você não vê as notas fiscais/u)).toBeInTheDocument();
    expect(getCalls(/\/fiscal\/v2\/(models|fleet|gas|telecom)/u)).toEqual([]);
  });

  it("acesso ainda carregando: esqueleto, não a tela", async () => {
    mocks.access.options = { status: "loading" };
    renderPage();
    expect(await screen.findByText("Conferindo o seu acesso…")).toBeInTheDocument();
    expect(mockedApi.get.mock.calls).toHaveLength(0);
  });

  it("o contador (edita, não aprova) não vê a troca para produção nem liga o envio automático", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"]] };
    renderPage();
    await screen.findByRole("region", { name: "Emissor e ambiente" });
    expect(screen.queryByRole("button", { name: /produção/iu })).toBeNull();
    expect(await screen.findByRole("button", { name: "Registrar regime" })).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Enviar a nota autorizada ao cliente" })).toBeDisabled();
    const auto = await screen.findByRole("region", { name: "Emissão automática de notas" });
    await within(auto).findByText("Emissão automática desligada.");
    expect(within(auto).queryByRole("button", { name: "Ligar a emissão automática" })).toBeNull();
  });

  it("a emissão automática e as regras da empresa carregam do servidor; o link do aviso (#emissao-automatica) encontra a seção", async () => {
    renderPage(`${URL}?estabelecimento=${ESTAB_MATRIZ}#emissao-automatica`);
    const auto = await screen.findByRole("region", { name: "Emissão automática de notas" });
    expect(auto).toHaveAttribute("id", "emissao-automatica");
    await within(auto).findByText("Emissão automática desligada.");
    await waitFor(() => expect(getCalls(/\/api\/fiscal\/v2\/tax-rules$/u).length).toBeGreaterThan(0));
    await waitFor(() => expect(getCalls(new RegExp(`/api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}$`, "u")).length).toBeGreaterThan(0));
  });

  it("carregando: estado de carregamento; erro: causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/establishments", () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderPage();
    expect(screen.getByText("Carregando as configurações fiscais…")).toBeInTheDocument();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("region", { name: "Certificado digital A1" })).toBeInTheDocument();
  });

  it("sem violações de acessibilidade em 1280 px e em 390 px", async () => {
    renderPage();
    await screen.findByRole("region", { name: "Envio automático da nota" });
    const auto = await screen.findByRole("region", { name: "Emissão automática de notas" });
    await within(auto).findByText("Emissão automática desligada.");
    await screen.findByText("Nenhuma pendência aberta.");
    await screen.findByText("A empresa ainda não configurou regras tributárias próprias.");
    await waitFor(() => expect(screen.getByLabelText("Senha do certificado")).toBeInTheDocument());
    await expectNoAxeViolations(document.body);
    setViewport(390);
    await expectNoAxeViolations(document.body);
  });
});

describe("a pergunta de CBS e IBS por fora na página inteira (REQ-R27-013)", () => {
  const QUESTION = "Sua empresa optou por pagar CBS e IBS fora da guia do Simples?";
  const abrir = async (regime: string) => {
    renderPage();
    const secao = await screen.findByRole("region", { name: "Regime tributário" });
    await within(secao).findByText(/Regime em vigor:/u);
    // Espera as outras seções acabarem de carregar: a pergunta não pode aparecer depois, em lugar nenhum da página.
    await waitFor(() => expect(screen.queryAllByText(/Carregando/u), regime).toHaveLength(0));
  };

  it.each([
    ["MEI", { regime: "mei", crt: "4" }],
    ["Lucro presumido", { regime: "lucro_presumido", crt: "3", pisCofinsRegime: "cumulativo", ibsCbsRegime: "regular" }],
    ["Lucro real", { regime: "lucro_real", crt: "3", pisCofinsRegime: "nao_cumulativo", ibsCbsRegime: "regular" }],
    ["Imune ou isenta", { regime: "imune_isenta", crt: "3", pisCofinsRegime: "cumulativo", ibsCbsRegime: "regular" }],
  ] as const)("%s: nenhuma seção mostra a pergunta nem o registro da opção", async (regime, overrides) => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile(overrides as Parameters<typeof makeProfile>[0])]);
    await abrir(regime);
    expect(screen.queryByRole("group", { name: QUESTION })).toBeNull();
    expect(screen.queryByText(/fora da guia/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar opção" })).toBeNull();
  });

  it("Simples: a pergunta aparece uma vez, com a data desde quando vale", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ regime: "simples_nacional", crt: "1" })]);
    await abrir("Simples");
    expect(screen.getAllByRole("group", { name: QUESTION })).toHaveLength(1);
  });
});
