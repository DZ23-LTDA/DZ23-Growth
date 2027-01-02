import { expect, type Browser, type Page, type TestInfo } from "@playwright/test";

import { F5_ENABLED, F5_SKIP_REASON, api, login, newCompany, openActor, openRoute, type Actor, type F5Company } from "./helpers/f5-aceite";
import { test } from "./helpers/jornada";

/**
 * SEG-13 — em navegador de verdade, com o servidor compilado e o banco: trocar a senha, o papel ou a permissão de uma pessoa encerra a
 * sessão dela nos outros aparelhos no primeiro pedido seguinte, e o que ela preenchia continua lá quando entra de novo.
 * Cada aparelho é um contexto próprio do navegador. Senha só na memória do teste: sem traço.
 */
const LOGIN = /\/auth\/login/u;
const dialogOf = (page: Page) => page.getByRole("dialog", { name: "Nova tarefa" });

async function newTask(page: Page) {
  await openRoute(page, "/dashboard/tarefas");
  await page.getByRole("button", { name: "Nova tarefa" }).first().click();
  await expect(dialogOf(page)).toBeVisible();
}

/** Preenche e tenta gravar logo em seguida, antes de o rascunho ser salvo sozinho (1 s). */
async function typeAndSave(page: Page, title: string) {
  await dialogOf(page).getByRole("textbox").first().fill(title);
  await dialogOf(page).getByRole("button", { name: "Criar tarefa" }).click();
}

/** Encerrada a sessão, o que ficou guardado neste navegador não mostra nada do que foi digitado. */
async function expectSignedOutWithNotice(page: Page, title: string) {
  await expect(page).toHaveURL(LOGIN);
  await expect(page.getByText("Guardamos o que você estava preenchendo")).toBeVisible();
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
  expect(stored).toContain("draft");
  expect(stored).not.toContain(title);
}

async function expectDraftBack(page: Page, title: string) {
  await newTask(page);
  await expect(dialogOf(page).getByText("Recuperamos o que você estava preenchendo")).toBeVisible();
  await expect(dialogOf(page).getByRole("textbox").first()).toHaveValue(title);
}

const openDevice = (browser: Browser, testInfo: TestInfo, company: F5Company, key: "dono" | "vendedor") => openActor(browser, testInfo, company, key);

async function close(actors: Actor[]) {
  for (const actor of actors) {
    expect(actor.blocked, "pedido para fora da máquina").toEqual([]);
    await actor.context.close();
  }
}

test.describe("SEG-13 sessão encerrada nos outros aparelhos, sem perder o que se preenchia", () => {
  test.skip(!F5_ENABLED, F5_SKIP_REASON);

  test("troca de senha: o outro aparelho cai e a senha anterior não entra; este aparelho, com duas abas, continua", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "sessao-senha", testInfo, ["dono", "vendedor"]);
    const here = await openDevice(browser, testInfo, company, "vendedor");
    const other = await openDevice(browser, testInfo, company, "vendedor");
    const secondTab = await here.context.newPage();
    await secondTab.goto("/dashboard/tarefas");
    await expect(secondTab.getByRole("button", { name: "Nova tarefa" }).first()).toBeVisible();
    await newTask(other.page);

    const nextPassword = `Troca-${here.user.password}`;
    await openRoute(here.page, "/dashboard/configuracoes");
    await here.page.getByRole("button", { name: "Alterar senha" }).first().click();
    const dialog = here.page.getByRole("dialog", { name: "Alterar senha" });
    await dialog.locator('input[type="password"]').nth(0).fill(here.user.password);
    await dialog.locator('input[type="password"]').nth(1).fill(nextPassword);
    await dialog.locator('input[type="password"]').nth(2).fill(nextPassword);
    await dialog.getByRole("button", { name: "Confirmar" }).click();
    await expect(here.page.getByText("Senha alterada com segurança")).toBeVisible();

    await typeAndSave(other.page, "Ligar para o cliente (SINTETICO)");
    await expectSignedOutWithNotice(other.page, "Ligar para o cliente (SINTETICO)");

    await other.page.getByRole("textbox", { name: "E-mail" }).fill(here.user.email);
    await other.page.getByRole("textbox", { name: "Senha", exact: true }).fill(here.user.password);
    await other.page.getByRole("button", { name: "Entrar", exact: true }).click();
    await expect(other.page.getByRole("button", { name: "Entrar", exact: true })).toBeEnabled();
    await expect(other.page).toHaveURL(LOGIN);

    await login(other.page, { ...here.user, password: nextPassword });
    await expectDraftBack(other.page, "Ligar para o cliente (SINTETICO)");

    // Quem trocou a senha continua, nas duas abas deste aparelho.
    for (const tab of [here.page, secondTab]) {
      await tab.goto("/dashboard/tarefas");
      await expect(tab.getByRole("button", { name: "Nova tarefa" }).first()).toBeVisible();
    }
    await close([here, other]);
  });

  test("troca de permissão e de papel: todos os aparelhos da pessoa caem, e quem entra depois no mesmo navegador não vê o preenchimento", async ({ browser, page: probe }, testInfo) => {
    const company = await newCompany(probe, "sessao-papel", testInfo, ["dono", "vendedor"]);
    const owner = await openDevice(browser, testInfo, company, "dono");
    const first = await openDevice(browser, testInfo, company, "vendedor");
    const second = await openDevice(browser, testInfo, company, "vendedor");
    const people = await api<{ items: Array<{ id: string; email: string }> }>(owner.page, "GET", "/api/users?limit=50");
    const personId = people.data.items.find((item) => item.email.toLowerCase() === first.user.email.toLowerCase())!.id;

    const expectBothEnd = async (title: string, change: () => Promise<{ status: number }>) => {
      await newTask(first.page);
      await openRoute(second.page, "/dashboard/tarefas");
      expect((await change()).status).toBeLessThan(300);
      await typeAndSave(first.page, title);
      await expectSignedOutWithNotice(first.page, title);
      await second.page.goto("/dashboard/tarefas");
      await expect(second.page).toHaveURL(LOGIN);
    };

    const profile = await api<{ id: string }>(owner.page, "POST", "/api/access/profiles", { name: "Atendimento SINTETICO", grants: [{ resource: "tasks", actions: ["view", "create"] }] });
    expect(profile.status, JSON.stringify(profile.error)).toBeLessThan(300);

    await expectBothEnd("Perfil trocado (SINTETICO)", () => api(owner.page, "PUT", `/api/access/members/${personId}`, { profileId: profile.data.id }));
    await login(first.page, first.user);
    await login(second.page, second.user);
    await expectDraftBack(first.page, "Perfil trocado (SINTETICO)");
    await dialogOf(first.page).getByRole("button", { name: "Descartar rascunho recuperado" }).click();

    await expectBothEnd("Permissão trocada (SINTETICO)", () => api(owner.page, "PUT", `/api/access/profiles/${profile.data.id}`, {
      name: "Atendimento SINTETICO", grants: [{ resource: "tasks", actions: ["view", "create", "edit"] }],
    }));
    await login(first.page, first.user);
    await login(second.page, second.user);
    await expectDraftBack(first.page, "Permissão trocada (SINTETICO)");
    await dialogOf(first.page).getByRole("button", { name: "Descartar rascunho recuperado" }).click();

    await expectBothEnd("Papel trocado (SINTETICO)", () => api(owner.page, "PATCH", `/api/users/${personId}/membership`, { role: "manager" }));
    // Outra pessoa entra no mesmo navegador: nada do que a anterior preenchia fica nele.
    await login(first.page, owner.user);
    await expect.poll(() => first.page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("dz23:draft:")))).toEqual([]);
    await close([owner, first, second]);
  });
});
