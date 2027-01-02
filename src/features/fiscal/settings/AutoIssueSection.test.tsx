import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, setViewport } from "@/test/parties";

import { ESTAB_FILIAL, renderFiscal } from "../test-utils";
import { AutoIssueSection } from "./AutoIssueSection";
import { AUTO_HASH, AUTO_TEXT, ESTAB_MATRIZ, PENDING_ID, bindSettingsApi, makeAutoIssueOn, makePending, newSettingsFake, type FakeSettings } from "./settings-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = api as unknown as Parameters<typeof bindSettingsApi>[0] & { get: { mock: { calls: unknown[][] } } };
let fake: FakeSettings;

const writesTo = (pattern: RegExp) => fake.writes.filter((write) => pattern.test(write.path));
const enables = () => writesTo(/\/enable$/u);

function renderSection() {
  return renderFiscal(<AutoIssueSection establishment={{ id: ESTAB_MATRIZ, name: "Matriz" }} />, "/dashboard/configuracoes/fiscal");
}

/** Filial: o estabelecimento da seção não é a matriz (a página sabe qual é a matriz da empresa). */
function renderBranchSection(headOffice: { id: string; name: string } | null = { id: ESTAB_MATRIZ, name: "Matriz" }) {
  return renderFiscal(<AutoIssueSection establishment={{ id: ESTAB_FILIAL, name: "Filial Norte", isHeadOffice: false }} headOffice={headOffice} />, "/dashboard/configuracoes/fiscal");
}

const section = async () => screen.findByRole("region", { name: "Emissão automática de notas" });

/** Abre o diálogo de ligar e escolhe o momento e os modelos. */
async function openEnable(user: ReturnType<typeof userEvent.setup>, button = "Ligar a emissão automática") {
  const area = await section();
  await user.click(await within(area).findByRole("button", { name: button }));
  return screen.findByRole("dialog");
}

async function choose(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, trigger: string, models: string[]) {
  await user.click(within(dialog).getByRole("radio", { name: trigger }));
  for (const model of models) await user.click(within(dialog).getByRole("checkbox", { name: model }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.access.options = {};
  setViewport(1280);
  fake = newSettingsFake();
  bindSettingsApi(mockedApi, fake);
});

describe("AutoIssueSection — emissão automática (F4-H2 TELAS, item 1)", () => {
  it("desligada (padrão): diz que cada nota é emitida por uma pessoa e oferece ligar a quem aprova", async () => {
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Emissão automática desligada.")).toBeInTheDocument();
    expect(within(area).getByText(/cada nota é emitida por uma pessoa/u)).toBeInTheDocument();
    expect(within(area).getByRole("button", { name: "Ligar a emissão automática" })).toBeInTheDocument();
    expect(within(area).queryByRole("button", { name: "Desligar a emissão automática" })).toBeNull();
    expect(within(area).queryByText(/ainda não está disponível/u)).toBeNull();
  });

  it("mostra o aviso do estado sobre cartão e Pix antes de ligar, com o texto e a fonte do servidor, e não impede de ligar", async () => {
    fake.paymentNotices = [{ uf: "GO", day: "2027-01-02", message: "TEXTO DO SERVIDOR: entram em 01/02/2027.", source: { label: "Norma SINTETICA", url: "https://exemplo.invalid/norma" } }];
    renderSection();
    const aviso = await within(await section()).findByRole("region", { name: "Cartão e Pix na nota" });
    expect(aviso).toHaveTextContent("TEXTO DO SERVIDOR: entram em 01/02/2027.");
    expect(aviso).toHaveTextContent("ninguém vê a prévia");
    expect(within(aviso).getByRole("link", { name: "Fonte oficial: Norma SINTETICA" })).toHaveAttribute("href", "https://exemplo.invalid/norma");
    expect(within(await section()).getByRole("button", { name: "Ligar a emissão automática" })).toBeEnabled();
  });

  it("sem aviso do servidor, nada aparece", async () => {
    renderSection();
    const area = await section();
    await within(area).findByText("Emissão automática desligada.");
    expect(within(area).queryByRole("region", { name: "Cartão e Pix na nota" })).toBeNull();
  });

  it("ligada: mostra o NOME de quem ligou e de quem confirmou a autorização (a lista de pessoas da empresa), não o identificador", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    fake.members = [{ id: "dono-1", name: "Ana Dona" }];
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Ana Dona", { selector: "dd" })).toBeInTheDocument();
    expect(within(area).getByText(/Confirmada por Ana Dona em/u)).toBeInTheDocument();
    expect(within(area).queryByText(/dono-1/u)).toBeNull();
  });

  it("ligada, sem acesso à lista de pessoas: o identificador fica como apoio discreto (nunca some nem vira nome inventado)", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    fake.members = null;
    renderSection();
    const area = await section();
    const who = await within(area).findByText("dono-1", { selector: "dd span" });
    expect(who).toHaveAttribute("title", "O nome não está disponível para o seu perfil de acesso.");
    expect(within(area).getByText(/Confirmada por/u)).toHaveTextContent("Confirmada por dono-1 em");
  });

  it("ligada, pessoa que saiu da empresa (lista veio sem ela): mostra o identificador, não afirma quem era", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    fake.members = [{ id: "outra-pessoa", name: "Bia Outra" }];
    renderSection();
    const area = await section();
    expect(await within(area).findByText("dono-1", { selector: "dd span" })).toBeInTheDocument();
    expect(within(area).queryByText(/Bia Outra/u)).toBeNull();
  });
  it("ligada: mostra o momento, os modelos, desde quando, quem ligou e o texto da autorização como o servidor escreveu", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn({ trigger: "ao_confirmar_venda", models: ["nfe", "nfse_nacional"] }));
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Emissão automática ligada.")).toBeInTheDocument();
    expect(within(area).getByText(/Ao confirmar a venda/u)).toBeInTheDocument();
    expect(within(area).getByText(/NF-e \(produtos\), NFS-e Nacional \(serviços\)/u)).toBeInTheDocument();
    expect(within(area).getAllByText(/05\/12\/2026/u).length).toBeGreaterThan(0);
    for (const line of AUTO_TEXT) expect(within(area).getByText(line)).toBeInTheDocument();
    expect(within(area).getByRole("button", { name: "Mudar o que a emissão automática emite" })).toBeInTheDocument();
    expect(within(area).getByRole("button", { name: "Desligar a emissão automática" })).toBeInTheDocument();
  });

  it("liga: prévia com o texto do servidor, concordância obrigatória e POST com previewHash, confirm e chave de idempotência", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)", "NFS-e municipal (serviços)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    const text = await within(dialog).findByRole("region", { name: "Texto da autorização" });
    for (const line of AUTO_TEXT) expect(within(text).getByText(line)).toBeInTheDocument();
    expect(writesTo(/\/preview$/u)[0]?.body).toEqual({ trigger: "ao_receber", models: ["nfe", "nfse"] });
    const confirm = within(dialog).getByRole("button", { name: "Confirmar e ligar" });
    expect(confirm).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox", { name: /Li o texto acima e concordo/u }));
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(enables()).toHaveLength(1));
    expect(enables()[0]?.body).toMatchObject({ trigger: "ao_receber", models: ["nfe", "nfse"], previewHash: AUTO_HASH, confirm: true });
    expect(String(enables()[0]?.body.idempotencyKey)).toMatch(/^[A-Za-z0-9._:-]{16,128}$/u);
    expect(await screen.findByRole("status")).toHaveTextContent("A emissão automática foi ligada para Matriz.");
    expect(await screen.findByText("Emissão automática ligada.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("só um tipo de NFS-e: escolher a Nacional desmarca a municipal", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openEnable(user);
    await user.click(within(dialog).getByRole("checkbox", { name: "NFS-e municipal (serviços)" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "NFS-e Nacional (serviços)" }));
    expect(within(dialog).getByRole("checkbox", { name: "NFS-e municipal (serviços)" })).not.toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "NFS-e Nacional (serviços)" })).toBeChecked();
  });

  it("sem momento ou sem modelo escolhido: diz o que falta e não pede a prévia", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openEnable(user);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    expect(await within(dialog).findByText("Escolha quando a nota deve ser emitida.")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: "Ao confirmar a venda" }));
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    expect(await within(dialog).findByText("Escolha ao menos um tipo de nota.")).toBeInTheDocument();
    expect(writesTo(/\/preview$/u)).toHaveLength(0);
  });

  it("prévia vencida: refaz a prévia, exige marcar a concordância de novo e só então liga com o hash novo", async () => {
    const user = userEvent.setup();
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Li o texto acima e concordo/u }));
    // O escopo mudou no servidor depois da prévia.
    fake.autoHash = "d".repeat(64);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("não é mais o que está na prévia");
    expect(within(dialog).queryByRole("region", { name: "Texto da autorização" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Confirmar e ligar" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Ver a prévia de novo" }));
    const box = await within(dialog).findByRole("checkbox", { name: /Li o texto acima e concordo/u });
    expect(box).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "Confirmar e ligar" })).toBeDisabled();
    await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    await waitFor(() => expect(enables()).toHaveLength(2));
    expect(enables()[1]?.body.previewHash).toBe("d".repeat(64));
    expect(await screen.findByRole("status")).toHaveTextContent("A emissão automática foi ligada para Matriz.");
  });

  it("ligada com outro escopo: avisa que a nova autorização substitui a atual", async () => {
    const user = userEvent.setup();
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    renderSection();
    const dialog = await openEnable(user, "Mudar o que a emissão automática emite");
    // O diálogo abre com o escopo atual já marcado.
    expect(within(dialog).getByRole("radio", { name: "Ao receber o pagamento" })).toBeChecked();
    expect(within(dialog).getByRole("checkbox", { name: "NF-e (produtos)" })).toBeChecked();
    await user.click(within(dialog).getByRole("checkbox", { name: "NFS-e Nacional (serviços)" }));
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    expect(await within(dialog).findByText(/substitui a autorização atual/u)).toBeInTheDocument();
  });

  it("escopo igual ao atual: não fala em substituir", async () => {
    const user = userEvent.setup();
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    renderSection();
    const dialog = await openEnable(user, "Mudar o que a emissão automática emite");
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await within(dialog).findByRole("region", { name: "Texto da autorização" });
    expect(within(dialog).queryByText(/substitui a autorização atual/u)).toBeNull();
  });

  it("clique duplo em confirmar manda uma só ligação", async () => {
    const user = userEvent.setup();
    let release: () => void = () => undefined;
    fake.forced.set(`POST /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}/enable`, () => new Promise((resolve) => {
      release = () => resolve({ success: true, data: { settings: makeAutoIssueOn() } });
    }));
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Li o texto acima e concordo/u }));
    await user.dblClick(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    expect(enables()).toHaveLength(1);
    release();
    expect(await screen.findByRole("status")).toHaveTextContent("A emissão automática foi ligada para Matriz.");
    expect(enables()).toHaveLength(1);
  });

  it("falha de rede ao ligar: mantém a mesma chave na nova tentativa e não diz que ligou", async () => {
    const user = userEvent.setup();
    let failing = true;
    fake.forced.set(`POST /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}/enable`, () => {
      if (failing) throw apiError(503, "AUDIT_WRITE_FAILED", "A trilha de auditoria não respondeu; nada foi gravado.");
      return { success: true, data: { settings: makeAutoIssueOn() } };
    });
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Li o texto acima e concordo/u }));
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("A trilha de auditoria não respondeu");
    expect(screen.queryByRole("status")).toBeNull();
    failing = false;
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    await waitFor(() => expect(enables()).toHaveLength(2));
    expect(enables()[1]?.body.idempotencyKey).toBe(enables()[0]?.body.idempotencyKey);
  });

  it("resposta de ligar sem a configuração ligada: não afirma que ligou", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}/enable`, () => ({ success: true, data: {} }));
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await user.click(await within(dialog).findByRole("checkbox", { name: /Li o texto acima e concordo/u }));
    await user.click(within(dialog).getByRole("button", { name: "Confirmar e ligar" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("O servidor não confirmou");
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText("Emissão automática ligada.")).toBeNull();
  });

  it("desliga com confirmação: POST com corpo vazio e só diz 'desligada' depois da resposta", async () => {
    const user = userEvent.setup();
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    renderSection();
    const area = await section();
    await user.click(await within(area).findByRole("button", { name: "Desligar a emissão automática" }));
    const dialog = await screen.findByRole("dialog");
    expect(writesTo(/\/disable$/u)).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Desligar agora" }));
    await waitFor(() => expect(writesTo(/\/disable$/u)).toHaveLength(1));
    expect(writesTo(/\/disable$/u)[0]?.body).toEqual({});
    expect(await screen.findByText("Emissão automática desligada.")).toBeInTheDocument();
  });

  it("quem só edita (contador) vê o estado e desliga, mas não liga", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"]] };
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    renderSection();
    const area = await section();
    expect(await within(area).findByRole("button", { name: "Desligar a emissão automática" })).toBeInTheDocument();
    expect(within(area).queryByRole("button", { name: "Mudar o que a emissão automática emite" })).toBeNull();
    expect(within(area).queryByRole("button", { name: "Ligar a emissão automática" })).toBeNull();
    expect(within(area).getByText(/Só quem aprova as configurações fiscais liga a emissão automática/u)).toBeInTheDocument();
  });

  it("quem só vê: vê o estado e nenhum botão de ligar nem de desligar", async () => {
    mocks.access.options = { denyActions: [["fiscal_setup", "approve"], ["fiscal_setup", "edit"]] };
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn());
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Emissão automática ligada.")).toBeInTheDocument();
    expect(within(area).queryByRole("button", { name: /Desligar|Ligar|Mudar/u })).toBeNull();
  });

  it("erro ao ler o estado: causa do servidor e Tentar de novo", async () => {
    const user = userEvent.setup();
    fake.forced.set(`GET /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}`, () => { throw apiError(500, "INTERNAL", "Erro interno do servidor."); });
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Erro interno do servidor.")).toBeInTheDocument();
    fake.forced.clear();
    await user.click(within(area).getByRole("button", { name: "Tentar de novo" }));
    expect(await within(area).findByText("Emissão automática desligada.")).toBeInTheDocument();
  });

  it("sem permissão de ver as configurações: a seção diz que não tem acesso (403)", async () => {
    fake.forced.set(`GET /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}`, () => { throw apiError(403, "ACCESS_ACTION_DENIED", "Sem acesso."); });
    renderSection();
    expect(await within(await section()).findByText("Sem permissão para ver esta parte")).toBeInTheDocument();
  });
});

describe("AutoIssueSection — pendências da emissão automática", () => {
  it("lista as abertas com o motivo do servidor, o link da origem e da nota, pedindo só as abertas do estabelecimento", async () => {
    fake.pendings = [
      makePending(),
      makePending({ id: "bbbbbbbb-0000-4000-8000-000000000002", message: "Nota não emitida automaticamente: o emissor recusou a nota.", fiscalDocumentId: "aaaaaaaa-0000-4000-8000-000000000009", originKind: "contrato_ciclo", originId: "cc000000-0000-4000-8000-000000000001", salesDocumentId: null }),
      makePending({ id: "bbbbbbbb-0000-4000-8000-000000000003", status: "resolvida", message: "Nota não emitida automaticamente: já resolvida." }),
    ];
    renderSection();
    const list = await screen.findByRole("list", { name: "Pendências abertas da emissão automática" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Nota não emitida automaticamente: o cliente da venda 42 não tem CNPJ ou CPF.");
    expect(items[0]).toHaveTextContent(/09\/12\/2026/u);
    expect(within(items[0]!).getByRole("link", { name: /Abrir a venda/u })).toHaveAttribute("href", "/dashboard/vendas?documento=0c5a0000-0000-4000-8000-0000000000d1");
    expect(within(items[1]!).getByRole("link", { name: /Abrir a nota/u })).toHaveAttribute("href", "/dashboard/fiscal/aaaaaaaa-0000-4000-8000-000000000009");
    const call = mockedApi.get.mock.calls.find((entry) => entry[0] === "/api/fiscal/v2/auto-issue/pendings");
    expect((call?.[1] as { query: Record<string, unknown> }).query).toEqual({ status: "aberta", establishmentId: ESTAB_MATRIZ, limit: 50 });
  });

  it("sem pendências abertas: diz que não há nenhuma", async () => {
    renderSection();
    expect(await screen.findByText("Nenhuma pendência aberta.")).toBeInTheDocument();
  });

  it("perfil restrito: mostra o aviso de escopo, não 'nenhuma pendência'", async () => {
    fake.pendingsRestricted = true;
    renderSection();
    expect(await screen.findByText(/só as notas que você criou/u)).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma pendência aberta.")).toBeNull();
  });

  it("sem acesso às notas fiscais: não pede a lista e explica", async () => {
    mocks.access.options = { deny: ["fiscal"] };
    renderSection();
    await section();
    expect(await screen.findByText(/não inclui as notas fiscais/u)).toBeInTheDocument();
    expect(mockedApi.get.mock.calls.filter((entry) => entry[0] === "/api/fiscal/v2/auto-issue/pendings")).toHaveLength(0);
  });

  it("erro ao ler a lista: causa e Tentar de novo (nunca 'nenhuma pendência')", async () => {
    const user = userEvent.setup();
    fake.forced.set("GET /api/fiscal/v2/auto-issue/pendings", () => { throw apiError(500, "INTERNAL", "Erro ao ler as pendências."); });
    renderSection();
    expect(await screen.findByText("Erro ao ler as pendências.")).toBeInTheDocument();
    expect(screen.queryByText("Nenhuma pendência aberta.")).toBeNull();
    fake.forced.clear();
    fake.pendings = [makePending()];
    const retry = screen.getAllByRole("button", { name: "Tentar de novo" });
    await user.click(retry[retry.length - 1]!);
    expect(await screen.findByRole("list", { name: "Pendências abertas da emissão automática" })).toBeInTheDocument();
  });

  it("Resolver: pede o que foi feito (3 a 500 letras), manda a resolução e tira a pendência da lista", async () => {
    const user = userEvent.setup();
    fake.pendings = [makePending()];
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver a pendência" });
    await user.type(within(dialog).getByLabelText("O que foi feito"), "ab");
    await user.click(within(dialog).getByRole("button", { name: "Marcar como resolvida" }));
    expect(await within(dialog).findByText("Descreva o que foi feito, com pelo menos 3 letras.")).toBeInTheDocument();
    expect(writesTo(/\/resolve$/u)).toHaveLength(0);
    await user.type(within(dialog).getByLabelText("O que foi feito"), "c emitida à mão");
    await user.click(within(dialog).getByRole("button", { name: "Marcar como resolvida" }));
    await waitFor(() => expect(writesTo(/\/resolve$/u)).toHaveLength(1));
    expect(writesTo(/\/resolve$/u)[0]).toMatchObject({ path: `/api/fiscal/v2/auto-issue/pendings/${PENDING_ID}/resolve`, body: { resolution: "abc emitida à mão" } });
    expect(await screen.findByText("Pendência resolvida.")).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma pendência aberta.")).toBeInTheDocument();
  });

  it("pendência já resolvida por outra pessoa: mostra a mensagem do servidor e atualiza a lista", async () => {
    const user = userEvent.setup();
    fake.pendings = [makePending()];
    fake.forced.set(`POST /api/fiscal/v2/auto-issue/pendings/${PENDING_ID}/resolve`, () => {
      fake.pendings = [makePending({ status: "resolvida" })];
      throw apiError(409, "AUTO_ISSUE_PENDING_ALREADY_RESOLVED", "Esta pendência já foi resolvida. Atualize a lista.");
    });
    renderSection();
    await user.click(await screen.findByRole("button", { name: "Resolver" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolver a pendência" });
    await user.type(within(dialog).getByLabelText("O que foi feito"), "feito por mim");
    await user.click(within(dialog).getByRole("button", { name: "Marcar como resolvida" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Esta pendência já foi resolvida.");
    expect(screen.queryByText("Pendência resolvida.")).toBeNull();
  });

  it("quem não edita as notas fiscais vê a lista sem o botão Resolver", async () => {
    mocks.access.options = { denyActions: [["fiscal", "edit"]] };
    fake.pendings = [makePending()];
    renderSection();
    await screen.findByRole("list", { name: "Pendências abertas da emissão automática" });
    expect(screen.queryByRole("button", { name: "Resolver" })).toBeNull();
  });

  it("sem violações de acessibilidade: lista, diálogo de ligar e 390 px", async () => {
    const user = userEvent.setup();
    fake.pendings = [makePending()];
    const view = renderSection();
    await screen.findByRole("list", { name: "Pendências abertas da emissão automática" });
    await expectNoAxeViolations(view.container);
    setViewport(390);
    await expectNoAxeViolations(view.container);
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    await within(dialog).findByRole("region", { name: "Texto da autorização" });
    await expectNoAxeViolations(document.body);
  });
});

describe("AutoIssueSection — só na matriz (FIX-O8 item 1, tela)", () => {
  it("filial: explica que a emissão automática só liga na matriz, leva à matriz e não oferece o formulário", async () => {
    renderBranchSection();
    const area = await section();
    expect(await within(area).findByText(/só pode ser ligada na matriz/u)).toBeInTheDocument();
    expect(within(area).getByRole("link", { name: "Ligar na matriz (Matriz)" })).toHaveAttribute("href", `/dashboard/configuracoes/fiscal?estabelecimento=${ESTAB_MATRIZ}#emissao-automatica`);
    expect(within(area).queryByRole("button", { name: "Ligar a emissão automática" })).toBeNull();
    expect(within(area).queryByRole("button", { name: "Mudar o que a emissão automática emite" })).toBeNull();
  });

  it("filial: pendências criadas por uma configuração antiga aparecem normalmente e dá para resolvê-las", async () => {
    fake.pendings = [makePending({ establishmentId: ESTAB_FILIAL })];
    renderBranchSection();
    const list = await screen.findByRole("list", { name: "Pendências abertas da emissão automática" });
    expect(within(list).getByText(/o cliente da venda 42 não tem CNPJ ou CPF/u)).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Resolver" })).toBeInTheDocument();
  });

  it("filial que ficou ligada por configuração antiga: mostra o estado e deixa desligar, sem deixar ligar ou mudar", async () => {
    fake.autoIssue.set(ESTAB_FILIAL, makeAutoIssueOn({ establishmentId: ESTAB_FILIAL }));
    renderBranchSection();
    const area = await section();
    expect(await within(area).findByText("Emissão automática ligada.")).toBeInTheDocument();
    expect(within(area).getByRole("button", { name: "Desligar a emissão automática" })).toBeInTheDocument();
    expect(within(area).queryByRole("button", { name: "Mudar o que a emissão automática emite" })).toBeNull();
  });

  it("filial sem a matriz à vista: manda escolher a matriz no seletor de estabelecimento, sem link inventado", async () => {
    renderBranchSection(null);
    const area = await section();
    expect(await within(area).findByText(/escolha a matriz no seletor de estabelecimento/iu)).toBeInTheDocument();
    expect(within(area).queryByRole("link", { name: /Ligar na matriz/u })).toBeNull();
  });

  it("a matriz (isHeadOffice true) e o estabelecimento sem a informação seguem com o formulário de sempre", async () => {
    renderSection();
    const area = await section();
    expect(await within(area).findByRole("button", { name: "Ligar a emissão automática" })).toBeInTheDocument();
    expect(within(area).queryByText(/só pode ser ligada na matriz/u)).toBeNull();
  });

  it("se o servidor recusar (409 AUTO_ISSUE_HEAD_OFFICE_ONLY) na prévia, mostra a explicação dele e a próxima ação em vez do texto da autorização", async () => {
    const user = userEvent.setup();
    fake.forced.set(`POST /api/fiscal/v2/auto-issue/${ESTAB_MATRIZ}/preview`, () => {
      throw apiError(409, "AUTO_ISSUE_HEAD_OFFICE_ONLY", "Por enquanto a emissão automática só pode ser ligada na matriz: a venda ainda não registra o estabelecimento que vende.");
    });
    renderSection();
    const dialog = await openEnable(user);
    await choose(user, dialog, "Ao receber o pagamento", ["NF-e (produtos)"]);
    await user.click(within(dialog).getByRole("button", { name: "Ver o texto da autorização" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent("só pode ser ligada na matriz");
    expect(alert).toHaveTextContent(/escolha a matriz no seletor de estabelecimento/iu);
    expect(within(dialog).queryByRole("region", { name: "Texto da autorização" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Ver a prévia de novo" })).toBeNull();
  });

  it("filial: sem violações de acessibilidade em 1280 e 390 px", async () => {
    const view = renderBranchSection();
    await within(await section()).findByRole("link", { name: "Ligar na matriz (Matriz)" });
    await expectNoAxeViolations(view.container);
    setViewport(390);
    await expectNoAxeViolations(view.container);
  });
});

describe("AutoIssueSection — nomes de quem agiu vêm do servidor (FIX-O8 item 15, tela)", () => {
  it("ligada: usa enabledByName e approvedByName do servidor e não pede a lista de pessoas", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn({
      enabledByName: "Ana Dona",
      approval: { id: "aprovacao-1", approvedBy: "dono-1", approvedByName: "Bia Aprovadora", approvedAt: "2026-12-05T15:00:00.000Z", previewHash: AUTO_HASH, text: AUTO_TEXT },
    }));
    fake.members = [{ id: "dono-1", name: "Nome Da Lista Que Nao Vale" }];
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Ana Dona", { selector: "dd" })).toBeInTheDocument();
    expect(within(area).getByText(/Confirmada por Bia Aprovadora em/u)).toBeInTheDocument();
    expect(within(area).queryByText(/Nome Da Lista/u)).toBeNull();
    expect(mockedApi.get.mock.calls.filter((entry) => entry[0] === "/api/users")).toHaveLength(0);
  });

  it("nome nulo no servidor (pessoa fora da empresa): cai para o mecanismo atual, a lista de pessoas ou o identificador", async () => {
    fake.autoIssue.set(ESTAB_MATRIZ, makeAutoIssueOn({ enabledByName: null }));
    fake.members = [{ id: "dono-1", name: "Ana Da Lista" }];
    renderSection();
    const area = await section();
    expect(await within(area).findByText("Ana Da Lista", { selector: "dd" })).toBeInTheDocument();
  });

  it("pendência: mostra quem a registrou e quem a resolveu quando o servidor trouxe o nome (o sistema não tem nome)", async () => {
    fake.pendings = [
      makePending({ createdByName: "Caio Operador" }),
      makePending({ id: "bbbbbbbb-0000-4000-8000-000000000002", createdByName: null, status: "aberta" }),
    ];
    renderSection();
    const list = await screen.findByRole("list", { name: "Pendências abertas da emissão automática" });
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("Registrada por Caio Operador");
    expect(second).not.toHaveTextContent("Registrada por");
  });
});