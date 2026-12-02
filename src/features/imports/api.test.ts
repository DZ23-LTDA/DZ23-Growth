import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { apiError, apiMock, ok } from "@/test/parties";

import {
  MAX_IMPORT_FILE_BYTES,
  checkImportFile,
  commitImport,
  downloadImportErrors,
  downloadImportTemplate,
  getImportBatch,
  importErrorMessage,
  listImportRows,
  undoImport,
  updateImportMapping,
  uploadImport,
} from "./api";

vi.mock("@/lib/api", () => ({ api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
const mockedApi = apiMock(api);
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fileOf(name: string, size: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: size });
  return file;
}

describe("features/imports/api (F2-G7, consome E1/E2)", () => {
  beforeEach(() => {
    for (const fn of Object.values(mockedApi)) fn.mockReset();
  });

  it("arquivo acima de 10 MB é recusado antes do envio, com a próxima ação", () => {
    expect(MAX_IMPORT_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(checkImportFile(fileOf("clientes.csv", 11 * 1024 * 1024))).toMatch(/10 MB/);
    expect(checkImportFile(fileOf("clientes.csv", MAX_IMPORT_FILE_BYTES))).toBeNull();
    expect(checkImportFile(fileOf("planilha.xlsx", 2048))).toBeNull();
    expect(checkImportFile(fileOf("planilha.XLSX", 2048))).toBeNull();
    expect(checkImportFile(fileOf("planilha.xls", 2048))).toMatch(/\.xlsx ou \.csv/);
    expect(checkImportFile(fileOf("vazia.csv", 0))).toMatch(/vazio/);
  });

  it("envio: multipart com file, target e source; 'detectar' não manda source", async () => {
    mockedApi.post.mockResolvedValue(ok({ batchId: ID, status: "previa", detectedSource: "conta_azul", columnMap: [], counts: { total: 1, valid: 1, invalid: 0, duplicates: 0 }, sampleErrors: [] }));
    const file = fileOf("clientes.csv", 100);
    const preview = await uploadImport({ file, target: "clientes", source: "detectar" });
    expect(preview.detectedSource).toBe("conta_azul");
    const [path, body, options] = mockedApi.post.mock.calls[0]!;
    expect(path).toBe("/api/imports");
    expect(body).toBeInstanceOf(FormData);
    const form = body as FormData;
    expect(form.get("target")).toBe("clientes");
    expect(form.has("source")).toBe(false);
    expect(form.get("file")).toBe(file);
    expect(options).toMatchObject({ skipGlobalErrorHandler: true, retry: false });

    await uploadImport({ file, target: "produtos", source: "tiny" });
    expect((mockedApi.post.mock.calls[1]![1] as FormData).get("source")).toBe("tiny");
  });

  it("envio recusa arquivo grande sem chamar o servidor", async () => {
    await expect(uploadImport({ file: fileOf("x.csv", 11 * 1024 * 1024), target: "clientes", source: "detectar" })).rejects.toThrow(/10 MB/);
    expect(mockedApi.post).not.toHaveBeenCalled();
  });

  it("caminhos de lote, linhas, mapeamento, gravação, desfazer, erros e modelo", async () => {
    mockedApi.get.mockResolvedValue(ok({ id: ID, items: [], total: 0, page: 1, pageSize: 50 }));
    mockedApi.patch.mockResolvedValue(ok({ batchId: ID }));
    mockedApi.post.mockResolvedValue(ok({ batchId: ID, status: "concluida" }));
    mockedApi.delete.mockResolvedValue(ok({ removed: 1, kept: 0, keptReasons: [], updatedNotReverted: 0 }));

    await getImportBatch(ID);
    expect(mockedApi.get).toHaveBeenLastCalledWith(`/api/imports/${ID}`, expect.anything());
    await listImportRows(ID, { status: "invalida", page: 2, pageSize: 50 });
    expect(mockedApi.get).toHaveBeenLastCalledWith(`/api/imports/${ID}/rows`, expect.objectContaining({ query: { status: "invalida", page: 2, pageSize: 50 } }));
    await updateImportMapping(ID, [{ column: 0, field: "name" }, { column: 1, field: null }]);
    expect(mockedApi.patch).toHaveBeenLastCalledWith(`/api/imports/${ID}/mapping`, { columnMap: [{ column: 0, field: "name" }, { column: 1, field: null }] }, expect.anything());
    await commitImport(ID, { duplicateMode: "pular", idempotencyKey: "imp_12345678" });
    expect(mockedApi.post).toHaveBeenLastCalledWith(`/api/imports/${ID}/commit`, { duplicateMode: "pular", idempotencyKey: "imp_12345678" }, expect.anything());
    const undo = await undoImport(ID);
    expect(undo.removed).toBe(1);
    expect(mockedApi.delete).toHaveBeenLastCalledWith(`/api/imports/${ID}`, expect.anything());

    mockedApi.get.mockResolvedValue(new Blob(["a;b"]));
    await downloadImportErrors(ID);
    expect(mockedApi.get).toHaveBeenLastCalledWith(`/api/imports/${ID}/errors.csv`, expect.objectContaining({ responseType: "blob" }));
    await downloadImportTemplate("servicos");
    expect(mockedApi.get).toHaveBeenLastCalledWith("/api/imports/templates/servicos.csv", expect.objectContaining({ responseType: "blob" }));
  });

  it("mensagem de erro: a do servidor (já em português com a próxima ação) ou uma genérica", () => {
    expect(importErrorMessage(apiError(413, "IMPORT_FILE_TOO_LARGE", "Arquivo grande demais: o limite é 10 MB."))).toBe("Arquivo grande demais: o limite é 10 MB.");
    expect(importErrorMessage(new Error("boom"))).toMatch(/Não foi possível/);
  });
});
