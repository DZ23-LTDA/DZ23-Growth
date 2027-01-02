import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import { apiMock, routeApi, setViewport } from "@/test/parties";
import type { FakeAccessOptions } from "@/test/access";

import { ESTAB_FILIAL, ESTAB_MATRIZ, newFake, renderFiscal } from "../test-utils";
import { ItemSimulator } from "./ItemSimulator";
import { RULE_SERVICO, RULE_VENDA, apiError, makeLine, makePreview, ok, reformaRoutes, withReforma, type FakeReforma } from "./reforma-test-support";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mocks = vi.hoisted(() => ({ access: { options: {} as FakeAccessOptions } }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(mocks.access.options) };
});

const mockedApi = apiMock(api);
let server: FakeReforma;

function renderSimulator(access: FakeAccessOptions = {}) {
  mocks.access.options = access;
  return renderFiscal(<ItemSimulator />);
}

/** Preenche o mínimo de um produto e pede a simulação. */
async function simulateProduct(user: ReturnType<typeof userEvent.setup>, overrides: { cclasstrib?: string } = {}) {
  await screen.findByRole("option", { name: "Venda de mercadoria" });
  await user.clear(screen.getByLabelText("Data do fato gerador"));
  await user.type(screen.getByLabelText("Data do fato gerador"), "2026-12-10");
  await user.type(screen.getByLabelText("Descrição do item"), "Caneta azul");
  await user.type(screen.getByLabelText("NCM"), "96081000");
  await user.type(screen.getByLabelText("cClassTrib"), overrides.cclasstrib ?? "000001");
  await user.clear(screen.getByLabelText("Quantidade"));
  await user.type(screen.getByLabelText("Quantidade"), "2");
  await user.type(screen.getByLabelText("Valor unitário (R$)"), "50,00");
  await user.selectOptions(screen.getByLabelText("UF do destinatário"), "SP");
  await user.click(screen.getByRole("button", { name: "Simular" }));
}

describe("ItemSimulator — simulador por item da Reforma (F4-I6)", () => {
  beforeEach(() => {
    server = withReforma(newFake({ documents: [] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
  });

  it("manda ao servidor, em modo prévia, o item, o cClassTrib, a data do fato e o valor em centavos", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(server.posts).toHaveLength(1);
    const { path, body } = server.posts[0]!;
    expect(path).toBe("/api/fiscal/preview");
    expect(body).toMatchObject({ establishmentId: ESTAB_MATRIZ, type: "nfe", purpose: "normal", factDate: "2026-12-10" });
    expect(body.draft.operationRuleId).toBe(RULE_VENDA);
    expect(body.draft.recipient).toMatchObject({ kind: "pj", uf: "SP", icmsTaxpayer: "1", finalConsumer: false });
    expect(body.draft.items).toHaveLength(1);
    expect(body.draft.items[0]).toMatchObject({
      description: "Caneta azul", ncm: "96081000", nbs: null, lc116: null, cclasstrib: "000001", quantity: "2", unitCents: 5000, discountCents: 0, selectiveTaxTrigger: false,
    });
  });

  it("a pessoa escolhe se o item é fato gerador do Imposto Seletivo e o servidor recebe a escolha; serviço nunca oferece", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    const trigger = screen.getByRole("checkbox", { name: /Fato gerador do Imposto Seletivo/u });
    expect(trigger).not.toBeChecked();
    await user.click(trigger);
    await simulateProduct(user);
    await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(server.posts[0]!.body.draft.items[0]).toMatchObject({ selectiveTaxTrigger: true });
    await user.selectOptions(screen.getByLabelText("Tipo de item"), "servico");
    expect(screen.queryByRole("checkbox", { name: /Fato gerador do Imposto Seletivo/u })).toBeNull();
  });

  it("a simulação mostra a fonte de cada alíquota (ato, artigo e link do ato oficial)", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const result = await screen.findByRole("region", { name: "Resultado da simulação" });
    const cbs = within(result).getByRole("group", { name: "CBS" });
    expect(cbs).toHaveTextContent("0,9%");
    expect(cbs).toHaveTextContent("Lei Complementar nº 214/2025, art. 18");
    expect(cbs).toHaveTextContent("Fonte oficial");
    const link = within(cbs).getByRole("link", { name: /Ver o ato oficial/u });
    expect(link).toHaveAttribute("href", "https://www.planalto.gov.br/ccivil_03/leis/lcp/lcp214.htm");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(result).getByRole("group", { name: "IBS (UF)" })).toHaveTextContent("art. 28");
    expect(within(result).getByRole("group", { name: "IBS (município)" })).toHaveTextContent("art. 29");
    // Só a Reforma: o ICMS do regime atual não entra neste quadro.
    expect(within(result).queryByRole("group", { name: "ICMS" })).toBeNull();
  });

  it("nada é calculado no navegador: o valor mostrado é o que o servidor devolveu, mesmo fora de base × alíquota", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const result = await screen.findByRole("region", { name: "Resultado da simulação" });
    const cbs = within(result).getByRole("group", { name: "CBS" });
    // base R$ 100,00 × 0,9% daria R$ 0,90; o servidor disse R$ 123,45 e é isso que aparece.
    expect(cbs).toHaveTextContent("R$ 123,45");
    expect(cbs).toHaveTextContent("R$ 100,00");
    expect(cbs).not.toHaveTextContent("R$ 0,90");
    // O total da Reforma também é o do servidor, sem soma na tela (123,45 + 7,77 não aparece).
    expect(within(result).queryByText("R$ 131,22")).toBeNull();
    expect(within(result).getByTestId("reforma-totals")).toHaveTextContent("R$ 123,45");
  });

  it("linha informativa (transição) diz que é só destaque", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const result = await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(within(within(result).getByRole("group", { name: "IBS (UF)" })).getByText("Só destaque, sem cobrança nesta nota")).toBeInTheDocument();
    expect(within(within(result).getByRole("group", { name: "CBS" })).queryByText("Só destaque, sem cobrança nesta nota")).toBeNull();
  });

  it("regra configurada pela empresa sem validação do contador é avisada", async () => {
    server.previewHandler = () => ok({
      preview: makePreview({
        items: [{ itemId: "item-1", cfop: "5102", warnings: [], taxes: [makeLine({ source: { kind: "empresa", status: "configurada_empresa", act: "Regra da empresa", article: null, url: null, documentSha256: null, validatedBy: null, label: "Regra da empresa" } })] }],
      }),
    });
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const cbs = within(await screen.findByRole("region", { name: "Resultado da simulação" })).getByRole("group", { name: "CBS" });
    expect(cbs).toHaveTextContent("Configurada pela empresa");
    expect(cbs).toHaveTextContent("ainda sem validação do contador");
    expect(within(cbs).queryByRole("link")).toBeNull();
  });

  it("regra pendente de fonte: o servidor recusa e a tela explica 'aguardando ato oficial'", async () => {
    server.previewHandler = () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "Não foi possível calcular os impostos: 1 pendência(s).", {
        gaps: [{ code: "TAX_RULE_PENDING_OFFICIAL_SOURCE", itemId: "item-1", taxKind: "ibs_uf", message: "IBS: a regra do cClassTrib 000001 aguarda a publicação do ato oficial." }],
      });
    };
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Aguardando ato oficial");
    expect(alert).toHaveTextContent("a regra do cClassTrib 000001 aguarda a publicação do ato oficial");
    expect(alert).toHaveTextContent("Nada foi calculado");
    expect(alert).toHaveTextContent("Nenhuma alíquota é inventada");
    expect(screen.queryByRole("region", { name: "Resultado da simulação" })).toBeNull();
  });

  it("linha com regra pendente_fonte (se o servidor devolver) é marcada como aguardando ato oficial", async () => {
    server.previewHandler = () => ok({
      preview: makePreview({
        items: [{ itemId: "item-1", cfop: null, warnings: [], taxes: [makeLine({ ratePpm: 0, amountCents: 0, source: { kind: "catalogo", status: "pendente_fonte", act: "Regulamento do IBS", article: null, url: null, documentSha256: null, validatedBy: null, label: "Regulamento do IBS" } })] }],
      }),
    });
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const cbs = within(await screen.findByRole("region", { name: "Resultado da simulação" })).getByRole("group", { name: "CBS" });
    expect(cbs).toHaveTextContent("Aguardando ato oficial");
  });

  it("outra pendência (falta cadastro) mostra o que falta, com a mensagem do servidor", async () => {
    server.previewHandler = () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "Não foi possível calcular.", {
        gaps: [{ code: "TAX_SETUP_MISSING", itemId: null, taxKind: null, message: "Complete a UF e o município (IBGE) do estabelecimento em Configurações fiscais." }],
      });
    };
    const user = userEvent.setup();
    renderSimulator();
    await simulateProduct(user);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Falta: Complete a UF e o município (IBGE) do estabelecimento em Configurações fiscais.");
    expect(alert).not.toHaveTextContent("Aguardando ato oficial");
  });

  it("serviço troca NCM por NBS e item da LC 116, usa a regra de serviço e manda nfse", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    await user.selectOptions(screen.getByLabelText("Tipo de item"), "servico");
    expect(screen.queryByLabelText("NCM")).toBeNull();
    // Só entram as regras de serviço (a de mercadoria e a de devolução ficam fora).
    const rule = screen.getByLabelText("Regra de operação");
    expect(within(rule).getByRole("option", { name: "Prestação de serviço" })).toBeInTheDocument();
    expect(within(rule).queryByRole("option", { name: "Venda de mercadoria" })).toBeNull();
    await user.type(screen.getByLabelText("Descrição do item"), "Consultoria");
    await user.type(screen.getByLabelText("NBS"), "115090000");
    await user.type(screen.getByLabelText("Item da LC 116"), "17.01");
    await user.type(screen.getByLabelText("cClassTrib"), "000001");
    await user.type(screen.getByLabelText("Valor unitário (R$)"), "1.000,00");
    await user.selectOptions(screen.getByLabelText("UF do destinatário"), "SP");
    await user.click(screen.getByRole("button", { name: "Simular" }));
    await screen.findByRole("region", { name: "Resultado da simulação" });
    const { body } = server.posts[0]!;
    expect(body).toMatchObject({ type: "nfse" });
    expect(body.draft.operationRuleId).toBe(RULE_SERVICO);
    expect(body.draft.items[0]).toMatchObject({ ncm: null, nbs: "115090000", lc116: "1701", unitCents: 100000, origin: null });
  });

  it("cClassTrib fora do formato e item sem descrição são barrados antes de chamar o servidor", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    await user.type(screen.getByLabelText("cClassTrib"), "12");
    await user.click(screen.getByRole("button", { name: "Simular" }));
    expect(await screen.findByText("Use os 6 dígitos do cClassTrib.")).toBeInTheDocument();
    expect(screen.getByText("Descreva o item.")).toBeInTheDocument();
    expect(server.posts).toHaveLength(0);
  });

  it("selo fixo 'Simulação — sem valor fiscal' antes e depois de simular", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    expect(screen.getAllByText("Simulação — sem valor fiscal").length).toBeGreaterThan(0);
    await simulateProduct(user);
    const result = await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(within(result).getByText("Simulação — sem valor fiscal")).toBeInTheDocument();
  });

  it("com mais de um estabelecimento ativo, pergunta qual e manda o escolhido", async () => {
    server.establishments = [
      { id: ESTAB_MATRIZ, name: "Matriz", isHeadOffice: true, active: true, missingFiscalData: [] },
      { id: ESTAB_FILIAL, name: "Filial Centro", isHeadOffice: false, active: true, missingFiscalData: [] },
    ];
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    await user.selectOptions(screen.getByLabelText("Estabelecimento"), ESTAB_FILIAL);
    await simulateProduct(user);
    await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(server.posts[0]!.body.establishmentId).toBe(ESTAB_FILIAL);
  });

  it("sem permissão para emitir: mostra o estado e não chama o servidor", async () => {
    renderSimulator({ denyActions: [["fiscal", "create"]] });
    expect(await screen.findByText("Sem permissão para simular")).toBeInTheDocument();
    expect(screen.getByText(/Peça acesso a quem administra a empresa/u)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Simular" })).toBeNull();
    expect(server.calls.filter((call) => call.path === "/api/fiscal/operation-rules")).toHaveLength(0);
  });

  it("FIX-O14: enquanto as regras da nova data não chegam, não deixa simular com a lista da data anterior", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    expect(screen.getByRole("button", { name: "Simular" })).toBeEnabled();
    server.overrides.set("GET /api/fiscal/operation-rules", () => new Promise(() => undefined) as never);
    await user.clear(screen.getByLabelText("Data do fato gerador"));
    await user.type(screen.getByLabelText("Data do fato gerador"), "2027-01-15");
    await waitFor(() => expect(screen.getByRole("button", { name: "Simular" })).toBeDisabled());
    server.overrides.delete("GET /api/fiscal/operation-rules");
  });

  it("sem regras de operação: vazio com o passo seguinte", async () => {
    server.rules = [];
    renderSimulator();
    expect(await screen.findByText("Nenhuma regra de operação cadastrada")).toBeInTheDocument();
    const next = screen.getByRole("link", { name: "Configure a emissão" });
    expect(next).toHaveAttribute("href", "/dashboard/configuracoes/fiscal");
    expect(screen.queryByRole("button", { name: "Simular" })).toBeNull();
  });

  it("erro ao ler as regras: mostra a causa e Tentar de novo", async () => {
    const user = userEvent.setup();
    server.overrides.set("GET /api/fiscal/operation-rules", () => { throw apiError(500, "INTERNAL", "Falha interna do servidor."); });
    renderSimulator();
    expect(await screen.findByText("Não foi possível carregar as regras de operação")).toBeInTheDocument();
    server.overrides.delete("GET /api/fiscal/operation-rules");
    await user.click(screen.getByRole("button", { name: "Tentar de novo" }));
    expect(await screen.findByRole("option", { name: "Venda de mercadoria" })).toBeInTheDocument();
  });

  it("erro do servidor na simulação mostra a mensagem e deixa tentar de novo", async () => {
    const user = userEvent.setup();
    let calls = 0;
    server.previewHandler = () => {
      calls += 1;
      if (calls === 1) throw apiError(500, "INTERNAL", "O cálculo está fora do ar.");
      return ok({ preview: makePreview() });
    };
    renderSimulator();
    await simulateProduct(user);
    expect(await screen.findByRole("alert")).toHaveTextContent("O cálculo está fora do ar.");
    await user.click(screen.getByRole("button", { name: "Simular" }));
    await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("390 px: o resultado vira cartões, sem tabela e sem rolagem horizontal", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const { container } = renderSimulator();
    await simulateProduct(user);
    const result = await screen.findByRole("region", { name: "Resultado da simulação" });
    expect(container.querySelector("table")).toBeNull();
    expect(result.className).not.toMatch(/overflow-x/u);
    expect(container.innerHTML).not.toMatch(/overflow-x-(auto|scroll)/u);
    await waitFor(() => expect(within(result).getAllByRole("group")).toHaveLength(3));
  });

  it("sem violações de acessibilidade: formulário, resultado, recusa e 390 px", async () => {
    const user = userEvent.setup();
    const { container } = renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    await expectNoAxeViolations(container);
    await simulateProduct(user);
    await screen.findByRole("region", { name: "Resultado da simulação" });
    await expectNoAxeViolations(container);
  });

  it("sem violações de acessibilidade na recusa por regra pendente", async () => {
    server.previewHandler = () => {
      throw apiError(422, "TAX_CALCULATION_GAPS", "Pendência.", { gaps: [{ code: "TAX_RULE_PENDING_OFFICIAL_SOURCE", itemId: "item-1", taxKind: "cbs", message: "CBS aguarda o ato." }] });
    };
    const user = userEvent.setup();
    const { container } = renderSimulator();
    await simulateProduct(user);
    await screen.findByRole("alert");
    await expectNoAxeViolations(container);
  });

  it("sem violações de acessibilidade em 390 px", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const { container } = renderSimulator();
    await simulateProduct(user);
    await screen.findByRole("region", { name: "Resultado da simulação" });
    await expectNoAxeViolations(container);
  });
});

describe("ItemSimulator — a data do fato começa no dia de hoje de Brasília (F4-H2 TELAS)", () => {
  const originalTz = process.env.TZ;
  beforeEach(() => {
    server = withReforma(newFake({ documents: [] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    mocks.access.options = {};
    setViewport(1280);
    process.env.TZ = "UTC";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T01:30:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it("às 22h30 de Brasília (navegador em UTC) a data do fato vem 2026-12-10", async () => {
    renderSimulator();
    expect(await screen.findByLabelText("Data do fato gerador")).toHaveValue("2026-12-10");
  });
});
describe("ItemSimulator — regras pedidas com a data (F4-J2)", () => {
  beforeEach(() => {
    server = withReforma(newFake({ documents: [] }));
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routeApi(mockedApi, reformaRoutes(server));
    setViewport(1280);
  });

  it("pede as regras de operação com a data (`on`), que o servidor exige: sem ela, o servidor recusa e o simulador não abre", async () => {
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    const call = server.calls.find((item) => item.method === "GET" && item.path === "/api/fiscal/operation-rules");
    expect(call?.query).toMatchObject({ on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) });
  });

  it("FIX-O13 (9): as regras são as vigentes na DATA DO FATO simulada (não na de hoje), e trocar a data não apaga o que foi digitado", async () => {
    const user = userEvent.setup();
    renderSimulator();
    await screen.findByRole("option", { name: "Venda de mercadoria" });
    await user.type(screen.getByLabelText("Descrição do item"), "Caneta azul");
    await user.clear(screen.getByLabelText("Data do fato gerador"));
    await user.type(screen.getByLabelText("Data do fato gerador"), "2027-03-15");
    await waitFor(() => {
      const asked = server.calls.filter((item) => item.method === "GET" && item.path === "/api/fiscal/operation-rules").map((item) => item.query?.on);
      expect(asked).toContain("2027-03-15");
    });
    // Data incompleta no meio da digitação nunca vai ao servidor.
    const asked = server.calls.filter((item) => item.method === "GET" && item.path === "/api/fiscal/operation-rules").map((item) => String(item.query?.on));
    expect(asked.every((on) => /^\d{4}-\d{2}-\d{2}$/u.test(on))).toBe(true);
    expect(screen.getByLabelText("Descrição do item")).toHaveValue("Caneta azul");
    expect(screen.getByRole("option", { name: "Venda de mercadoria" })).toBeInTheDocument();
  });
});
