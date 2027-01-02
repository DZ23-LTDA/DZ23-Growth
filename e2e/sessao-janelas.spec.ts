/*
 * Foco das janelas ao fechar e contraste do botão principal, medidos no navegador real.
 */
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import { F2_ENABLED, F2_SKIP_REASON, blockExternalNetwork, companyFor, login, openRoute } from "./helpers/f2-aceite";

test.skip(!F2_ENABLED, F2_SKIP_REASON);

test.beforeEach(async ({ context, page }, info) => {
  await blockExternalNetwork(context);
  await login(page, companyFor("orcamento", info).users.dono);
});

async function noAxeViolations(page: Page, selector: string) {
  // A animação de entrada falseia o contraste.
  await page.locator(selector).last().evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)));
  const result = await new AxeBuilder({ page }).include(selector).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((violation) => `${violation.id}: ${violation.nodes.map((node) => node.target.join(" ")).join(" | ")}`)).toEqual([]);
}

const discardNotice = (page: Page) => page.getByRole("alertdialog");

/** Abre o aviso de descartar por cima, fecha pelos dois jeitos e confere que o foco voltou ao campo. */
async function focusReturnsToField(page: Page, field: Locator) {
  for (const how of ["Continuar editando", "Escape"]) {
    await field.focus();
    await page.keyboard.press("Escape");
    await expect(discardNotice(page)).toBeVisible();
    if (how === "Escape") await page.keyboard.press("Escape");
    else await discardNotice(page).getByRole("button", { name: how }).click();
    await expect(discardNotice(page)).toHaveCount(0);
    await expect(field, how).toBeFocused();
  }
}

test("Nova tarefa: campos com nome, axe limpo, e o foco volta ao campo e ao botão", async ({ page }) => {
  await openRoute(page, "/dashboard/tarefas");
  const button = page.getByRole("button", { name: "Nova tarefa" }).first();
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Nova tarefa" });
  for (const name of ["Título *", "Responsável", "Descrição"]) await expect(dialog.getByRole("textbox", { name, exact: true })).toBeVisible();
  for (const name of ["Cliente", "Oportunidade", "Prioridade", "Status"]) await expect(dialog.getByRole("combobox", { name, exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Data e hora")).toBeVisible();
  await noAxeViolations(page, '[role="dialog"]');
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();

  await button.click();
  const title = dialog.getByRole("textbox", { name: "Título *", exact: true });
  await title.fill("Tarefa da prova");
  await focusReturnsToField(page, title);
  await page.keyboard.press("Escape");
  await noAxeViolations(page, '[role="alertdialog"]');
  await discardNotice(page).getByRole("button", { name: "Descartar" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});

test("painel de cliente: o foco volta ao campo, ao botão Excluir e, com o cadastro apagado, fica na página", async ({ page }, info) => {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible();
  const name = panel.getByRole("textbox", { name: /^Nome/u }).first();
  const client = `Cliente ${info.project.name} ${Date.now() % 100_000}`;
  await name.fill(client);
  await focusReturnsToField(page, name);
  await panel.getByRole("button", { name: /^(Salvar|Cadastrar|Criar)/u }).last().click();
  // Salvo, o cadastro abre na própria ficha.
  const record = page.getByRole("dialog", { name: client });
  const remove = record.getByRole("button", { name: "Excluir", exact: true });
  const notice = page.getByRole("alertdialog", { name: /^Excluir/u });
  for (const how of ["Cancelar", "Escape"]) {
    await remove.click();
    await expect(notice).toBeVisible();
    if (how === "Escape") await page.keyboard.press("Escape");
    else await notice.getByRole("button", { name: how }).click();
    await expect(notice).toHaveCount(0);
    await expect(remove, how).toBeFocused();
  }
  await remove.click();
  await noAxeViolations(page, '[role="alertdialog"]');
  await notice.getByRole("button", { name: "Excluir cadastro" }).click();
  await expect(record).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName), { message: "o foco não se perde no fundo da página" }).not.toBe("BODY");
});

/** Contraste entre o texto e o fundo pintados, com a transparência aplicada sobre o que está atrás. */
const contrast = (button: Locator) => button.evaluate((element) => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const layers: string[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
  const paint = (colors: string[]) => {
    context.fillStyle = "white";
    context.fillRect(0, 0, 1, 1);
    for (const color of colors) { context.fillStyle = color; context.fillRect(0, 0, 1, 1); }
    const [red, green, blue] = Array.from(context.getImageData(0, 0, 1, 1).data).map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
  };
  const [dark, light] = [paint(layers), paint([...layers, getComputedStyle(element).color])].sort((a, b) => a - b);
  return (light! + 0.05) / (dark! + 0.05);
});

for (const theme of ["escuro", "claro"] as const) {
  test(`botão principal no tema ${theme}: contraste de 4,5 em repouso, com o cursor, com o foco e apertado`, async ({ page }) => {
    await openRoute(page, "/dashboard/tarefas");
    await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "escuro");
    const button = page.getByRole("button", { name: "Nova tarefa" }).first();
    const settled = async () => {
      await button.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
      return contrast(button);
    };
    const measured: Record<string, number> = {};
    await page.mouse.move(0, 0);
    measured.repouso = await settled();
    await button.focus();
    measured.foco = await settled();
    await button.hover();
    measured.cursor = await settled();
    const hover = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
    await page.mouse.down();
    measured.apertado = await settled();
    await page.mouse.move(0, 0);
    await page.mouse.up();
    console.log(`contraste ${theme}`, JSON.stringify(measured), hover);
    for (const [state, value] of Object.entries(measured)) expect(value, state).toBeGreaterThanOrEqual(4.5);
  });
}
