import { expect, type Browser, type Page, type TestInfo } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { test } from "./helpers/jornada";
import { blockExternalNetwork } from "./helpers/f5-aceite";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, api, brl, closePeople, dbSelect, expectOnlyPanelNotice, newCompany, openPerson, openRoute, plain, record, seed, setServerClock, shot, type Person,
} from "./helpers/f6-aceite";

/** F6-J2 — orçamento que o cliente aprovou pelo link: a tela velha não muda o preço; a tela em dia muda, e a aprovação e o link caem. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

/** O navegador do cliente: sem login, só o link. */
async function openClient(browser: Browser, info: TestInfo) {
  const phone = info.project.name === "mobile-chromium";
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block" });
  context.setDefaultTimeout(30_000);
  await context.clock.install({ time: new Date(PLAN_NOW) });
  const blocked = await blockExternalNetwork(context);
  const page = await context.newPage();
  const refusals: string[] = [];
  page.on("response", (response) => { if (response.status() >= 400) refusals.push(`${response.status()} ${new URL(response.url()).pathname.replace(/quotes\/[^/]+/u, "quotes/<link>")}`); });
  return { page, blocked, refusals, close: () => context.close() };
}

test("orçamento aprovado: a tela velha não muda o preço; com a tela em dia ele volta a aguardar e o link antigo cai", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-orc", info);
  const ids = await seed(probe, company, "principal");
  const dono = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  const created = await api<{ id: string; number: number; document?: { id: string; number: number } }>(page, "POST", "/api/sales/documents", {
    kind: "orcamento", partyId: ids.cliente, issueDate: "2026-12-21", validUntil: "2027-01-20", idempotencyKey: `f6j2-orc-${randomUUID()}`,
    items: [{ itemId: ids.produto1, description: "Parafuso SINTETICO", quantity: "2", unitPriceCents: 1_000 }],
  });
  expect(created.status, JSON.stringify(created.error)).toBe(201);
  const quote = created.data.document ?? created.data;
  const shared = await api<{ url: string }>(page, "POST", `/api/sales/documents/${quote.id}/share`, {});
  expect(shared.status, JSON.stringify(shared.error)).toBeLessThan(300);
  const stored = async () => (await dbSelect<{ status: string; total: number; live: number }>(probe, company, `SELECT d.status, round(d.total * 100)::int AS total,
      (SELECT count(*)::int FROM public.quote_share_links l WHERE l.document_id = d.id AND l.revoked_at IS NULL) AS live FROM public.sales_documents d WHERE d.id = $1`, [quote.id]))[0];
  expect(await stored()).toEqual({ status: "enviado", total: 2_000, live: 1 });

  const edit = async (target: Page) => {
    await openRoute(target, `/dashboard/vendas?editar=${quote.id}`);
    const form = target.getByRole("form", { name: `Editar orçamento nº ${quote.number}` });
    await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue(/^10,00$/u);
    return form;
  };
  const approvedNote = /O cliente já aprovou este orçamento/u;
  const seen: Record<string, unknown> = {};
  // A tela fica aberta desde antes da resposta do cliente.
  const form = await edit(page);
  await expect(form.getByText(approvedNote)).toHaveCount(0);

  const client = await openClient(browser, info);
  await test.step("o cliente abre o link e aprova", async () => {
    await client.page.goto(shared.data.url);
    await expect(client.page.getByRole("heading", { level: 1, name: `Orçamento nº ${quote.number}` })).toBeVisible();
    await client.page.getByRole("button", { name: "Aprovar orçamento" }).click();
    const answer = client.page.getByRole("form", { name: "Aprovar orçamento" });
    await answer.getByLabel(/^Seu nome/u).fill("Cliente SINTETICO");
    await answer.getByRole("button", { name: "Confirmar aprovação" }).click();
    await expect(client.page.getByText("Obrigado! O orçamento foi aprovado.")).toBeVisible();
    expect(await stored()).toEqual({ status: "aprovado", total: 2_000, live: 1 });
  });

  await test.step("tela velha: 409 com a situação e o valor de agora; o digitado fica; nada é gravado", async () => {
    await form.getByLabel("Preço unitário do item 1").fill("12,00");
    const [answer] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === "PATCH" && response.url().includes(quote.id)),
      form.getByRole("button", { name: "Salvar alterações" }).click(),
    ]);
    expect(answer.status()).toBe(409);
    const alert = form.getByRole("alert").filter({ hasText: "mudou depois que você abriu a tela" });
    await expect(alert).toContainText(/Agora ele está aprovado.*no valor de R\$\s20,00/u);
    await expect(alert).toContainText("Nada foi gravado");
    // 2 × 10,00 = 20,00 agora; 2 × 12,00 = 24,00 digitado.
    await expect(alert.getByRole("list", { name: "O que está diferente" })).toContainText(/Total\. Agora: R\$\s20,00\. Você digitou: R\$\s24,00\./u);
    await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("12,00");
    await expect(form.getByText(approvedNote)).toBeVisible();
    await expectOnlyPanelNotice(page);
    expect(await stored()).toEqual({ status: "aprovado", total: 2_000, live: 1 });
    await alert.scrollIntoViewIfNeeded();
    await shot(dono, info, "orcamento-tela-velha", true);
    seen.recusa = await plain(alert);
    await alert.getByRole("button", { name: "Ficar com o atual" }).click();
    await expect(form.getByLabel("Preço unitário do item 1")).toHaveValue("10,00");
    await expect(form.getByRole("alert")).toHaveCount(0);
  });

  await test.step("tela em dia: só a observação não derruba a aprovação", async () => {
    await form.getByLabel("Observações", { exact: true }).fill("Entregar pela manhã SINTETICO");
    await form.getByRole("button", { name: "Salvar alterações" }).click();
    await expect(page.getByText(/^Alterações .*salvas\.$/u)).toBeVisible();
    expect(await stored()).toEqual({ status: "aprovado", total: 2_000, live: 1 });
  });

  await test.step("tela em dia: mudar o valor volta a aguardar a aprovação, o link cai e a tela avisa", async () => {
    const current = await edit(page);
    await expect(current.getByText(approvedNote)).toBeVisible();
    await current.getByLabel("Preço unitário do item 1").fill("15,00");
    await current.getByRole("button", { name: "Salvar alterações" }).click();
    const notice = page.getByText("O orçamento voltou a aguardar a aprovação do cliente e o link antigo não vale mais: envie de novo.");
    await expect(notice).toBeVisible();
    seen.aviso = await plain(notice);
    expect(await stored()).toEqual({ status: "enviado", total: 3_000, live: 0 });
    const panel = page.getByRole("dialog", { name: `Orçamento nº ${quote.number}` });
    await expect(panel).toContainText("Enviado");
    await expect(panel).toContainText(brl(3_000));
    await shot(dono, info, "orcamento-voltou-a-aguardar", true);
    const trail = await dbSelect<{ action: string }>(probe, company, "SELECT action FROM public.audit_trail WHERE action = 'sales.quote.reopen'");
    expect(trail).toHaveLength(1);
  });

  await test.step("o link antigo do cliente não abre mais", async () => {
    expect(client.refusals).toEqual([]);
    await client.page.reload();
    await expect(client.page.getByRole("heading", { level: 1, name: "Este link não vale mais" })).toBeVisible();
    expect([...new Set(client.refusals)]).toEqual(["404 /api/public/quotes/<link>"]);
    expect(client.blocked).toEqual([]);
    await shot({ page: client.page, phone: dono.phone } as Person, info, "orcamento-link-antigo");
  });
  await client.close();
  record(info, "orcamento-tela-velha", { ...seen, banco: await stored() });
  await closePeople([dono], info, company, [new RegExp(`^409 /api/sales/documents/${quote.id}$`, "u")]);
});
