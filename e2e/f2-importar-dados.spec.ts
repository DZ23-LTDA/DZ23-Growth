import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Route, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { urlDaApiDoE2E } from "./helpers/alvo-explicito";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F2-G7 — assistente de importação e migração no navegador real, com a API da E1/E2 simulada
 * (`page.route`, mesmo molde de `f2-funil.spec.ts` e `f2-lgpd-titular.spec.ts`: nada sai da máquina).
 *
 * Jornada: Clientes vazio → "Importar planilha" → Importar dados (destino já escolhido) → envio
 * multipart de uma planilha sintética no layout da Conta Azul → origem detectada, contagens e erro
 * por linha com a coluna → ligar uma coluna à mão (PATCH mapping) → "Baixar erros" → importar
 * (idempotencyKey) → resultado → desfazer (quantos ficaram e por quê) → recarregar retoma pelo
 * GET /api/imports/:id. Arquivo de 11 MB é recusado sem sair do navegador. 390 px sem rolagem lateral.
 * A rota é ligada no `router.tsx` pelo coordenador (junção); a verificação usa o build com o trecho.
 */
const apiUrl = urlDaApiDoE2E();
const shotsDir = process.env.E2E_EVIDENCIA_DIR;
const TAGS = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HEADER = ["Nome do cliente", "E-mail", "CPF", "CNPJ", "Telefone", "Código interno"];
// Planilha SINTÉTICA no layout de clientes da Conta Azul (só os cabeçalhos do layout; CPFs inventados).
const CSV = `${HEADER.join(";")}\r\nAna Lima;ana@exemplo.com;52998224725;;(11) 3333-4444;A1\r\nBruno Reis;bruno@exemplo.com;123;;;B2\r\n`;

interface State {
  uploads: Array<{ contentType: string; body: string }>;
  patches: unknown[];
  commits: Array<Record<string, unknown>>;
  deletes: number;
  fields: Array<string | null>;
  status: string;
  commitResult: Record<string, unknown> | null;
  undoResult: Record<string, unknown> | null;
}

function newState(): State {
  return { uploads: [], patches: [], commits: [], deletes: 0, fields: ["name", "email", "document", "cnpj", "phone", null], status: "previa", commitResult: null, undoResult: null };
}

function counts(state: State) {
  return state.fields[5] === null ? { total: 2, valid: 1, invalid: 1, duplicates: 0 } : { total: 2, valid: 1, invalid: 1, duplicates: 0 };
}

function columnMap(state: State) {
  return HEADER.map((header, column) => ({ column, header, field: state.fields[column] ?? null }));
}

function preview(state: State) {
  return { batchId: ID, status: "previa", detectedSource: "conta_azul", columnMap: columnMap(state), counts: counts(state), sampleErrors: ["Linha 3, coluna CPF: CPF inválido"] };
}

function batch(state: State) {
  return {
    id: ID, target: "clientes", source: "conta_azul", status: state.status, fileName: "clientes-conta-azul.csv", fileSha256: "f".repeat(64),
    counts: counts(state), createdCount: state.commitResult ? 1 : 0, updatedCount: 0, columnMap: columnMap(state),
    duplicateMode: state.commitResult ? "pular" : null, commitResult: state.commitResult, undoResult: state.undoResult,
    createdBy: "dono-a", createdAt: "2026-12-02T12:00:00.000Z", updatedAt: "2026-12-02T12:00:00.000Z",
  };
}

async function capture(page: Page, testInfo: TestInfo, name: string, fullPage = false) {
  const body = await page.screenshot({ fullPage, animations: "disabled" });
  await testInfo.attach(name, { body, contentType: "image/png" });
  if (shotsDir) {
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(join(shotsDir, `${name}.png`), body);
  }
}

/**
 * O ponteiro sai de cima dos botões antes da análise: depois de um clique, o botão que aparece sob o
 * cursor fica em `hover` e o axe mediria a cor de passagem do mouse, não a do estado em repouso.
 */
async function axe(page: Page) {
  await page.mouse.move(0, 0);
  // Diálogo abrindo (fade/zoom): mede quando a animação de entrada termina, não no meio da opacidade.
  await page.waitForFunction(() => document.getAnimations().every((animation) => animation.playState !== "running"), undefined, { timeout: 5_000 }).catch(() => undefined);
  const result = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  return result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")}${process.env.G7_AXE_DEBUG ? ` ${n.failureSummary}` : ""}`).join(" | ")}`);
}

async function mockImportsApi(page: Page, state: State) {
  const apiOrigin = new URL(apiUrl).origin;
  await page.context().route("**/*", async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== apiOrigin || req.method() === "OPTIONS") return route.fallback();
    const cors = { "access-control-allow-origin": req.headers().origin ?? "*", "access-control-allow-credentials": "true" };
    const json = (status: number, data: unknown) => route.fulfill({
      status, contentType: "application/json", headers: cors,
      body: JSON.stringify(status < 400 ? { success: true, data } : { success: false, data: null, error: data }),
    });
    const csv = (body: string) => route.fulfill({ status: 200, contentType: "text/csv; charset=utf-8", headers: cors, body });
    const path = url.pathname;
    const method = req.method();
    if (path === "/api/parties" && method === "GET") return json(200, { items: [], total: 0, page: 1, pageSize: 20 });
    if (path === "/api/imports" && method === "POST") {
      const body = req.postDataBuffer()?.toString("latin1") ?? "";
      state.uploads.push({ contentType: req.headers()["content-type"] ?? "", body });
      return json(201, preview(state));
    }
    if (path === "/api/imports/templates/clientes.csv") return csv("﻿Nome;Tipo de pessoa;CPF/CNPJ\r\n");
    if (path === `/api/imports/${ID}` && method === "GET") return json(200, batch(state));
    if (path === `/api/imports/${ID}/rows`) {
      const status = url.searchParams.get("status");
      const items = status === "invalida"
        ? [{ rowNumber: 3, status: "invalida", errors: [{ column: "CPF", field: "document", message: "CPF inválido" }], raw: ["Bruno Reis", "bruno@exemplo.com", "123", "", "", "B2"], normalized: null, recordId: null }]
        : [];
      return json(200, { items, total: items.length, page: 1, pageSize: 50 });
    }
    if (path === `/api/imports/${ID}/errors.csv`) return csv("﻿Linha;Situação;Erros;Nome do cliente;CPF\r\n3;invalida;Coluna CPF: CPF inválido;Bruno Reis;'=1+1\r\n");
    if (path === `/api/imports/${ID}/mapping` && method === "PATCH") {
      const body = req.postDataJSON() as { columnMap: Array<{ column: number; field: string | null }> };
      state.patches.push(body);
      state.fields = body.columnMap.map((entry) => entry.field);
      return json(200, preview(state));
    }
    if (path === `/api/imports/${ID}/commit` && method === "POST") {
      const body = req.postDataJSON() as Record<string, unknown>;
      state.commits.push(body);
      state.status = "concluida";
      state.commitResult = { status: "concluida", created: 1, updated: 0, skipped: 0, failed: 0, duplicateMode: body.duplicateMode };
      return json(200, { ...state.commitResult, batchId: ID, replayed: state.commits.length > 1 });
    }
    if (path === `/api/imports/${ID}` && method === "DELETE") {
      state.deletes += 1;
      state.status = "desfeita";
      state.undoResult = { removed: 0, kept: 1, keptReasons: [{ rowNumber: 2, recordId: "r-ana", reason: "EM_USO", message: "Já usado em uma venda: fica no cadastro." }], updatedNotReverted: 0 };
      return json(200, state.undoResult);
    }
    return route.fallback();
  });
}

async function startFromContacts(page: Page) {
  await openRoute(page, "/dashboard/contatos");
  await expect(page.getByText("Nenhum cliente cadastrado ainda")).toBeVisible();
  await expect(page.locator("header").getByRole("link", { name: "Importar" })).toBeVisible();
  await page.getByRole("link", { name: "Importar planilha" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Importar dados" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Clientes" })).toBeChecked();
}

async function uploadSheet(page: Page) {
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page.getByRole("heading", { name: /Enviar o arquivo/ })).toBeFocused();
  await page.getByLabel(/Arquivo da planilha/).setInputFiles({ name: "clientes-conta-azul.csv", mimeType: "text/csv", buffer: Buffer.from(CSV, "utf8") });
  await page.getByRole("button", { name: "Enviar e conferir" }).click();
  await expect(page.getByRole("heading", { name: /Conferir/ })).toBeVisible();
}

test.describe("F2-G7 — Importar dados (API simulada)", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "Fluxo de tela; um navegador basta (o contrato é o mesmo).");

  test("Clientes vazio → assistente → conferir, ligar coluna, baixar erros, importar, desfazer e retomar", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Jornada completa no projeto desktop; 390 px tem teste próprio.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockImportsApi(page, state);

    await startFromContacts(page);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-01-escolher");

    // Modelo DZ23 para baixar.
    await page.getByRole("button", { name: "Continuar" }).click();
    const templateDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: /Baixar modelo/ }).click();
    expect((await templateDownload).suggestedFilename()).toBe("modelo-dz23-clientes.csv");
    await page.getByRole("button", { name: "Voltar" }).click();

    await uploadSheet(page);
    // Envio multipart de verdade (boundary do navegador), com o destino e SEM origem (detectar).
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(state.uploads[0]!.body).toContain('name="target"\r\n\r\nclientes');
    expect(state.uploads[0]!.body).not.toContain('name="source"');
    expect(state.uploads[0]!.body).toContain('filename="clientes-conta-azul.csv"');
    await expect(page).toHaveURL(new RegExp(`lote=${ID}`));

    await expect(page.getByText(/Formato reconhecido: Conta Azul/)).toBeVisible();
    const resumo = page.getByRole("group", { name: "Resumo da planilha" });
    await expect(resumo).toContainText("2linhas");
    await expect(resumo).toContainText("1com erro");
    await expect(page.getByRole("list", { name: "Linhas com problema" })).toContainText("Linha 3 · coluna CPF: CPF inválido");
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-02-conferir", true);

    // Ligar a coluna "Código interno" à mão (por teclado no <select>) → PATCH mapping.
    const codigo = page.getByLabel(/Código interno/);
    await codigo.focus();
    await codigo.selectOption("notes");
    await expect(page.getByRole("button", { name: "Continuar" })).toBeDisabled();
    await page.getByRole("button", { name: "Salvar colunas" }).click();
    await expect.poll(() => state.patches.length).toBe(1);
    expect(state.patches[0]).toEqual({ columnMap: HEADER.map((_, column) => ({ column, field: ["name", "email", "document", "cnpj", "phone", "notes"][column] })) });
    await expect(page.getByRole("button", { name: "Continuar" })).toBeEnabled();

    // Baixar erros: arquivo do servidor, com a fórmula neutralizada por apóstrofo.
    const errorsDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: /Baixar erros/ }).click();
    const download = await errorsDownload;
    expect(download.suggestedFilename()).toBe("erros-importacao-clientes.csv");
    const saved = await download.path();
    expect(readFileSync(saved!, "utf8")).toContain("'=1+1");

    await page.getByRole("button", { name: "Continuar" }).click();
    await expect(page.getByRole("radio", { name: /Pular/ })).toBeChecked();
    await capture(page, testInfo, "g7-03-importar");
    await page.getByRole("button", { name: "Importar agora" }).click();
    await expect(page.getByRole("heading", { name: /Resultado/ })).toBeFocused();
    expect(state.commits[0]).toMatchObject({ duplicateMode: "pular" });
    expect(String(state.commits[0]!.idempotencyKey)).toMatch(/^importacao_/);
    await expect(page.getByRole("group", { name: "Resultado da importação" })).toContainText("1criados");
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-04-resultado");

    await page.getByRole("button", { name: "Desfazer esta importação" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("o que já foi usado em venda");
    expect(await axe(page)).toEqual([]);
    await dialog.getByRole("button", { name: "Desfazer" }).click();
    const undo = page.getByRole("region", { name: "Importação desfeita" });
    await expect(undo).toContainText("0 removidos");
    await expect(undo).toContainText("1 mantido");
    await expect(undo).toContainText("Linha 2: Já usado em uma venda: fica no cadastro.");
    expect(state.deletes).toBe(1);
    await capture(page, testInfo, "g7-05-desfeita");

    // Recarregar retoma pelo GET /api/imports/:id (resultado e desfazer salvos no lote).
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("region", { name: "Importação desfeita" })).toContainText("1 mantido");
    await expect(page.getByRole("button", { name: "Desfazer esta importação" })).toHaveCount(0);
    expect(external).toEqual([]);
  });

  test("arquivo de 11 MB é recusado antes do envio", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Projeto desktop.");
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockImportsApi(page, state);
    await openRoute(page, "/dashboard/configuracoes/importar-dados?destino=produtos");
    await expect(page.getByRole("radio", { name: "Produtos" })).toBeChecked();
    await page.getByRole("button", { name: "Continuar" }).click();
    await page.getByLabel(/Arquivo da planilha/).setInputFiles({ name: "produtos.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.alloc(11 * 1024 * 1024, 65) });
    await expect(page.getByRole("alert")).toContainText("10 MB");
    await expect(page.getByRole("button", { name: "Enviar e conferir" })).toBeDisabled();
    expect(state.uploads).toHaveLength(0);
    await capture(page, testInfo, "g7-06-arquivo-grande");
    expect(external).toEqual([]);
  });

  test("390 px: escolher, conferir e resultado sem rolagem lateral e sem violação do axe", async ({ page, context }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium", "Mede 390 px no projeto desktop redimensionado.");
    await page.setViewportSize({ width: 390, height: 844 });
    const external = await prepareOwnerSession(context, apiUrl, "comercio");
    const state = newState();
    await mockImportsApi(page, state);
    await startFromContacts(page);
    const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
    expect(await noOverflow()).toBe(true);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-07-390-escolher", true);
    await uploadSheet(page);
    expect(await noOverflow()).toBe(true);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-08-390-conferir", true);
    await page.getByRole("button", { name: "Continuar" }).click();
    await page.getByRole("button", { name: "Importar agora" }).click();
    await expect(page.getByRole("heading", { name: /Resultado/ })).toBeVisible();
    expect(await noOverflow()).toBe(true);
    expect(await axe(page)).toEqual([]);
    await capture(page, testInfo, "g7-09-390-resultado", true);
    expect(external).toEqual([]);
  });
});
