/**
 * R27-A5 — "Simples por fora": a pergunta de CBS e IBS dentro ou fora da guia, na seção do regime.
 * O servidor é falso (o mesmo das outras seções) e grava como o real: guarda a opção, confere a versão vista e responde o estado da trava.
 */
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, ok, setViewport } from "@/test/parties";

import { renderFiscal } from "../test-utils";
import { RegimeSection } from "./RegimeSection";
import { ESTAB_MATRIZ, applyRegimeChange, bindSettingsApi, makeProfile, newSettingsFake, type FakeSettings } from "./settings-test-support";

import type { FiscalProfileVersion } from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0];
const REGIME_PATH = `/api/fiscal/profile/${ESTAB_MATRIZ}/regime`;
let fake: FakeSettings;

const regimeWrites = () => fake.writes.filter((write) => write.path === REGIME_PATH);
const optionWrites = () => regimeWrites().filter((write) => "ibsCbsRegime" in write.body);

type Body = { regime: string; validFrom: string; reason: string; ibsCbsRegime?: string; idempotencyKey: string };

/** O mesmo servidor falso das outras seções, com a gravação demorada (`gate`) ou recusada (`fail`). */
function emulateRegimeServer(options: { gate?: Promise<void>; fail?: () => never } = {}) {
  fake.forced.set(`POST ${REGIME_PATH}`, () => {
    const body = fake.writes.at(-1)!.body;
    const run = () => {
      if (options.fail) options.fail();
      return ok({ profile: applyRegimeChange(fake, ESTAB_MATRIZ, body) });
    };
    return options.gate ? options.gate.then(run) : run();
  });
}

function renderSection() {
  return renderFiscal(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Sao_Paulo" }} />, "/dashboard/configuracoes/fiscal");
}

const QUESTION = "Sua empresa optou por pagar CBS e IBS fora da guia do Simples?";
const panel = async () => within(await screen.findByRole("group", { name: QUESTION }).then((group) => group.closest("form")!));
const radio = (name: string) => screen.getByRole("radio", { name });
/** O aviso do estado da trava já chegou do servidor (a análise de acessibilidade tem de incluir ele). */
const releaseNoteShown = () => screen.findByText(/a nota (com data )?de 2027 .*(fica travada no|ainda não sai pelo) DZ23/u);
/** Os cartões de semestre: o rótulo é o nome acessível; "já em vigor" e "regra ainda não confirmada" vêm como descrição. */
const semesters = () => within(screen.getByRole("group", { name: "Vale a partir de" })).getAllByRole("radio") as HTMLInputElement[];
const semester = (start: string) => semesters().find((item) => item.value === start)!;
const NAO = "Não, tudo na guia (o mais comum)";
const SIM = "Sim, por fora";
const ENTENDI = "Entendi: marcar aqui só registra a escolha. A escolha de verdade é feita no site da Receita.";

async function chooseAndSubmit(user: ReturnType<typeof userEvent.setup>, choice: string, options: { semester?: string; note?: string; confirm?: boolean } = {}) {
  await screen.findByRole("group", { name: QUESTION });
  await user.click(radio(choice));
  if (options.semester) await user.click(semester(options.semester));
  if (options.note) await user.type(screen.getByLabelText("Observação (opcional)"), options.note);
  if (options.confirm !== false) await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
  await user.click(screen.getByRole("button", { name: "Registrar opção" }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  // 10/12/2026, 12h em Brasília: depois do prazo da Receita (30/10/2026) e antes de 2027.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-10T15:00:00.000Z"));
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("R27-A5 — quem vê a pergunta", () => {
  it("Simples Nacional vê a pergunta com as duas respostas e 'tudo na guia' marcada", async () => {
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    expect(radio(NAO)).toBeChecked();
    expect(radio(SIM)).not.toBeChecked();
    expect(screen.getByRole("heading", { name: "CBS e IBS: dentro da guia ou por fora" })).toBeInTheDocument();
  });

  it("Simples acima do limite (sublimite) também vê a pergunta", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ regime: "simples_excesso_sublimite", crt: "2" })]);
    renderSection();
    expect(await screen.findByRole("group", { name: QUESTION })).toBeInTheDocument();
    expect(screen.getByText(/regime de excesso de sublimite do Simples: a regra de CBS e IBS é outra/u)).toBeInTheDocument();
  });

  it.each([
    ["MEI", { regime: "mei", crt: "4" }],
    ["Lucro presumido", { regime: "lucro_presumido", crt: "3", pisCofinsRegime: "cumulativo", ibsCbsRegime: "regular" }],
    ["Lucro real", { regime: "lucro_real", crt: "3", pisCofinsRegime: "nao_cumulativo", ibsCbsRegime: "regular" }],
    ["Imune ou isenta", { regime: "imune_isenta", crt: "3", pisCofinsRegime: "cumulativo", ibsCbsRegime: "regular" }],
  ] as const)("%s não vê a pergunta nem nada sobre por fora", async (_name, overrides) => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile(overrides as Partial<FiscalProfileVersion>)]);
    renderSection();
    await screen.findByText(/Regime em vigor:/u);
    expect(screen.queryByRole("group", { name: QUESTION })).toBeNull();
    expect(screen.queryByText(/fora da guia/u)).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar opção" })).toBeNull();
  });

  it("sem regime cadastrado não há pergunta", async () => {
    fake.profiles.set(ESTAB_MATRIZ, []);
    renderSection();
    await screen.findByText(/ainda não tem regime tributário/u);
    expect(screen.queryByRole("group", { name: QUESTION })).toBeNull();
  });
});

describe("R27-A5 — explicação em linguagem simples", () => {
  it("explica 'dentro da guia' e 'por fora', quando perguntar ao contador e onde a escolha é feita", async () => {
    renderSection();
    const form = await panel();
    expect(form.getByText(/CBS e IBS \(impostos novos sobre o consumo\)/u)).toBeInTheDocument();
    expect(form.getByText(/Dentro da guia \(o mais comum\)/u)).toBeInTheDocument();
    expect(form.getByText(/Por fora:/u)).toBeInTheDocument();
    expect(form.getByText(/Vale perguntar ao seu contador/u)).toBeInTheDocument();
    const portal = form.getByRole("link", { name: /Portal do Simples Nacional/u });
    expect(portal).toHaveAttribute("href", expect.stringMatching(/^https:\/\/www8\.receita\.fazenda\.gov\.br\//u));
    expect(portal).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(form.getByText(/Marcar aqui só registra a escolha para o DZ23; não faz a escolha na Receita/u)).toBeInTheDocument();
  });

  it("diz que a opção vale por semestre e que mudar não altera nota já emitida", async () => {
    renderSection();
    const form = await panel();
    expect(form.getByText(/vale por semestre/u)).toBeInTheDocument();
    expect(form.getByText(/nunca altera uma nota que já foi emitida/u)).toBeInTheDocument();
  });
});

describe("R27-A5 — vigência por semestre", () => {
  it("só oferece 1º de janeiro e 1º de julho, e nada antes de 2027", async () => {
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    const options = semesters();
    const dates = options.map((option) => option.value);
    expect(dates).toEqual(["2027-01-01", "2027-07-01", "2028-01-01", "2028-07-01"]);
    expect(options[0]).toHaveAccessibleName("1º semestre de 2027 (a partir de 01/01/2027)");
    expect(options[1]).toHaveAccessibleName("2º semestre de 2027 (a partir de 01/07/2027)");
    expect(options[2]).toHaveAccessibleDescription("regra ainda não confirmada");
    expect(options[0]).not.toHaveAccessibleDescription(/confirmada|em vigor/u);
    expect(dates.every((date) => /-(01-01|07-01)$/u.test(date))).toBe(true);
    expect(options[0]).toBeChecked();
  });

  it("depois de julho de 2027, oferece o semestre em curso (já em vigor) e os seguintes, não os que passaram", async () => {
    vi.setSystemTime(new Date("2027-08-10T15:00:00.000Z"));
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    const options = semesters();
    expect(options[0]!.value).toBe("2027-07-01");
    expect(options[0]).toHaveAccessibleName("2º semestre de 2027 (a partir de 01/07/2027)");
    expect(options[0]).toHaveAccessibleDescription("já em vigor");
    expect(options.map((option) => option.value)).not.toContain("2027-01-01");
  });

  it("JUNCAO-F6-R27: o semestre em curso é o do fuso do ESTABELECIMENTO, e a virada com a tela aberta troca o semestre sem perder o digitado", async () => {
    const user = userEvent.setup();
    // 30/06/2027 23h30 em Manaus; em Brasília já é 01/07/2027 00h30.
    vi.setSystemTime(new Date("2027-07-01T03:30:00.000Z"));
    renderFiscal(<RegimeSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz", timeZone: "America/Manaus" }} />, "/dashboard/configuracoes/fiscal");
    await screen.findByRole("group", { name: QUESTION });
    expect(semesters()[0]!.value).toBe("2027-01-01");
    expect(semesters()[0]).toBeChecked();
    await user.click(radio(SIM));
    await user.type(screen.getByLabelText("Observação (opcional)"), "conferido SINTETICO");
    // Uma hora depois já é 01/07/2027 em Manaus: a tela volta a ficar em foco e refaz a conta do dia.
    vi.setSystemTime(new Date("2027-07-01T04:30:00.000Z"));
    fireEvent.focus(window);
    await waitFor(() => expect(semesters()[0]!.value).toBe("2027-07-01"));
    expect(semesters()[0]).toBeChecked();
    expect(screen.getByLabelText("Observação (opcional)")).toHaveValue("conferido SINTETICO");
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    await waitFor(() => expect(optionWrites()).toHaveLength(1));
    expect(optionWrites()[0]!.body).toMatchObject({ validFrom: "2027-07-01", ibsCbsRegime: "simples_hibrido" });
  });

  it("semestre depois de 2027: avisa que a regra não está confirmada, sem bloquear", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    expect(screen.queryByText(/ainda não está confirmada/u)).toBeNull();
    await user.click(semester("2028-01-01"));
    expect(await screen.findByText(/A regra de semestres depois de 2027 ainda não está confirmada/u)).toBeInTheDocument();
    await user.click(radio(SIM));
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    await waitFor(() => expect(optionWrites()).toHaveLength(1));
    expect(optionWrites()[0]!.body).toMatchObject({ validFrom: "2028-01-01", ibsCbsRegime: "simples_hibrido" });
  });

  it("avisa, sem bloquear, que o prazo da Receita, até 30/10/2026, já passou quando a opção começa em 01/01/2027", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    expect(await screen.findByText(/O prazo da Receita para valer a partir de 01\/01\/2027 foi até 30\/10\/2026.*CNPJ aberto depois dele, até 31\/12\/2026/u)).toBeInTheDocument();
    await user.click(semester("2027-07-01"));
    expect(await screen.findByText(/A opção que vale a partir de 01\/07\/2027 é feita de 01\/03\/2027 a 31\/03\/2027/u)).toBeInTheDocument();
    expect(screen.queryByText(/foi até 30\/10\/2026/u)).toBeNull();
  });

  it("no último dia do prazo, 30/10/2026, a escolha ainda está aberta", async () => {
    const user = userEvent.setup();
    vi.setSystemTime(new Date("2026-10-30T15:00:00.000Z"));
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    expect(await screen.findByText(/O prazo da Receita para valer a partir de 01\/01\/2027 vai de 01\/09\/2026 a 30\/10\/2026\./u)).toBeInTheDocument();
  });

  it("antes do início da cobrança, diz desde quando CBS e IBS por fora são cobrados e que a opção de 2026 continua valendo; depois, não diz mais", async () => {
    vi.setSystemTime(new Date("2027-02-28T15:00:00.000Z"));
    const view = renderSection();
    expect(await screen.findByText("CBS e IBS por fora só são cobrados desde 01/03/2027. A opção feita em 2026 continua valendo; os efeitos dela ficam suspensos até 28/02/2027.")).toBeInTheDocument();
    expect(semesters()[0]).toHaveAccessibleDescription("semestre em curso; cobrança desde 01/03/2027");
    view.unmount();
    vi.setSystemTime(new Date("2027-03-01T15:00:00.000Z"));
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    expect(screen.queryByText(/só são cobrados desde/u)).toBeNull();
    expect(semesters()[0]).toHaveAccessibleDescription("já em vigor");
  });

  it("na data escolhida a empresa não é do Simples: explica e não envia nada", async () => {
    const user = userEvent.setup();
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", validFrom: "2026-01-01", validTo: "2027-07-01" }),
      makeProfile({ id: "p2", regime: "lucro_presumido", crt: "3", pisCofinsRegime: "cumulativo", ibsCbsRegime: "regular", validFrom: "2027-07-01", validTo: null }),
    ]);
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    await user.click(semester("2027-07-01"));
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    expect(await screen.findByText(/Nesta data a empresa não está no Simples Nacional, então esta escolha não se aplica/u)).toBeInTheDocument();
    expect(regimeWrites()).toHaveLength(0);
  });
});

describe("R27-A5 — nota de 2027 travada para quem optou por fora", () => {
  it("o aviso aparece só com 'Sim, por fora' e vem ANTES do botão de registrar", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    expect(screen.queryByText(/fica travada no DZ23/u)).toBeNull();
    await user.click(radio(SIM));
    const warning = await screen.findByText(/Por enquanto, a nota de 2027 de quem optou por fora fica travada no DZ23/u);
    const container = warning.closest("[role='note']") as HTMLElement;
    expect(container).not.toBeNull();
    expect(container).toHaveTextContent(/antes de usar um número da sua série/u);
    expect(container).toHaveTextContent(/Emita a nota por outro sistema autorizado e avise o seu contador/u);
    expect(container).toHaveTextContent(/Notas com data até 31\/12\/2026 continuam saindo/u);
    expect(container).toHaveTextContent(/não há como liberar por esta tela/u);
    const button = screen.getByRole("button", { name: "Registrar opção" });
    expect(container.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(radio(NAO));
    expect(screen.queryByText(/fica travada no DZ23/u)).toBeNull();
  });

  it("quem já está registrado por fora vê o aviso fora do formulário, inclusive sem permissão de editar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", validFrom: "2026-01-01", validTo: "2027-01-01" }),
      makeProfile({ id: "p2", ibsCbsRegime: "simples_hibrido", validFrom: "2027-01-01", validTo: null }),
    ]);
    renderSection();
    expect(await screen.findByText(/Por enquanto, a nota de 2027 de quem optou por fora fica travada no DZ23/u)).toBeInTheDocument();
  });
});

describe("JUNCAO-R27-W1 — o estado da trava vem do servidor", () => {
  const RELEASE_PATH = `/api/fiscal/profile/${ESTAB_MATRIZ}/release`;
  const releaseQueries = () => (mockedApi as unknown as { get: { mock: { calls: unknown[][] } } }).get.mock.calls.filter((call) => String(call[0]) === RELEASE_PATH).map((call) => (call[1] as { query: Record<string, string> }).query);

  it("pergunta pela data e pela opção escolhidas, sem gravar, e mostra o motivo e o que fazer como o servidor escreveu", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    await user.click(semester("2027-07-01"));
    const note = (await screen.findByText(/fica travada no DZ23/u)).closest("[role='note']") as HTMLElement;
    expect(note).toHaveTextContent("ainda não sai pelo DZ23 para empresa do Simples Nacional que paga CBS e IBS por fora da guia");
    expect(releaseQueries()).toContainEqual({ on: "2027-07-01", ibsCbsRegime: "simples_hibrido" });
    expect(regimeWrites()).toHaveLength(0);
  });

  it("o servidor diz que liberou: nenhum aviso de nota travada", async () => {
    const user = userEvent.setup();
    fake.releaseOpen = true;
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    await waitFor(() => expect(releaseQueries()).toContainEqual({ on: "2027-01-01", ibsCbsRegime: "simples_hibrido" }));
    await waitFor(() => expect(screen.queryByText(/Conferindo se a nota/u)).toBeNull());
    expect(screen.queryByText(/travada no DZ23/u)).toBeNull();
    expect(screen.queryByText(/ainda não sai pelo DZ23/u)).toBeNull();
  });

  it("com tudo na guia a nota de 2027 também está travada, e a tela não esconde", async () => {
    renderSection();
    const note = (await screen.findByText(/Mesmo com tudo na guia, a nota com data de 2027 ainda não sai pelo DZ23/u)).closest("[role='note']") as HTMLElement;
    expect(note).toHaveTextContent("empresa do Simples Nacional que paga tudo na guia única");
    expect(note.compareDocumentPosition(screen.getByRole("button", { name: "Registrar opção" })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("não deu para conferir: diz isso, nunca que está liberada, e Tentar de novo confere", async () => {
    const user = userEvent.setup();
    let answer: () => unknown = () => { throw apiError(500, "INTERNAL", "O servidor não respondeu."); };
    fake.forced.set(`GET ${RELEASE_PATH}`, () => answer());
    renderSection();
    expect(await screen.findByText(/Não deu para conferir se a nota de 2027 já sai pelo DZ23/u)).toBeInTheDocument();
    answer = () => ok({ release: { on: "2027-01-01", startsOn: "2027-01-01", taxpayer: "simples_guia_unica", models: [], message: null, nextStep: null }, missing: null });
    await user.click(screen.getByRole("button", { name: "Conferir de novo" }));
    // Resposta sem o estado também não vira "liberada".
    expect(await screen.findByText(/Não deu para conferir se a nota de 2027 já sai pelo DZ23/u)).toBeInTheDocument();
    // Nem a resposta vazia (sem regime na data): FIX-R27-W1, antes o aviso sumia da tela.
    answer = () => ok({ release: null, missing: { code: "FISCAL_PROFILE_MISSING", message: "Sem regime na data." } });
    await user.click(screen.getByRole("button", { name: "Conferir de novo" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Conferir de novo" })).toBeEnabled());
    expect(await screen.findByText(/Não deu para conferir se a nota de 2027 já sai pelo DZ23/u)).toBeInTheDocument();
    fake.forced.delete(`GET ${RELEASE_PATH}`);
    await user.click(screen.getByRole("button", { name: "Conferir de novo" }));
    expect(await screen.findByText(/Mesmo com tudo na guia, a nota com data de 2027 ainda não sai pelo DZ23/u)).toBeInTheDocument();
  });
});

describe("JUNCAO-R27-W1 — o servidor confere a versão que a tela mostrava", () => {
  it("as duas gravações levam o id da versão que cobre a data; sem versão na data, null", async () => {
    const user = userEvent.setup();
    renderSection();
    await chooseAndSubmit(user, SIM);
    await waitFor(() => expect(optionWrites()).toHaveLength(1));
    expect(optionWrites()[0]!.body.expectedVersionId).toBe("perfil-1");
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ id: "p-2027", validFrom: "2027-01-01" })]);
    const form = within(await screen.findByRole("form", { name: "Registrar regime" }));
    await user.type(form.getByLabelText("Motivo da mudança"), "Cadastro atrasado");
    await user.click(form.getByRole("button", { name: "Registrar regime" }));
    await waitFor(() => expect(regimeWrites()).toHaveLength(2));
    // A tela ainda mostrava a versão de 2026: é ela que vai, e o servidor recusa.
    expect(regimeWrites()[1]!.body.expectedVersionId).toBe("perfil-1-ate-2027-01-01");
    expect(await screen.findByRole("alert")).toHaveTextContent("mudou enquanto você preenchia. Nada foi gravado");
    expect(form.getByLabelText("Motivo da mudança")).toHaveValue("Cadastro atrasado");
  });

  it("outra pessoa grava entre a conferência e o envio: o servidor recusa, a tela mostra a situação nova e guarda o digitado", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST ${REGIME_PATH}`, () => {
      fake.forced.delete(`POST ${REGIME_PATH}`);
      const body = fake.writes.at(-1)!.body;
      applyRegimeChange(fake, ESTAB_MATRIZ, { regime: "simples_nacional", validFrom: "2027-01-01", ibsCbsRegime: "simples_hibrido", reason: "Outra pessoa" });
      return ok({ profile: applyRegimeChange(fake, ESTAB_MATRIZ, body) });
    });
    renderSection();
    await chooseAndSubmit(user, SIM, { note: "Minha observação" });
    expect(await screen.findByRole("alert")).toHaveTextContent("mudou enquanto você preenchia. Nada foi gravado");
    expect(screen.getByLabelText("Observação (opcional)")).toHaveValue("Minha observação");
    const history = await screen.findByRole("list", { name: "Histórico da opção de CBS e IBS" });
    await waitFor(() => expect(within(history).getAllByRole("listitem")[0]).toHaveTextContent("Por fora — a partir de 01/01/2027"));
  });
});

describe("R27-A5 — registrar a opção", () => {
  it("grava a opção por fora com a data do semestre, o regime da data e uma chave de envio", async () => {
    const user = userEvent.setup();
    renderSection();
    await chooseAndSubmit(user, SIM, { note: "Fiz a opção no portal em setembro" });
    expect(await screen.findByRole("status")).toHaveTextContent("Opção registrada: por fora, a partir de 01/01/2027. As notas já emitidas não mudam.");
    expect(optionWrites()).toHaveLength(1);
    const body = optionWrites()[0]!.body as unknown as Body;
    expect(body).toMatchObject({ regime: "simples_nacional", ibsCbsRegime: "simples_hibrido", validFrom: "2027-01-01" });
    expect(body.reason).toContain("Opção de CBS e IBS: por fora");
    expect(body.reason).toContain("Fiz a opção no portal em setembro");
    expect(body.idempotencyKey.length).toBeGreaterThanOrEqual(16);
    const history = await screen.findByRole("list", { name: "Histórico da opção de CBS e IBS" });
    const items = within(history).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Por fora — a partir de 01/01/2027");
    expect(items[1]).toHaveTextContent("Tudo na guia do Simples — de 01/01/2026 até 31/12/2026");
  });

  it("voltar para 'tudo na guia' grava a opção 'simples'", async () => {
    const user = userEvent.setup();
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", validFrom: "2026-01-01", validTo: "2027-01-01" }),
      makeProfile({ id: "p2", ibsCbsRegime: "simples_hibrido", validFrom: "2027-01-01", validTo: null }),
    ]);
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    expect(radio(SIM)).toBeChecked();
    await user.click(semester("2027-07-01"));
    await user.click(radio(NAO));
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Opção registrada: tudo na guia, a partir de 01/07/2027.");
    expect(optionWrites()[0]!.body).toMatchObject({ validFrom: "2027-07-01", ibsCbsRegime: "simples" });
  });

  it("sem marcar que entendeu que a escolha é na Receita, não envia", async () => {
    const user = userEvent.setup();
    renderSection();
    await chooseAndSubmit(user, SIM, { confirm: false });
    expect(await screen.findByText("Marque que você entendeu que a escolha de verdade é feita no site da Receita.")).toBeInTheDocument();
    expect(regimeWrites()).toHaveLength(0);
  });
});

describe("R27-A5 — todos os estados", () => {
  it("carregando: mostra que está carregando e não mostra a pergunta", async () => {
    fake.forced.set(`GET ${REGIME_PATH}`, () => new Promise(() => undefined));
    renderSection();
    expect(await screen.findByText("Carregando o regime…")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: QUESTION })).toBeNull();
  });

  it("erro ao ler: diz o que houve e Tentar de novo carrega a pergunta", async () => {
    const user = userEvent.setup();
    let fail = true;
    fake.forced.set(`GET ${REGIME_PATH}`, () => {
      if (fail) throw apiError(500, "INTERNAL", "O servidor não respondeu.");
      return ok({ profile: makeProfile(), versions: [makeProfile()], missing: null });
    });
    renderSection();
    expect(await screen.findByText("Não foi possível carregar")).toBeInTheDocument();
    fail = false;
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("group", { name: QUESTION })).toBeInTheDocument();
  });

  it("salvando: botão ocupado, 'Salvando…', e um segundo clique não envia de novo", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    emulateRegimeServer({ gate });
    renderSection();
    await chooseAndSubmit(user, SIM);
    const button = await screen.findByRole("button", { name: /Salvando/u });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    await user.click(button);
    expect(optionWrites()).toHaveLength(1);
    release();
    expect(await screen.findByRole("status")).toHaveTextContent("Opção registrada");
    expect(optionWrites()).toHaveLength(1);
  });

  it("recusa do servidor: mostra a mensagem como veio e mantém tudo o que foi digitado", async () => {
    const user = userEvent.setup();
    emulateRegimeServer({ fail: () => { throw apiError(422, "FISCAL_PROFILE_INVALID", "Perfil fiscal: a opção não combina com o regime desta data."); } });
    renderSection();
    await chooseAndSubmit(user, SIM, { semester: "2027-07-01", note: "Texto que não pode sumir" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Perfil fiscal: a opção não combina com o regime desta data.");
    expect(radio(SIM)).toBeChecked();
    expect(semester("2027-07-01")).toBeChecked();
    expect(screen.getByLabelText("Observação (opcional)")).toHaveValue("Texto que não pode sumir");
    expect(screen.getByRole("checkbox", { name: ENTENDI })).toBeChecked();
    expect(screen.getByRole("button", { name: "Registrar opção" })).toBeEnabled();
  });

  it("conflito de versão: outra pessoa mudou a opção enquanto você preenchia — não envia, mostra a situação nova e guarda o digitado", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await user.click(radio(SIM));
    await user.type(screen.getByLabelText("Observação (opcional)"), "Minha observação");
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    // Outra pessoa registra, no servidor, uma versão nova depois que a tela abriu.
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", validFrom: "2026-01-01", validTo: "2027-01-01" }),
      makeProfile({ id: "p-outra-pessoa", ibsCbsRegime: "simples_hibrido", validFrom: "2027-01-01", validTo: null, changedBy: "pessoa-2" }),
    ]);
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("A opção mudou enquanto você preenchia.");
    expect(alert).toHaveTextContent(/Por fora — a partir de 01\/01\/2027/u);
    expect(optionWrites()).toHaveLength(0);
    expect(radio(SIM)).toBeChecked();
    expect(screen.getByLabelText("Observação (opcional)")).toHaveValue("Minha observação");
    expect(screen.getByRole("checkbox", { name: ENTENDI })).toBeChecked();
    // Conferiu e quer registrar mesmo assim: agora envia.
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    await waitFor(() => expect(optionWrites()).toHaveLength(1));
  });

  it("conflito apontado pelo servidor (409): mostra a mensagem, recarrega a situação e mantém o digitado", async () => {
    const user = userEvent.setup();
    emulateRegimeServer({ fail: () => { throw apiError(409, "FISCAL_PROFILE_UNCHANGED", "Nada muda com este pedido: o perfil já está assim nesta data."); } });
    renderSection();
    await chooseAndSubmit(user, SIM, { note: "Conferir depois" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Nada muda com este pedido: o perfil já está assim nesta data.");
    expect(screen.getByLabelText("Observação (opcional)")).toHaveValue("Conferir depois");
    expect(radio(SIM)).toBeChecked();
    const reads = (mockedApi as unknown as { get: { mock: { calls: unknown[][] } } }).get.mock.calls.filter((call) => String(call[0]) === REGIME_PATH);
    expect(reads.length).toBeGreaterThanOrEqual(2);
  });
});

describe("R27-A5 — quem não pode editar", () => {
  it("vê a opção em vigor, o histórico e o motivo; não vê como mudar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    expect(await screen.findByText(/Opção de CBS e IBS em vigor: tudo na guia do Simples, desde 01\/01\/2026/u)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Histórico da opção de CBS e IBS" })).toBeInTheDocument();
    expect(screen.getByText(/Você pode ver a opção, mas não pode mudá-la: o seu acesso não inclui editar as configurações fiscais\. Peça a quem administra a empresa\./u)).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: QUESTION })).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByRole("button", { name: "Registrar opção" })).toBeNull();
  });

  it("MEI sem permissão também não vê nada da opção", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile({ regime: "mei", crt: "4" })]);
    renderSection();
    await screen.findByText(/Regime em vigor:/u);
    expect(screen.queryByText(/Opção de CBS e IBS/u)).toBeNull();
    expect(screen.queryByText(/não pode mudá-la/u)).toBeNull();
  });
});

describe("JUNCAO-R27-W1 — registrar um regime novo não apaga a opção", () => {
  beforeEach(() => {
    fake.profiles.set(ESTAB_MATRIZ, [
      makeProfile({ id: "p1", validFrom: "2026-01-01", validTo: "2027-01-01" }),
      makeProfile({ id: "p2", ibsCbsRegime: "simples_hibrido", validFrom: "2027-01-01", validTo: null }),
    ]);
  });

  it("dentro do Simples: o formulário diz que a opção continua, não a envia, e ela continua por fora", async () => {
    const user = userEvent.setup();
    renderSection();
    const form = within(await screen.findByRole("form", { name: "Registrar regime" }));
    expect(form.getByText(/A opção de CBS e IBS por fora continua valendo/u)).toBeInTheDocument();
    expect(form.queryByText(/volta para "tudo na guia"/u)).toBeNull();
    await user.selectOptions(form.getByLabelText("Regime a registrar"), "simples_excesso_sublimite");
    await user.clear(form.getByLabelText("A partir de"));
    await user.type(form.getByLabelText("A partir de"), "2027-03-15");
    await user.type(form.getByLabelText("Motivo da mudança"), "Passou do sublimite");
    await user.click(form.getByRole("button", { name: "Registrar regime" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Regime registrado");
    expect(regimeWrites()[0]!.body).not.toHaveProperty("ibsCbsRegime");
    expect(fake.profiles.get(ESTAB_MATRIZ)!.at(-1)).toMatchObject({ regime: "simples_excesso_sublimite", validFrom: "2027-03-15", ibsCbsRegime: "simples_hibrido" });
  });

  it("saindo do Simples (ou virando MEI): avisa que a opção por fora deixa de valer", async () => {
    const user = userEvent.setup();
    renderSection();
    const form = within(await screen.findByRole("form", { name: "Registrar regime" }));
    for (const regime of ["mei", "lucro_real"]) {
      await user.selectOptions(form.getByLabelText("Regime a registrar"), regime);
      expect(form.getByText(/a opção de CBS e IBS por fora deixa de valer a partir da data escolhida/u)).toBeInTheDocument();
    }
  });

  it("sem a opção por fora, o formulário do regime não fala dela", async () => {
    fake.profiles.set(ESTAB_MATRIZ, [makeProfile()]);
    renderSection();
    const form = await screen.findByRole("form", { name: "Registrar regime" });
    expect(within(form).queryByText(/por fora/u)).toBeNull();
  });
});

describe("R27-A5 — acessibilidade e 390 px", () => {
  it("sem violações de acessibilidade: pergunta, por fora marcado (com o aviso), erro e leitura", async () => {
    const user = userEvent.setup();
    emulateRegimeServer({ fail: () => { throw apiError(422, "FISCAL_PROFILE_INVALID", "Perfil fiscal: confira os dados."); } });
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await releaseNoteShown();
    await expectNoAxeViolations(document.body);
    await user.click(radio(SIM));
    await user.click(screen.getByRole("checkbox", { name: ENTENDI }));
    await user.click(screen.getByRole("button", { name: "Registrar opção" }));
    await screen.findByRole("alert");
    await releaseNoteShown();
    await expectNoAxeViolations(document.body);
  });

  it("sem violações de acessibilidade somente leitura", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "edit"]] };
    renderSection();
    await screen.findByText(/Você pode ver a opção/u);
    await expectNoAxeViolations(document.body);
  });

  it("em 390 px a pergunta, o semestre e o botão aparecem e se usam por teclado", async () => {
    setViewport(390);
    const user = userEvent.setup();
    renderSection();
    await screen.findByRole("group", { name: QUESTION });
    await releaseNoteShown();
    await expectNoAxeViolations(document.body);
    radio(NAO).focus();
    await user.keyboard("{ArrowDown}");
    expect(radio(SIM)).toBeChecked();
    await releaseNoteShown();
    expect(screen.getByRole("button", { name: "Registrar opção" }).className).toMatch(/w-full/u);
  });
});


