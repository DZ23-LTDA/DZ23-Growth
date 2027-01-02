import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, api, closePeople, control, dbNumber, dbSelect, expectTotal, newCompany, openPerson, openReport, reaisOf, reconciles, record, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/**
 * F6-J2 — queda das conexões com o banco (FIX-POOL) com a tela aberta e parada: o servidor continua de pé (mesmo processo), a próxima
 * navegação funciona sem erro e nenhum dado some. Queda no MEIO de um pedido não é exercitada aqui.
 */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

test("queda das conexões do banco: a API continua de pé, a tela segue e nenhum dado some", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-queda", info);
  await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const contents = () => dbSelect(probe, company, `SELECT (SELECT md5(string_agg(s::text, '|' ORDER BY s.id)) FROM public.sales_documents s) AS vendas,
    (SELECT md5(string_agg(m::text, '|' ORDER BY m.id)) FROM public.inventory_stock_movements m) AS estoque, (SELECT md5(string_agg(l::text, '|' ORDER BY l.id)) FROM public.fin_ledger_entries l) AS razao`);
  const drops: Array<{ dropped: number; pid: number | null }> = [];
  const drop = async () => {
    await page.waitForLoadState("networkidle");
    const result = await control<{ dropped: number; pid: number | null }>(probe, "/derrubar-conexoes");
    expect(result.dropped, "a API tinha conexão aberta para cair").toBeGreaterThan(0);
    drops.push(result);
  };

  await openReport(page, "vendas", "Vendas por canal");
  await expectTotal(page, "Faturamento", reaisOf(62_000));
  const before = await contents();
  expect(Object.values(before[0]!).every((value) => typeof value === "string")).toBe(true);

  await drop();
  await openReport(page, "estoque", "Posição de estoque");
  await expectTotal(page, "Valor do estoque", reaisOf(63_700));
  await reconciles(page);

  await drop();
  const created = await api(page, "POST", "/api/tasks", { title: "Depois da queda SINTETICO", status: "Pendente", priority: "Média" });
  expect(created.status, JSON.stringify(created.error)).toBeLessThan(300);

  await drop();
  await openReport(page, "vendas", "Vendas por canal");
  await expectTotal(page, "Faturamento", reaisOf(62_000));
  await reconciles(page);
  await shot(dono, info, "depois-da-queda-do-banco");

  expect(await contents()).toEqual(before);
  expect(await dbNumber(probe, company, "SELECT count(*)::text AS n FROM public.workspace_records WHERE resource = 'tasks' AND data->>'title' = 'Depois da queda SINTETICO'")).toBe(1);
  // O mesmo processo do começo ao fim: não caiu nem foi trocado.
  expect(drops[0]!.pid).not.toBeNull();
  expect(new Set(drops.map((item) => item.pid)).size).toBe(1);
  const { lines } = await control<{ lines: string[] }>(probe, "/log", { busca: "database.connection_lost" });
  record(info, "queda-do-banco", { quedas: drops.map((item) => item.dropped), linhasDeRegistro: lines.length });
  expect(lines.length).toBeGreaterThan(0);
  await closePeople([dono], info, company);
});
