import { expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, REPORTS, api, closePeople, dbSelect, newCompany, openPerson, openReport, pdfText, record, rowWith, runReportsWorker, seed,
  setServerClock, sheetRows, shot, zipEntries,
} from "./helpers/f6-aceite";

/** F6-J2, passo 3 — "Exportação auditada e sem outro tenant": o arquivo baixado pela tela, a trilha dele e a tentativa da empresa B. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

/** A trilha guarda cada campo como [antes, depois]. */
type Trail = { action: string; changes: { format: [null, string]; rowCount: [null, number]; sha256: [null, string] } };
async function download(page: Page, button: string): Promise<{ name: string; path: string; bytes: Buffer; sha256: string }> {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("group", { name: "Exportar" }).getByRole("button", { name: button }).click()]);
  const path = await file.path();
  const bytes = readFileSync(path);
  return { name: file.suggestedFilename(), path, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

test("passo 3: CSV, XLSX e PDF certos, na trilha com hash, e invisíveis para outra empresa", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-exp-a", info);
  const other = await newCompany(probe, "f6-exp-b", info);
  await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  let today = dono;

  await openReport(page, "vendas", "Vendas por canal");
  await page.getByLabel("Agrupar por").selectOption({ label: "Item" });
  await expect(rowWith(page, "Vendas por canal", "=Porca")).toContainText(/R\$\s200,00/u);
  const csv = await download(page, "Exportar CSV");
  const xlsx = await download(page, "Exportar Excel (XLSX)");
  const pdf = await download(page, "Exportar PDF");

  await test.step("CSV: BOM, ponto e vírgula, número com vírgula e fórmula protegida", async () => {
    expect([...csv.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = csv.bytes.toString("utf8");
    expect(text).toContain("Vendas por canal");
    expect(text).toContain("\r\n");
    const line = text.split("\r\n").find((row) => row.includes("Porca"))!;
    expect(line).toMatch(/(^|;)"?'=Porca/u);
    expect(line).toContain(";200,00");
    expect(text).not.toMatch(/(^|;|\n)=/u);
  });
  await test.step("XLSX: abre, o dinheiro é número e a fórmula é texto", async () => {
    const entries = zipEntries(xlsx.path);
    const rows = sheetRows(entries);
    const row = rows.find((cells) => cells.some((cell) => typeof cell === "string" && cell.includes("Porca")))!;
    expect(row).toContain(200);
    expect([...entries].filter(([name, body]) => name.startsWith("xl/worksheets/") && body.includes("<f>"))).toEqual([]);
  });
  await test.step("PDF: título, período, total e conferência sem diferença", async () => {
    expect(pdf.bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const text = pdfText(pdf.bytes);
    expect(text).toMatch(/^Relatório de vendas por canal/u);
    expect(text).toMatch(/01\/12\/2026/u);
    expect(text).toMatch(/620,00/u);
    expect(text).toMatch(/Conferência: diferença R\$\s0,00 \(relatório R\$\s620,00; fonte R\$\s620,00\)/u);
    record(info, "exportacao-pdf", text.split("\n"));
  });

  await test.step("negativo sai como número, sem aspa", async () => {
    await openReport(page, "movimentacoes_estoque", "Movimentações de estoque");
    const moves = await download(page, "Exportar CSV");
    const text = moves.bytes.toString("utf8");
    expect(text).toMatch(/;-\d+,\d+/u);
    expect(text).not.toMatch(/;"?'-\d/u);
  });

  await test.step("trilha: formato, linhas e o hash do arquivo que chegou ao aparelho", async () => {
    const trail = await dbSelect<Trail>(probe, company, "SELECT action, changes FROM public.audit_trail WHERE action = 'reports.export.created' ORDER BY occurred_at");
    expect(trail).toHaveLength(4);
    for (const [file, format] of [[csv, "csv"], [xlsx, "xlsx"], [pdf, "pdf"]] as const) {
      const entry = trail.find((item) => item.changes.format[1] === format && item.changes.sha256[1] === file.sha256);
      expect(entry, `trilha do ${format} com o hash do arquivo baixado`).toBeTruthy();
      expect(entry!.changes.rowCount[1]).toBe(3);
    }
    record(info, "exportacao-trilha", trail);
    await page.goto("/dashboard/configuracoes/auditoria");
    const row = rowWith(page, "Eventos da auditoria", /Exportação CSV gerada na hora \(3 linhas\)/u);
    await expect(row.first()).toBeVisible();
    await shot(dono, info, "auditoria-exportacao");
    await row.first().click();
    const panel = page.getByRole("dialog");
    await expect(panel).toContainText(csv.sha256);
    await shot(dono, info, "auditoria-exportacao-detalhe");
    await page.keyboard.press("Escape");
  });

  await test.step("segundo plano: pedido, gerado pelo worker, baixado pela lista", async () => {
    const asked = await api<{ export: { id: string } }>(page, "POST", "/api/reports/exports", { source: { kind: "biblioteca", reportKey: "compras" }, format: "csv", filters: { preset: "mes_atual" }, idempotencyKey: `f6-exp-${company.key}` });
    expect(asked.status, JSON.stringify(asked.error)).toBeLessThan(300);
    await runReportsWorker(page, company, "exportacoes-pendentes", PLAN_NOW);
    // O link do armazenamento vale 5 minutos e quem confere é o relógio REAL do armazenamento: daqui em diante a API também usa o real.
    await closePeople([dono], info, company);
    await setServerClock(probe, null);
    today = await openPerson(browser, info, company, "dono", { now: null });
    await today.page.goto(`${REPORTS}?aba=exportacoes`);
    const button = today.page.getByRole("button", { name: "Baixar Compras em CSV" });
    await expect(button).toBeVisible();
    await shot(today, info, "exportacoes-lista", true);
    const [file] = await Promise.all([today.page.waitForEvent("download"), button.click()]);
    expect(readFileSync(await file.path()).toString("utf8")).toContain("Compras");
  });

  const outsider = await openPerson(browser, info, other, "dono", { now: null });
  await test.step("dono da empresa B com o endereço da A: não encontrado, na API e na tela", async () => {
    const files = await dbSelect<{ id: string }>(probe, company, "SELECT id FROM public.report_exports WHERE status = 'pronto'");
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) for (const path of [`/api/reports/exports/${file.id}`, `/api/reports/exports/${file.id}/download`, `/api/reports/exports/${file.id}/download?modo=link`]) {
      const answer = await api(outsider.page, "GET", path);
      expect(answer.status, path).toBe(404);
      expect(answer.error?.code).toBe("REPORT_EXPORT_NOT_FOUND");
    }
    await outsider.page.goto(`${REPORTS}?aba=exportacoes&id=${files[0]!.id}`);
    await expect(outsider.page.getByRole("alert").filter({ hasText: /não encontrada/iu })).toBeVisible();
    await expect(outsider.page.getByRole("button", { name: /^Baixar/u })).toHaveCount(0);
    await shot(outsider, info, "exportacao-de-outra-empresa");
  });
  await closePeople([today], info, company);
  await closePeople([outsider], info, other, [/^404 \/api\/reports\/exports\//u]);
});
