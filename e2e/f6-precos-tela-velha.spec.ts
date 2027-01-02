import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

import { test } from "./helpers/jornada";
import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, api, closePeople, dbSelect, expectOnlyPanelNotice, newCompany, openPerson, openRoute, plain, record, seed, setServerClock, shot,
} from "./helpers/f6-aceite";

/** F6-J2 — duas pessoas no mesmo cadastro: a tela velha não devolve o preço antigo do produto nem apaga o preço da outra na tabela. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const CHANGED = "mudou depois que você abriu a tela";

test("produto: salvar só a descrição depois do reajuste não devolve o preço antigo", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-prod", info);
  const ids = await seed(probe, company, "principal");
  const stored = async () => (await dbSelect<{ price: number; description: string | null }>(probe, company, "SELECT round(sale_price * 100)::int AS price, description FROM public.catalog_items WHERE id = $1", [ids.produto1]))[0];
  const dono = await openPerson(browser, info, company, "dono");
  const other = await openPerson(browser, info, company, "dono");
  const { page } = dono;
  /** Reajuste em massa de 10 %, pelas mesmas duas rotas do diálogo "Reajustar preços". */
  const adjust = async () => {
    const preview = await api<{ previewToken: string }>(other.page, "POST", "/api/catalog/price-adjustments/preview", { filter: { itemIds: [ids.produto1] }, mode: "percentual", value: 1_000, rounding: "nenhum" });
    expect(preview.status, JSON.stringify(preview.error)).toBe(200);
    const applied = await api(other.page, "POST", "/api/catalog/price-adjustments", { previewToken: preview.data.previewToken, idempotencyKey: `f6j2-reajuste-${randomUUID()}` });
    expect(applied.status, JSON.stringify(applied.error)).toBeLessThan(300);
  };
  const open = async () => {
    await openRoute(page, `/dashboard/produtos?registro=${ids.produto1}`);
    const panel = page.getByRole("dialog", { name: "Editar Parafuso SINTETICO" });
    await expect(panel).toBeVisible();
    return panel;
  };
  const seen: Record<string, unknown> = {};
  const before = (await stored())!;
  expect(before.price).toBe(1_000);

  await test.step("só a descrição mudou na tela: o aviso mostra o preço de agora e salvar mantém o preço reajustado", async () => {
    const panel = await open();
    await expect(panel.getByLabel("Preço de venda *")).toHaveValue("10,00");
    await panel.getByLabel("Descrição", { exact: true }).fill("Aço zincado SINTETICO");
    await adjust();
    // 10,00 × 1,10 = 11,00.
    expect(await stored()).toEqual({ price: 1_100, description: before.description });
    await panel.getByRole("button", { name: "Salvar", exact: true }).click();
    const alert = panel.getByRole("alert").filter({ hasText: CHANGED });
    await expect(alert).toContainText(/O preço de venda agora é R\$\s11,00/u);
    const differences = alert.getByRole("list", { name: "O que está diferente" });
    await expect(differences).toContainText("Você digitou: Aço zincado SINTETICO");
    await expect(differences).not.toContainText("Preço de venda");
    await expectOnlyPanelNotice(page);
    await shot(dono, info, "produto-tela-velha-descricao", true);
    seen.descricao = await plain(alert);
    await alert.getByRole("button", { name: "Salvar com o que eu digitei" }).click();
    await expect(panel).toHaveCount(0);
    expect(await stored()).toEqual({ price: 1_100, description: "Aço zincado SINTETICO" });
  });

  await test.step("o preço também foi digitado: os dois lado a lado; ficar com o atual não grava nada", async () => {
    const panel = await open();
    await expect(panel.getByLabel("Preço de venda *")).toHaveValue("11,00");
    await panel.getByLabel("Preço de venda *").fill("15,00");
    await adjust();
    await panel.getByRole("button", { name: "Salvar", exact: true }).click();
    const alert = panel.getByRole("alert").filter({ hasText: CHANGED });
    // 11,00 × 1,10 = 12,10.
    await expect(alert.getByRole("list", { name: "O que está diferente" })).toContainText(/Preço de venda\. Agora: R\$\s12,10\. Você digitou: R\$\s15,00\./u);
    await expect(panel.getByLabel("Preço de venda *")).toHaveValue("15,00");
    await expectOnlyPanelNotice(page);
    await shot(dono, info, "produto-tela-velha-preco", true);
    seen.preco = await plain(alert);
    await alert.getByRole("button", { name: "Ficar com o atual" }).click();
    await expect(page.getByRole("alert").filter({ hasText: CHANGED })).toHaveCount(0);
    expect(await stored()).toEqual({ price: 1_210, description: "Aço zincado SINTETICO" });
  });
  record(info, "produto-tela-velha", { ...seen, banco: await stored() });
  await closePeople([dono, other], info, company, [new RegExp(`^409 /api/catalog/items/${ids.produto1}$`, "u")]);
});

test("tabela de preços: a segunda pessoa recebe o aviso e não apaga o preço da primeira", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f6-tabela", info);
  const ids = await seed(probe, company, "principal");
  const first = await openPerson(browser, info, company, "dono");
  const second = await openPerson(browser, info, company, "dono");
  const name = "Atacado SINTETICO";
  const created = await api<{ priceList: { id: string } }>(first.page, "POST", "/api/price-lists", {
    idempotencyKey: `f6j2-tabela-${randomUUID()}`, name, kind: "fixa", appliesTo: "todos", active: true,
    items: [{ itemId: ids.produto1, priceCents: 1_000 }, { itemId: ids.produto2, priceCents: 2_000 }],
  });
  expect(created.status, JSON.stringify(created.error)).toBe(201);
  const list = created.data.priceList.id;
  const names = new Map((await dbSelect<{ id: string; name: string }>(probe, company, "SELECT id::text AS id, name FROM public.catalog_items WHERE id = ANY($1::uuid[])", [[ids.produto1, ids.produto2]])).map((row) => [row.id, row.name]));
  const prices = async () => {
    const current = await api<{ priceList: { items: Array<{ itemId: string; priceCents: number }> } }>(first.page, "GET", `/api/price-lists/${list}`);
    expect(current.status, JSON.stringify(current.error)).toBe(200);
    return [ids.produto1, ids.produto2].map((id) => current.data.priceList.items.find((item) => item.itemId === id)?.priceCents);
  };
  const open = async (page: Page) => {
    await openRoute(page, "/dashboard/configuracoes/vendas?aba=tabelas");
    await page.getByRole("button", { name: `Editar ${name}`, exact: true }).click();
    const panel = page.getByRole("dialog", { name: `Editar ${name}` });
    const price = (id: string) => panel.getByLabel(`Preço de ${names.get(id)!}`);
    await expect(price(ids.produto1)).toBeVisible();
    return { panel, price, save: () => panel.getByRole("button", { name: "Salvar", exact: true }).click(), alert: panel.getByRole("alert").filter({ hasText: CHANGED }) };
  };
  const seen: Record<string, unknown> = {};

  await test.step("cada uma mudou um item: a segunda é avisada, salva a sua mudança e a da primeira fica", async () => {
    const [mine, theirs] = [await open(first.page), await open(second.page)];
    await mine.price(ids.produto1).fill("9,00");
    await mine.save();
    await expect(mine.panel).toHaveCount(0);
    expect(await prices()).toEqual([900, 2_000]);

    await theirs.price(ids.produto2).fill("18,00");
    await theirs.save();
    await expect(theirs.alert).toBeVisible();
    // O aviso diz qual item é de quem: o dela em "O que está diferente"; o da primeira na outra lista, já no formulário.
    const mineRows = theirs.alert.getByRole("list", { name: "O que está diferente" }).getByRole("listitem");
    await expect(mineRows).toHaveCount(1);
    await expect(mineRows).toContainText(names.get(ids.produto2)!);
    await expect(mineRows).toContainText(/Agora: R\$\s20,00\. Você digitou: R\$\s18,00\./u);
    const otherRows = theirs.alert.getByRole("list", { name: "O que a outra pessoa mudou" }).getByRole("listitem");
    await expect(otherRows).toHaveCount(1);
    await expect(otherRows).toContainText(names.get(ids.produto1)!);
    await expect(otherRows).toContainText(/Agora: R\$\s9,00\. Quando você abriu: R\$\s10,00\./u);
    await expect(theirs.price(ids.produto2)).toHaveValue("18,00");
    await expect(theirs.price(ids.produto1)).toHaveValue("9,00");
    await expectOnlyPanelNotice(second.page);
    expect(await prices()).toEqual([900, 2_000]);
    await shot(second, info, "tabela-de-precos-tela-velha", true);
    seen.itensDiferentes = await plain(theirs.alert);
    await theirs.alert.getByRole("button", { name: "Salvar com o que eu digitei" }).click();
    await expect(theirs.panel).toHaveCount(0);
    expect(await prices()).toEqual([900, 1_800]);
  });

  await test.step("as duas mudaram o mesmo item: a segunda vê os dois valores e pode ficar com o da primeira", async () => {
    const [mine, theirs] = [await open(first.page), await open(second.page)];
    await mine.price(ids.produto1).fill("8,00");
    await mine.save();
    await expect(mine.panel).toHaveCount(0);
    await theirs.price(ids.produto1).fill("7,50");
    await theirs.save();
    const rows = theirs.alert.getByRole("list", { name: "O que está diferente" }).getByRole("listitem");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(names.get(ids.produto1)!);
    await expect(rows).toContainText(/Agora: R\$\s8,00\. Você digitou: R\$\s7,50\./u);
    await expect(theirs.alert.getByRole("list", { name: "O que a outra pessoa mudou" })).toHaveCount(0);
    await expect(theirs.price(ids.produto1)).toHaveValue("7,50");
    await expectOnlyPanelNotice(second.page);
    seen.mesmoItem = await plain(theirs.alert);
    await theirs.alert.getByRole("button", { name: "Ficar com o atual" }).click();
    await expect(second.page.getByRole("alert").filter({ hasText: CHANGED })).toHaveCount(0);
    expect(await prices()).toEqual([800, 1_800]);
  });
  record(info, "tabela-de-precos-tela-velha", { ...seen, precos: await prices() });
  await closePeople([first, second], info, company, [new RegExp(`^409 /api/price-lists/${list}(?:/items)?$`, "u")]);
});
