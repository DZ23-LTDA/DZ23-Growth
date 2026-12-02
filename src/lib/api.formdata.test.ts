import { afterEach, describe, expect, it, vi } from "vitest";

import { apiRequest } from "./api";

/**
 * F2-G7 — envio de arquivo (multipart). Com `FormData` o navegador precisa montar o
 * `Content-Type: multipart/form-data; boundary=...` sozinho; se o cliente HTTP forçar
 * `application/json`, o servidor recebe o arquivo como JSON inválido.
 */
describe("apiRequest com FormData (F2-G7)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("não força Content-Type JSON e envia o FormData como veio", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { ok: true } }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const form = new FormData();
    form.append("target", "clientes");
    form.append("file", new File(["Nome\nAna"], "clientes.csv", { type: "text/csv" }));

    await apiRequest("/api/imports", { method: "POST", body: form, retry: false, skipAuth: true, skipGlobalErrorHandler: true });

    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.body).toBe(form);
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
  });

  it("corpo de objeto continua indo como JSON", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: {} }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await apiRequest("/api/x", { method: "POST", body: { a: 1 }, retry: false, skipAuth: true, skipGlobalErrorHandler: true });
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(init.body).toBe('{"a":1}');
  });
});
