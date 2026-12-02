import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { expectNoAxeViolations } from "@/test/axe";
import type { FakeAccessOptions } from "@/test/access";
import { apiError, apiMock, ok, renderWithProviders, routeApi, setViewport } from "@/test/parties";

import { ImportWizard } from "./ImportWizard";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const accessState = vi.hoisted(() => ({ options: {} as FakeAccessOptions }));
vi.mock("@/features/access/useAccess", async () => {
  const { fakeAccess } = await import("@/test/access");
  return { useAccess: () => fakeAccess(accessState.options) };
});

const mockedApi = apiMock(api);
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const HEADER = ["Nome do cliente", "CPF", "E-mail", "Coluna estranha"];
function columnMap(fields: Array<string | null>) {
  return HEADER.map((header, column) => ({ column, header, field: fields[column] ?? null }));
}

interface ServerState {
  detectedSource: string;
  fields: Array<string | null>;
  counts: { total: number; valid: number; invalid: number; duplicates: number };
  rows: Array<Record<string, unknown>>;
  commits: Array<Record<string, unknown>>;
  patches: Array<Record<string, unknown>>;
  uploads: FormData[];
  undo: Record<string, unknown>;
  legacy: { notMigratedCount: number; items: Array<Record<string, unknown>>; generatedAt: string | null } | null;
}

const state = vi.hoisted(() => ({ s: {} as ServerState }));

function freshState(): ServerState {
  return {
    detectedSource: "conta_azul",
    fields: ["name", "document", "email", null],
    counts: { total: 5, valid: 3, invalid: 1, duplicates: 1 },
    rows: [
      { rowNumber: 4, status: "invalida", errors: [{ column: "CPF", field: "document", message: "CPF inválido" }], raw: ["Ana", "123", "ana@x.com", ""], normalized: null, recordId: null },
    ],
    commits: [],
    patches: [],
    legacy: null,
    uploads: [],
    undo: {
      removed: 2,
      kept: 1,
      keptReasons: [{ rowNumber: 3, recordId: "r3", reason: "EM_USO", message: "Já usado em uma venda: fica no cadastro." }],
      updatedNotReverted: 0,
    },
  };
}

function preview() {
  const s = state.s;
  return { batchId: ID, status: "previa", detectedSource: s.detectedSource, columnMap: columnMap(s.fields), counts: s.counts, sampleErrors: [] };
}

function routes() {
  routeApi(mockedApi, {
    get: (path, options) => {
      if (path === `/api/imports/${ID}/rows`) {
        const status = (options as { query?: { status?: string } })?.query?.status;
        const items = state.s.rows.filter((row) => !status || row.status === status);
        return ok({ items, total: items.length, page: 1, pageSize: 50 });
      }
      if (path === `/api/imports/${ID}/errors.csv`) return new Blob(["Linha;Situação;Erros\r\n4;invalida;CPF inválido"]);
      if (path.startsWith("/api/imports/templates/")) return new Blob(["Nome;CPF/CNPJ"]);
      // F2-FIX16: relatório do corte do legado (aviso no topo da Importação). Sem relatório no teste, a
      // resposta não chega (nenhuma atualização fora do act nos testes que não olham o aviso).
      if (path === "/api/legacy-migration-report") return state.s.legacy ? ok(state.s.legacy) : new Promise(() => {});
      throw new Error(`GET inesperado ${path}`);
    },
    post: (path, body) => {
      if (path === "/api/imports") {
        state.s.uploads.push(body as FormData);
        return ok(preview());
      }
      if (path === `/api/imports/${ID}/commit`) {
        state.s.commits.push(body as Record<string, unknown>);
        return ok({ batchId: ID, status: "concluida", created: 3, updated: 0, skipped: 1, failed: 0, duplicateMode: (body as { duplicateMode: string }).duplicateMode, replayed: state.s.commits.length > 1 });
      }
      throw new Error(`POST inesperado ${path}`);
    },
    patch: (path, body) => {
      if (path === `/api/imports/${ID}/mapping`) {
        state.s.patches.push(body as Record<string, unknown>);
        state.s.fields = (body as { columnMap: Array<{ field: string | null }> }).columnMap.map((entry) => entry.field);
        state.s.counts = { total: 5, valid: 4, invalid: 0, duplicates: 1 };
        state.s.rows = [];
        return ok(preview());
      }
      throw new Error(`PATCH inesperado ${path}`);
    },
    delete: (path) => {
      if (path === `/api/imports/${ID}`) return ok(state.s.undo);
      throw new Error(`DELETE inesperado ${path}`);
    },
  });
}

function csvFile(name = "clientes.csv", size?: number): File {
  const file = new File(["Nome do cliente;CPF\nAna;123"], name, { type: "text/csv" });
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  return file;
}

async function goToUpload(user: ReturnType<typeof userEvent.setup>, target = "Clientes") {
  await user.click(screen.getByRole("radio", { name: new RegExp(`^${target}`) }));
  await user.click(screen.getByRole("button", { name: "Continuar" }));
  return screen.findByRole("heading", { name: /Enviar o arquivo/ });
}

async function goToReview(user: ReturnType<typeof userEvent.setup>) {
  await goToUpload(user);
  await user.upload(screen.getByLabelText(/Arquivo da planilha/), csvFile());
  await user.click(screen.getByRole("button", { name: "Enviar e conferir" }));
  return screen.findByRole("heading", { name: /Conferir/ });
}

describe("ImportWizard — assistente de importação e migração (F2-G7)", () => {
  const createObjectURL = vi.fn(() => "blob:fake");
  const revokeObjectURL = vi.fn();

  beforeEach(() => {
    accessState.options = {};
    state.s = freshState();
    for (const fn of Object.values(mockedApi)) fn.mockReset();
    routes();
    setViewport(1280);
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("começa em 'O que importar' com os quatro destinos e a origem 'Descobrir sozinho'", async () => {
    const { container } = renderWithProviders(<ImportWizard />);
    expect(screen.getByRole("heading", { name: /O que importar/ })).toBeInTheDocument();
    const steps = screen.getByRole("list", { name: "Etapas da importação" });
    expect(within(steps).getAllByRole("listitem")).toHaveLength(5);
    expect(within(steps).getByText("O que importar").closest("li")).toHaveAttribute("aria-current", "step");
    for (const name of ["Clientes", "Fornecedores", "Produtos", "Serviços"]) expect(screen.getByRole("radio", { name: new RegExp(`^${name}`) })).toBeInTheDocument();
    expect(screen.getByLabelText("De onde vem a planilha?")).toHaveValue("detectar");
    await expectNoAxeViolations(container);
  });

  it("F2-FIX16: com registros do sistema anterior não trazidos, o topo da Importação avisa quantos", async () => {
    state.s.legacy = { notMigratedCount: 2, items: [{ resource: "deals", id: ID, reason: "cliente_nao_migrado", label: "Negócio antigo" }], generatedAt: "2026-12-02T10:00:00.000Z" };
    renderWithProviders(<ImportWizard />);
    expect(await screen.findByText("2 registros do sistema anterior não foram trazidos na migração.")).toBeInTheDocument();
  });

  it("Tiny só aparece para produtos; serviços não têm ERP (só modelo DZ23 ou outra planilha)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    const origin = () => screen.getByLabelText("De onde vem a planilha?");
    await user.click(screen.getByRole("radio", { name: /^Clientes/ }));
    expect(within(origin()).queryByRole("option", { name: /Tiny/ })).toBeNull();
    expect(within(origin()).getByRole("option", { name: "Conta Azul" })).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: /^Produtos/ }));
    expect(within(origin()).getByRole("option", { name: "Tiny (Olist)" })).toBeInTheDocument();
    await user.selectOptions(origin(), "tiny");
    await user.click(screen.getByRole("radio", { name: /^Serviços/ }));
    expect(within(origin()).queryByRole("option", { name: "Conta Azul" })).toBeNull();
    expect(origin()).toHaveValue("detectar");
  });

  it("destino sem permissão de criar fica desabilitado com o motivo", async () => {
    accessState.options = { denyActions: [["suppliers", "create"]] };
    renderWithProviders(<ImportWizard />);
    expect(screen.getByRole("radio", { name: /^Fornecedores/ })).toBeDisabled();
    expect(screen.getByText(/Seu perfil não pode cadastrar fornecedores/)).toBeInTheDocument();
  });

  it("arquivo de 11 MB é recusado antes do envio (nenhuma chamada ao servidor)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToUpload(user);
    await user.upload(screen.getByLabelText(/Arquivo da planilha/), csvFile("grande.csv", 11 * 1024 * 1024));
    expect(await screen.findByRole("alert")).toHaveTextContent(/10 MB/);
    expect(screen.getByRole("button", { name: "Enviar e conferir" })).toBeDisabled();
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("baixa o modelo DZ23 do destino escolhido", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToUpload(user, "Serviços");
    await user.click(screen.getByRole("button", { name: /Baixar modelo/ }));
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledWith("/api/imports/templates/servicos.csv", expect.objectContaining({ responseType: "blob" })));
    expect(createObjectURL).toHaveBeenCalled();
  });

  it("envia o arquivo e mostra origem detectada, contagens e as linhas com erro com a coluna", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<ImportWizard />);
    await goToReview(user);
    const form = state.s.uploads[0]!;
    expect(form.get("target")).toBe("clientes");
    expect(form.has("source")).toBe(false);
    expect(screen.getByText(/Formato reconhecido: Conta Azul/)).toBeInTheDocument();
    const counts = screen.getByRole("group", { name: "Resumo da planilha" });
    expect(counts).toHaveTextContent("5linhas");
    expect(counts).toHaveTextContent("3prontas para importar");
    expect(counts).toHaveTextContent("1com erro");
    expect(counts).toHaveTextContent("1já cadastradas");
    const errors = await screen.findByRole("list", { name: "Linhas com problema" });
    expect(errors).toHaveTextContent("Linha 4 · coluna CPF: CPF inválido");
    await expectNoAxeViolations(container);
  });

  it("'Baixar erros' baixa o CSV do servidor (valores originais protegidos contra fórmula)", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: /Baixar erros/ }));
    await waitFor(() => expect(mockedApi.get).toHaveBeenCalledWith(`/api/imports/${ID}/errors.csv`, expect.objectContaining({ responseType: "blob" })));
    expect(createObjectURL).toHaveBeenCalled();
  });

  it("mapeamento manual reenvia PATCH mapping e atualiza contagens e erros", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    const mapper = screen.getByRole("group", { name: "Colunas da planilha" });
    const strange = within(mapper).getByLabelText(/Coluna estranha/);
    expect(strange).toHaveValue("");
    await user.selectOptions(strange, "mobile");
    expect(screen.getByRole("button", { name: "Continuar" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Salvar colunas" }));
    await waitFor(() => expect(state.s.patches).toHaveLength(1));
    expect(state.s.patches[0]).toEqual({
      columnMap: [
        { column: 0, field: "name" },
        { column: 1, field: "document" },
        { column: 2, field: "email" },
        { column: 3, field: "mobile" },
      ],
    });
    const counts = screen.getByRole("group", { name: "Resumo da planilha" });
    await waitFor(() => expect(counts).toHaveTextContent("4prontas para importar"));
    // Sem erro sobrando, a lista passa para as já cadastradas (a do servidor veio vazia).
    expect(await screen.findByRole("option", { name: "Com erro (0)" })).toBeInTheDocument();
    expect(await screen.findByText("Nenhuma linha já cadastrada.")).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Linhas com problema" })).toBeNull();
    expect(screen.getByRole("button", { name: "Continuar" })).toBeEnabled();
  });

  it("o mesmo campo em duas colunas é apontado na tela e não salva", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    const mapper = screen.getByRole("group", { name: "Colunas da planilha" });
    await user.selectOptions(within(mapper).getByLabelText(/Coluna estranha/), "email");
    expect(within(mapper).getAllByText(/E-mail já vem de outra coluna/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Salvar colunas" })).toBeDisabled();
    expect(state.s.patches).toHaveLength(0);
  });

  it("formato desconhecido ('planilha'): pede para ligar as colunas, com os campos extras da origem quando houver", async () => {
    state.s.detectedSource = "planilha";
    state.s.fields = [null, null, null, null];
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    expect(screen.getByText(/Não reconhecemos o formato desta planilha/)).toBeInTheDocument();
    expect(screen.getByText(/obrigatório: Nome/)).toBeInTheDocument();
  });

  it("origem Conta Azul mostra os campos extras dela com rótulo", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    const select = within(screen.getByRole("group", { name: "Colunas da planilha" })).getByLabelText(/Coluna estranha/);
    expect(within(select).getByRole("option", { name: "CNPJ (Conta Azul)" })).toBeInTheDocument();
  });

  it("importar pulando duplicados: grava com chave de idempotência; clicar de novo reusa a chave", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    expect(await screen.findByRole("heading", { name: /Importar/ })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /Pular/ })).toBeChecked();
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    expect(await screen.findByRole("heading", { name: /Resultado/ })).toBeInTheDocument();
    expect(state.s.commits[0]).toMatchObject({ duplicateMode: "pular" });
    expect(String(state.s.commits[0]!.idempotencyKey).length).toBeGreaterThanOrEqual(8);
    const summary = screen.getByRole("group", { name: "Resultado da importação" });
    expect(summary).toHaveTextContent("3criados");
    expect(summary).toHaveTextContent("1pulados");
  });

  it("'Atualizar' exige poder editar no destino", async () => {
    accessState.options = { denyActions: [["customers", "edit"]] };
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    expect(screen.getByRole("radio", { name: /Atualizar/ })).toBeDisabled();
  });

  it("erro da gravação aparece com a mensagem do servidor e permite tentar de novo com a MESMA chave", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    mockedApi.post.mockRejectedValueOnce(apiError(409, "IMPORT_IN_PROGRESS", "Esta importação já está sendo gravada. Aguarde alguns instantes e atualize a tela."));
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("já está sendo gravada");
    const firstKey = (mockedApi.post.mock.calls.at(-1)![1] as { idempotencyKey: string }).idempotencyKey;
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    await screen.findByRole("heading", { name: /Resultado/ });
    expect(state.s.commits[0]!.idempotencyKey).toBe(firstKey);
  });

  it("gravação parcial: explica o que ficou de fora e 'Gravar o que faltou' grava de novo", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    mockedApi.post.mockResolvedValueOnce(ok({
      batchId: ID, status: "parcial", created: 2, updated: 0, skipped: 0, failed: 1, duplicateMode: "pular",
      failure: { code: "IMPORT_BLOCK_FAILED", message: "Um bloco não gravou. Grave de novo para tentar o que faltou." }, replayed: false,
    }));
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("1 linha(s) ficaram de fora");
    await user.click(screen.getByRole("button", { name: "Gravar o que faltou" }));
    await waitFor(() => expect(state.s.commits).toHaveLength(1));
    expect(state.s.commits[0]).toMatchObject({ duplicateMode: "pular" });
    expect(await screen.findByText(/Importação concluída/)).toBeInTheDocument();
  });

  it("desfazer: confirma e mostra quantos foram removidos, quantos ficaram e por quê", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    await screen.findByRole("heading", { name: /Resultado/ });
    await user.click(screen.getByRole("button", { name: "Desfazer esta importação" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/o que já foi usado em venda/);
    await user.click(within(dialog).getByRole("button", { name: "Desfazer" }));
    const undo = await screen.findByRole("region", { name: "Importação desfeita" });
    expect(undo).toHaveTextContent("2 removidos");
    expect(undo).toHaveTextContent("1 mantido");
    expect(undo).toHaveTextContent("Linha 3: Já usado em uma venda: fica no cadastro.");
    expect(screen.queryByRole("button", { name: "Desfazer esta importação" })).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("sem data_imports.delete não oferece desfazer", async () => {
    accessState.options = { denyActions: [["data_imports", "delete"]] };
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToReview(user);
    await user.click(screen.getByRole("button", { name: "Continuar" }));
    await user.click(screen.getByRole("button", { name: /Importar agora/ }));
    await screen.findByRole("heading", { name: /Resultado/ });
    expect(screen.queryByRole("button", { name: "Desfazer esta importação" })).toBeNull();
  });

  it("erro do envio (ex.: 413) mostra a mensagem do servidor e continua na etapa", async () => {
    mockedApi.post.mockRejectedValueOnce(apiError(413, "IMPORT_FILE_TOO_LARGE", "Arquivo grande demais: o limite é 10 MB (e 50 MB descompactado, no .xlsx)."));
    const user = userEvent.setup();
    renderWithProviders(<ImportWizard />);
    await goToUpload(user);
    await user.upload(screen.getByLabelText(/Arquivo da planilha/), csvFile("planilha.xlsx"));
    await user.click(screen.getByRole("button", { name: "Enviar e conferir" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("50 MB descompactado");
    expect(screen.getByRole("heading", { name: /Enviar o arquivo/ })).toBeInTheDocument();
  });

  it("390 px: etapas e colunas cabem (sem tabela larga) e sem violação de acessibilidade", async () => {
    setViewport(390);
    const user = userEvent.setup();
    const { container } = renderWithProviders(<ImportWizard />);
    await goToReview(user);
    expect(screen.queryByRole("table")).toBeNull();
    await expectNoAxeViolations(container);
  });
});
