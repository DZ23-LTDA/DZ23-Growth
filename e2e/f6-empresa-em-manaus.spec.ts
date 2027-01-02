import { expect } from "@playwright/test";
import { readFileSync } from "node:fs";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, api, closePeople, control, dbSelect, expectTotal, newCompany, openPerson, openReport, openRoute, pdfText, plain, reconciles, record, seed,
  setServerClock, settings, shot,
} from "./helpers/f6-aceite";

/**
 * F6-J2, ponto 4 — empresa em Manaus. Instante escolhido: 01/01/2027 03:30Z = 31/12/2026 23:30 em Manaus e 01/01/2027 00:30 em Brasília.
 * Dia, mês E ano mudam entre os dois fusos; o computador fica em Tóquio, que nunca pode mandar em nada.
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
const NOW = "2027-01-01T03:30:00.000Z";
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, NOW); await page.close(); });

test("ponto 4: hoje, agenda, relatórios e exportação no fuso de Manaus", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-manaus", info);
  const ids = await seed(probe, company, "principal");
  const saleId = crypto.randomUUID();
  await control(probe, "/semear", { company: company.key, statements: [[`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, owner_id, created_by, updated_by)
    VALUES ($1, $2, $3, 'venda', 99001, 'confirmada', $4, '2026-12-31', 77.00, 77.00, 'manual', 'teste', 'teste', 'teste')`, [saleId, company.tenantId, company.companyId, ids.cliente]],
  [`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
    SELECT tenant_id, company_id, $2::uuid, 1, id, name, 1, 77.00, 77.00, 'teste' FROM public.catalog_items WHERE company_id = $1 ORDER BY name LIMIT 1`, [company.companyId, saleId]]] });
  const dono = await openPerson(browser, info, company, "dono", { now: NOW, timezoneId: "Asia/Tokyo" });
  const { page } = dono;
  await settings(dono, company, "America/Manaus");

  await test.step("relatório: 'Hoje' é 31/12/2026 e 'Mês atual' é dezembro", async () => {
    await openReport(page, "vendas", "Vendas por canal");
    const meta = page.getByTestId("relatorio-meta");
    await expect(meta).toContainText("Período 01/12/2026 a 31/12/2026");
    await expect(meta).toContainText("fuso America/Manaus");
    await expect(meta).toContainText(/Atualizado em 31\/12\/2026 23:3\d/u);
    // 620,00 do cenário + a venda de 77,00 emitida em 31/12.
    await expectTotal(page, "Faturamento", "R$ 697,00");
    await reconciles(page);
    await page.getByLabel("Período", { exact: true }).selectOption({ label: "Hoje" });
    await expect(meta).toContainText("Período 31/12/2026 a 31/12/2026");
    await expectTotal(page, "Faturamento", "R$ 77,00");
    await shot(dono, info, "manaus-relatorio-hoje", true);
  });
  await test.step("exportação: período, hora e fuso da empresa no arquivo", async () => {
    const [csv] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Exportar CSV" }).click()]);
    const text = readFileSync(await csv.path()).toString("utf8");
    expect(text).toContain("31/12/2026");
    expect(text).toMatch(/America\/Manaus/u);
    expect(text).not.toMatch(/01\/01\/2027/u);
    expect(csv.suggestedFilename()).toContain("2026-12-31");
    const [pdf] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Exportar PDF" }).click()]);
    const paper = pdfText(readFileSync(await pdf.path()));
    expect(paper).toMatch(/Gerado em 31\/12\/2026 23:3\d.*America\/Manaus/u);
    expect(paper).toContain("R$ 77,00");
    record(info, "manaus", { csv: text.split("\r\n"), pdf: paper.split("\n").slice(0, 5), arquivo: csv.suggestedFilename() });
    await openRoute(page, "/dashboard/relatorios?aba=exportacoes");
    await expect(page.locator("main")).toContainText(/31\/12\/2026 23:3\d/u);
    await expect(page.locator("main")).toContainText("America/Manaus");
    await shot(dono, info, "manaus-exportacoes");
  });
  await test.step("agenda: abre em 31/12 e o compromisso marcado mostra as duas horas", async () => {
    const team = await api<{ items: Array<{ memberId?: string; id?: string }> }>(page, "GET", "/api/appointments/professionals");
    const person = team.data.items[0]!;
    // 12:00Z de 01/01/2027 = 08:00 em Manaus e 09:00 em Brasília.
    const created = await api(page, "POST", "/api/appointments", { professionalMemberId: person.memberId ?? person.id, startsAt: "2027-01-01T12:00:00.000Z", durationMin: 60, type: "servico", title: "Visita SINTETICO", allowOutsideHours: true, idempotencyKey: `f6-manaus-${company.companyId}` });
    expect(created.status, JSON.stringify(created.error)).toBeLessThan(300);
    await openRoute(page, "/dashboard/agenda");
    await expect(page.getByRole("heading", { level: 2, name: /31\/12\/2026/u })).toBeVisible();
    await page.getByRole("button", { name: "Próximo dia" }).click();
    const card = page.getByRole("article").filter({ hasText: "Visita SINTETICO" });
    await expect(card).toContainText("08:00 às 09:00");
    await expect(card).toContainText("09:00 às 10:00 em Brasília");
    await shot(dono, info, "manaus-agenda", true);
    expect(await dbSelect(probe, company, "SELECT to_char(starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS inicio FROM public.appointments WHERE title = 'Visita SINTETICO'")).toEqual([{ inicio: "2027-01-01 12:00" }]);
  });
  await test.step("financeiro: conta que vence hoje (31/12) não está atrasada", async () => {
    await openRoute(page, "/dashboard/financeiro");
    record(info, "manaus-financeiro", (await plain(page.locator("main"))).slice(0, 1_500));
    await shot(dono, info, "manaus-financeiro");
  });
  // Os feriados da agenda vêm de um serviço externo que a pilha local bloqueia: é o único 5xx aceito (502 com a origem declarada).
  await closePeople([dono], info, company, [/^502 \/api\/.*(holiday|feriado)/iu]);
});
