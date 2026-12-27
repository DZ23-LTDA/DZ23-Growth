import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { makeModels, renderFiscal } from "../test-utils";
import { ProviderSection } from "./ProviderSection";
import { ESTAB_MATRIZ, PREVIEW_HASH, bindSettingsApi, makeProfile, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
let fake: FakeSettings;

const activations = () => fake.writes.filter((write) => write.path === `/api/fiscal/profile/${ESTAB_MATRIZ}/activation`);
const previews = () => fake.writes.filter((write) => write.path === `/api/fiscal/profile/${ESTAB_MATRIZ}/activation/preview`);

function renderSection() {
  return renderFiscal(<ProviderSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Sao_Paulo" }} />, "/dashboard/configuracoes/fiscal");
}

async function openSwitch(user: ReturnType<typeof userEvent.setup>, name = "Trocar para produção") {
  await user.click(await screen.findByRole("button", { name }));
  return screen.findByRole("dialog", { name });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("ProviderSection — emissor e ambiente (F4-I5)", () => {
  it("mostra o emissor, o ambiente (homologação sem valor fiscal) sem mandar conectar nada", async () => {
    renderSection();
    const section = await screen.findByRole("region", { name: "Emissor e ambiente" });
    expect(await within(section).findByText("Ambiente: Homologação — as notas não têm valor fiscal.")).toBeInTheDocument();
    expect(within(section).getByText("Emissor pronto.")).toBeInTheDocument();
    expect(within(section).getByText("Reserva Focus NFe desligada.")).toBeInTheDocument();
    expect(within(section).queryByRole("link")).toBeNull();
    expect(section).not.toHaveTextContent(/open_notas|conecte|chave/iu);
  });

  it("F7-ON-AUTO: a reserva Focus NFe, quando ligada, continua com o caminho da conexão dela", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ fiscalProviderOverride: "focus_nfe", fiscalProviderModels: null, emissionEnvironment: "producao" })]);
    renderSection();
    expect(await screen.findByRole("link", { name: "Abrir a conexão da Focus NFe" })).toHaveAttribute("href", "/dashboard/configuracoes/integracoes");
    expect(screen.queryByText(/ainda não foi liberada/u)).toBeNull();
  });

  it.each([
    ["preparando", /Preparando o emissor\. .*não precisa fazer nada/u],
    ["demorando", /demorando mais que o normal .*não precisa fazer nada/u],
    ["falhou", /Não foi possível preparar o emissor/u],
  ] as const)("F7-ON-AUTO: emissor %s é dito em português simples", async (status, text) => {
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "real", simulated: false, setup: { status, production: { status: "aguardando_liberacao", released: [], missing: [] } } } });
    renderSection();
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it.each([
    ["aguardando", { status: "aguardando_liberacao", released: [], missing: [] }, /A emissão valendo ainda não foi liberada/u],
    ["vencida", { status: "nao_conferida", checkedAt: "2026-12-25T17:30:00.000Z", released: [], missing: [] }, /Não deu para conferir agora se a emissão valendo está liberada\. A última conferência foi em 25\/12\/2026 14:30\./u],
    ["nunca lida", { status: "nao_conferida", checkedAt: null, released: [], missing: [] }, /Não deu para conferir agora.*Ainda não houve nenhuma conferência/u],
    ["com item faltando", { status: "falta", released: [], missing: ["certificado digital A1 válido desta empresa"] }, /Falta: certificado digital A1 válido desta empresa\./u],
    ["liberada só para NF-e", { status: "liberada", released: ["nfe"], missing: [] }, /Emissão valendo liberada para: NF-e\./u],
  ] as const)("F7-ON-AUTO: produção confirmada e %s — a tela não promete nota valendo por conta própria", async (_name, production, text) => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "real", simulated: false, setup: { status: "pronto", production: { ...production, released: [...production.released], missing: [...production.missing] } } } });
    renderSection();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/as notas têm valor fiscal/u)).toBeNull();
    if (production.status !== "liberada") expect(screen.getByText(/podendo ser consultadas e canceladas/u)).toBeInTheDocument();
  });

  it("conexão feita pela empresa que parou: diz o que fazer e leva a Integrações, sem falar de produção", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "real", simulated: false,
      setup: { status: "atencao", attention: "propria", production: { status: "liberada", released: ["nfe"], missing: [] } } } });
    renderSection();
    expect(await screen.findByText(/teste a conexão e, se falhar de novo, informe a chave atual/u)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Abrir Integrações" })).toHaveAttribute("href", "/dashboard/configuracoes/integracoes");
    expect(screen.queryByText(/Emissor pronto|Emissão valendo liberada/u)).toBeNull();
  });

  it("empresa que emite só pela Focus NFe não vê o estado do emissor do DZ23", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ fiscalProviderOverride: "focus_nfe", fiscalProviderModels: null })]);
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "real", simulated: false, setup: { status: "falhou", production: { status: "aguardando_liberacao", released: [], missing: [] } } } });
    renderSection();
    expect(await screen.findByText("Reserva Focus NFe ligada: todos os modelos.")).toBeInTheDocument();
    expect(screen.queryByText(/Não foi possível preparar/u)).toBeNull();
  });

  it("emissor desligado ou em simulação é dito com todas as letras", async () => {
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "desligado", simulated: false } });
    const first = renderSection();
    expect(await screen.findByText(/O emissor de notas está desligado/u)).toBeInTheDocument();
    first.unmount();
    fake.models = makeModels("comercio", null, { provider: { id: "open_notas_br", mode: "simulador", simulated: true } });
    renderSection();
    expect(await screen.findByText(/Emissor em simulação: as notas não têm valor fiscal/u)).toBeInTheDocument();
  });

  it("reserva Focus ligada aparece como ligada, com os modelos", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ fiscalProviderOverride: "focus_nfe", fiscalProviderModels: ["nfe", "nfse"] })]);
    renderSection();
    expect(await screen.findByText(/Reserva Focus NFe ligada: NF-e, NFS-e municipal/u)).toBeInTheDocument();
  });

  it("quem só edita (contador) vê o ambiente, mas não a troca para produção", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"]] };
    renderSection();
    expect(await screen.findByText(/Ambiente: Homologação/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /produção/iu })).toBeNull();
    expect(screen.getByText(/Só quem aprova as configurações fiscais troca o ambiente/u)).toBeInTheDocument();
  });

  it("trocar para produção: mostra o que muda como o servidor diz e só confirma com a concordância marcada", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openSwitch(user);
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Primeira nota real do cliente");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    expect(await within(dialog).findByText("As notas emitidas a partir de 10/12/2026 passam a ter valor fiscal e vão para a SEFAZ de verdade.")).toBeInTheDocument();
    expect(within(dialog).getByText("Nota autorizada em produção só se desfaz por cancelamento dentro do prazo legal.")).toBeInTheDocument();
    expect(previews()).toHaveLength(1);
    expect(previews()[0]!.body).toMatchObject({ emissionEnvironment: "producao", reason: "Primeira nota real do cliente" });
    const confirm = within(dialog).getByRole("button", { name: "Confirmar produção" });
    expect(confirm).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: /Entendo que as notas passam a ter valor fiscal/u }));
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(activations()).toHaveLength(1));
    expect(activations()[0]!.body).toMatchObject({ emissionEnvironment: "producao", previewHash: PREVIEW_HASH, reason: "Primeira nota real do cliente" });
    expect((activations()[0]!.body as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(16);
    expect(await screen.findByText("Ambiente: Produção, confirmada por esta empresa.")).toBeInTheDocument();
    expect(await screen.findByRole("status")).toHaveTextContent("Ambiente alterado para Produção");
  });

  it("o motivo é obrigatório antes da prévia", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openSwitch(user);
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    expect(await within(dialog).findByText("Informe o motivo da troca.")).toBeInTheDocument();
    expect(previews()).toHaveLength(0);
  });

  it("prévia vencida: avisa, e Ver a prévia de novo traz a prévia atual com a confirmação de volta ao zero", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openSwitch(user);
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Virada");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Entendo que as notas passam a ter valor fiscal/u }));
    fake.expectedHash = "b".repeat(64);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar produção" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("O perfil mudou depois da prévia");
    await user.click(within(alert).getByRole("button", { name: "Ver a prévia de novo" }));
    await waitFor(() => expect(previews()).toHaveLength(2));
    const again = await within(dialog).findByRole("checkbox", { name: /Entendo que as notas passam a ter valor fiscal/u });
    expect(again).not.toBeChecked();
    await user.click(again);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar produção" }));
    await waitFor(() => expect(activations()).toHaveLength(2));
    expect((activations()[1]!.body as { previewHash: string }).previewHash).toBe("b".repeat(64));
    expect(await screen.findByText("Ambiente: Produção, confirmada por esta empresa.")).toBeInTheDocument();
  });

  it("em produção oferece voltar para homologação, sem a concordância de valor fiscal", async () => {
    const user = userEvent.setup();
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ emissionEnvironment: "producao" })]);
    renderSection();
    const dialog = await openSwitch(user, "Voltar para homologação");
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Testes de novo leiaute");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    expect(await within(dialog).findByText(/voltam a ser de homologação, sem valor fiscal/u)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Confirmar homologação" }));
    await waitFor(() => expect(activations()).toHaveLength(1));
    expect(activations()[0]!.body).toMatchObject({ emissionEnvironment: "homologacao" });
  });

  it("erro do servidor na prévia: mostra o motivo e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/profile/${ESTAB_MATRIZ}/activation/preview`, () => {
      throw apiError(409, "FISCAL_PROFILE_UNCHANGED", "Nada muda: o estabelecimento já está neste ambiente.");
    });
    renderSection();
    const dialog = await openSwitch(user);
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Virada");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Nada muda: o estabelecimento já está neste ambiente.");
    expect(within(dialog).getByRole("button", { name: "Ver o que muda" })).toBeEnabled();
  });

  it("erro ao ler o perfil: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set(`GET /api/fiscal/profile/${ESTAB_MATRIZ}/regime`, () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText(/Ambiente: Homologação/u)).toBeInTheDocument();
  });

  it("erro ao ler o emissor: mostra o problema com Tentar de novo e esconde a troca de ambiente até dar certo", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/fiscal/v2/models", () => {
      throw apiError(500, "INTERNAL", "Erro interno do servidor.");
    });
    renderSection();
    expect(await screen.findByText("Erro interno do servidor.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Trocar para produção" })).toBeNull();
    fake.forced.clear();
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByText("Emissor pronto.")).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Trocar para produção" })).toBeInTheDocument();
  });

  it("enquanto o emissor carrega não oferece a troca de ambiente", async () => {
    fake.forced.set("GET /api/fiscal/v2/models", () => new Promise(() => {}));
    renderSection();
    expect(await screen.findByText(/Ambiente: Homologação/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Trocar para produção" })).toBeNull();
  });

  it("a nova prévia limpa a antiga: sem o que muda nem Confirmar, e o botão de ver a prévia fica desabilitado enquanto carrega", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openSwitch(user);
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Virada");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Entendo que as notas passam a ter valor fiscal/u }));
    fake.expectedHash = "b".repeat(64);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar produção" }));
    const alert = await within(dialog).findByRole("alert");
    // Prévia vencida: a antiga não pode continuar na tela com o botão de confirmar.
    expect(within(dialog).queryByRole("region", { name: "O que muda" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Confirmar produção" })).toBeNull();
    fake.forced.set(`POST /api/fiscal/profile/${ESTAB_MATRIZ}/activation/preview`, () => new Promise(() => {}));
    const again = within(alert).getByRole("button", { name: "Ver a prévia de novo" });
    await user.click(again);
    await waitFor(() => expect(previews()).toHaveLength(2));
    expect(within(dialog).queryByRole("region", { name: "O que muda" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Confirmar produção" })).toBeNull();
    // Só sobra o botão do rodapé, e ele fica desabilitado até a nova prévia chegar.
    expect(within(dialog).getByRole("button", { name: "Ver o que muda" })).toBeDisabled();
    expect(activations()).toHaveLength(1);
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

    it("o perfil é lido e a troca começa pelo dia de Brasília, não pelo do navegador", async () => {
      const user = userEvent.setup();
      renderSection();
      const dialog = await openSwitch(user);
      expect(within(dialog).getByLabelText("A partir de")).toHaveValue("2026-12-10");
      const reads = (mockedApi as unknown as { get: { mock: { calls: unknown[][] } } }).get.mock.calls.filter((call) => /\/regime$/u.test(String(call[0])));
      expect(reads.length).toBeGreaterThan(0);
      for (const call of reads) expect((call[1] as { query?: { on?: string } } | undefined)?.query?.on).toBe("2026-12-10");
    });
  });

  it("sem violações de acessibilidade (tela e janela de confirmação)", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByText(/Ambiente: Homologação/u);
    await expectNoAxeViolations(document.body);
    const dialog = await openSwitch(user);
    await user.type(within(dialog).getByLabelText("Motivo da troca"), "Virada");
    await user.click(within(dialog).getByRole("button", { name: "Ver o que muda" }));
    await within(dialog).findByRole("checkbox", { name: /Entendo que as notas passam a ter valor fiscal/u });
    await expectNoAxeViolations(document.body);
  });
});
