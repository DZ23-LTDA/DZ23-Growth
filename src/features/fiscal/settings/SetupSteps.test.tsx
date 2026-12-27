import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { FakeAccessOptions } from "@/test/access";
import { setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import { ESTAB_MATRIZ, bindSettingsApi, makeCertificate, makeEstablishment, makeProfile, makeStatus, newSettingsFake, type FakeSettings } from "./settings-test-support";
import { SetupSteps } from "./SetupSteps";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

function renderSteps(overrides: Parameters<typeof makeEstablishment>[0] = {}) {
  const establishment = makeEstablishment(overrides);
  return renderFiscal(<SetupSteps establishments={[establishment]} establishment={establishment} />, "/dashboard/configuracoes/fiscal");
}

const banner = () => screen.getByRole("status", { name: "Situação da configuração" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  fake.statuses.set(ESTAB_MATRIZ, makeStatus({ certificate: makeCertificate(), daysToExpire: 200 }));
  bindSettingsApi(mockedApi, fake);
});

describe("SetupSteps — emissor em simulação não é emissor pronto", () => {
  const ready = (status: "liberada" | "aguardando_liberacao") => ({ id: "open_notas_br", mode: "real" as const, simulated: false,
    setup: { status: "pronto" as const, production: { status, released: status === "liberada" ? ["nfe"] : [], missing: [] } } });

  it("F7-ON-AUTO: produção confirmada e ainda não liberada não vira \"tudo pronto\"", async () => {
    fake.models = makeModels("comercio", null, { provider: ready("aguardando_liberacao") });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("A emissão valendo ainda não foi liberada."));
    expect(banner()).not.toHaveTextContent(/Tudo pronto/u);
  });

  it.each([["preparando", "Preparando o emissor."], ["demorando", "O emissor está demorando mais que o normal"]] as const)("F7-ON-AUTO: emissor %s é espera, não tarefa da pessoa", async (status, text) => {
    fake.models = makeModels("comercio", null, { provider: { ...ready("aguardando_liberacao"), setup: { ...ready("aguardando_liberacao").setup, status } } });
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent(text));
    expect(banner()).not.toHaveTextContent(/Falta configurar/u);
  });

  it("emissor real em produção: diz quais tipos de nota já saem valendo e quais ainda não", async () => {
    fake.models = makeModels("comercio", null, { provider: ready("liberada"), primary: ["nfe", "nfce"], more: [] });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("Tudo pronto para emitir em produção: NF-e. Ainda sem liberação para valer: NFC-e."));
  });

  it("produção liberada só para um tipo que a empresa não usa não é \"tudo pronto\"", async () => {
    fake.models = makeModels("comercio", null, { provider: ready("liberada"), primary: ["nfse"], more: [] });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("A emissão valendo ainda não foi liberada."));
    expect(banner()).not.toHaveTextContent(/Tudo pronto/u);
  });

  it("filial em produção: a liberação foi conferida só para a matriz e a tela diz isso", async () => {
    fake.models = makeModels("comercio", null, { provider: ready("liberada") });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps({ isHeadOffice: false });
    await waitFor(() => expect(banner()).toHaveTextContent(/conferida só para a matriz/u));
    expect(banner()).not.toHaveTextContent(/Tudo pronto/u);
  });

  it.each([
    ["propria", /A conexão que a sua empresa fez com o emissor não está funcionando\. Abra Integrações/u],
    ["dz23", /precisa de atenção do DZ23.*Fale com o suporte/u],
  ] as const)("conexão %s que parou: o passo pede atenção, nunca \"pronto\" nem \"preparando\"", async (attention, text) => {
    fake.models = makeModels("comercio", null, { provider: { ...ready("aguardando_liberacao"), setup: { ...ready("aguardando_liberacao").setup, status: "atencao", attention } } });
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("Falta configurar: Emissor e ambiente."));
    const step = screen.getByRole("link", { name: "Emissor e ambiente" }).closest("li")!;
    expect(step).toHaveTextContent(text);
    expect(step).not.toHaveTextContent(/Emissor pronto|Preparando/u);
  });

  it.each([
    ["todos os modelos", null],
    ["cada modelo da empresa na lista", ["nfe", "nfce"]],
  ])("empresa que emite só pela Focus NFe (%s) não lê que falta configurar o emissor do DZ23", async (_name, models) => {
    fake.models = makeModels("comercio", null, { primary: ["nfe"], more: ["nfce"], provider: { ...ready("aguardando_liberacao"), setup: { ...ready("aguardando_liberacao").setup, status: "falhou" } } });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao", fiscalProviderOverride: "focus_nfe", fiscalProviderModels: models })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("O cadastro está completo. As notas deste estabelecimento saem pela Focus NFe. Confira a conexão dela em Integrações."));
    expect(banner()).not.toHaveTextContent(/Falta configurar|Tudo pronto/u);
  });

  it.each([
    ["modo simulador", { id: "open_notas_br", mode: "simulador", simulated: true }],
    ["marcado como simulado", { id: "open_notas_br", mode: "real", simulated: true }],
  ] as const)("emissor %s com perfil de produção: o passo não vira Pronto e o aviso não afirma produção pronta", async (_name, provider) => {
    fake.models = makeModels("comercio", null, { provider: { ...provider } });
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent(/simulação/u));
    expect(banner()).not.toHaveTextContent(/Tudo pronto/u);
    const emissor = screen.getByRole("link", { name: "Emissor e ambiente" }).closest("li")!;
    expect(emissor).toHaveTextContent(/em simulação/iu);
    expect(emissor).not.toHaveTextContent(/Pronto/u);
  });
});
