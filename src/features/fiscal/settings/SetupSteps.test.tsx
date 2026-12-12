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

function renderSteps() {
  const establishment = makeEstablishment();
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
  it("emissor real em produção: diz que está tudo pronto para emitir em produção", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSteps();
    await waitFor(() => expect(banner()).toHaveTextContent("Tudo pronto para emitir em produção."));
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
