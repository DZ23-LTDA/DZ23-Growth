import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { RegimeSection } from "./RegimeSection";
import { ESTAB_MATRIZ, bindSettingsApi, makeProfile, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const regimeWrites = () => fake.writes.filter((write) => write.path === `/api/fiscal/profile/${ESTAB_MATRIZ}/regime`);

function renderSection() {
  return renderFiscal(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Sao_Paulo" }} />, "/dashboard/configuracoes/fiscal");
}

async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>, regime: string, validFrom: string, reason: string) {
  await user.selectOptions(await screen.findByLabelText("Regime a registrar"), regime);
  await user.clear(screen.getByLabelText("A partir de"));
  await user.type(screen.getByLabelText("A partir de"), validFrom);
  if (reason) await user.type(screen.getByLabelText("Motivo da mudança"), reason);
  await user.click(screen.getByRole("button", { name: "Registrar regime" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("RegimeSection — regime tributário por vigência (F4-I5)", () => {
  it("mostra o regime em vigor e o histórico de versões, da mais nova para a mais antiga", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", regime: "simples_nacional", validFrom: "2026-01-01", validTo: "2026-07-01", reason: "Abertura" }),
      makeProfile({ id: "p2", regime: "lucro_presumido", validFrom: "2026-07-01", validTo: null, reason: "Passou do limite do Simples" }),
    ]);
    renderSection();
    const section = await screen.findByRole("region", { name: "Regime tributário" });
    expect(await within(section).findByText(/Regime em vigor: Lucro presumido, desde 01\/07\/2026/u)).toBeInTheDocument();
    const history = within(section).getByRole("list", { name: "Histórico de regimes" });
    const items = within(history).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Lucro presumido");
    expect(items[0]).toHaveTextContent("a partir de 01/07/2026");
    expect(items[0]).toHaveTextContent("Passou do limite do Simples");
    expect(items[1]).toHaveTextContent("Simples Nacional");
    expect(items[1]).toHaveTextContent("de 01/01/2026 até 30/06/2026");
  });

  it("sem regime: mostra o aviso do servidor e deixa informar", async () => {
    fake.profiles.set(ESTAB_MATRIZ, []);
    renderSection();
    expect(await screen.findByText("Este estabelecimento ainda não tem regime tributário. Informe o regime e a data de início.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Histórico de regimes" })).toBeNull();
    expect(screen.getByRole("button", { name: "Registrar regime" })).toBeInTheDocument();
  });

  it("registra uma versão nova a partir de uma data; as anteriores ficam no histórico", async () => {
    const user = userEvent.setup();
    renderSection();
    await fillAndSubmit(user, "lucro_presumido", "2027-01-01", "Mudança de enquadramento em 2027");
    expect(await screen.findByRole("status")).toHaveTextContent("Regime registrado: Lucro presumido, a partir de 01/01/2027.");
    expect(regimeWrites()).toHaveLength(1);
    expect(regimeWrites()[0]!.body).toMatchObject({ regime: "lucro_presumido", validFrom: "2027-01-01", reason: "Mudança de enquadramento em 2027" });
    expect((regimeWrites()[0]!.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(16);
    const history = await screen.findByRole("list", { name: "Histórico de regimes" });
    expect(within(history).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText(/As notas de antes de 01\/01\/2027 não mudam/u)).toBeInTheDocument();
  });

  it("sem o motivo ou sem a data não chama o servidor", async () => {
    const user = userEvent.setup();
    renderSection();
    await fillAndSubmit(user, "lucro_real", "2027-01-01", "");
    expect(await screen.findByText("Informe o motivo da mudança.")).toBeInTheDocument();
    expect(regimeWrites()).toHaveLength(0);
    await user.clear(screen.getByLabelText("A partir de"));
    await user.type(screen.getByLabelText("Motivo da mudança"), "Mudança");
    await user.click(screen.getByRole("button", { name: "Registrar regime" }));
    expect(await screen.findByText("Informe a data em que o regime passa a valer.")).toBeInTheDocument();
    expect(regimeWrites()).toHaveLength(0);
  });

  it("recusa do servidor aparece como veio, com a chance de corrigir", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/profile/${ESTAB_MATRIZ}/regime`, () => {
      throw apiError(422, "FISCAL_PROFILE_INVALID", "A data de início não pode ser anterior à versão em vigor.");
    });
    renderSection();
    await fillAndSubmit(user, "lucro_real", "2025-01-01", "Correção");
    expect(await screen.findByRole("alert")).toHaveTextContent("A data de início não pode ser anterior à versão em vigor.");
    expect(screen.getByLabelText("Motivo da mudança")).toHaveValue("Correção");
  });

  it("sem permissão de editar: só leitura, sem formulário", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    expect(await screen.findByText(/Regime em vigor: Simples Nacional/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Registrar regime" })).toBeNull();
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

    it("o regime em vigor é lido no dia de Brasília e o formulário começa nele, não no dia do navegador", async () => {
      renderSection();
      expect(await screen.findByLabelText("A partir de")).toHaveValue("2026-12-10");
      const reads = (mockedApi as unknown as { get: { mock: { calls: unknown[][] } } }).get.mock.calls.filter((call) => /\/regime$/u.test(String(call[0])));
      expect(reads.length).toBeGreaterThan(0);
      for (const call of reads) expect((call[1] as { query?: { on?: string } } | undefined)?.query?.on).toBe("2026-12-10");
    });
  });

  it("sem violações de acessibilidade", async () => {
    renderSection();
    await screen.findByLabelText("Regime a registrar");
    await expectNoAxeViolations(document.body);
  });
});
