import { expect, type Locator, type Page } from "@playwright/test";

import { openRoute } from "./f4-aceite";

/**
 * F5-J2 — o Caixa (PDV) pela tela: terminal, turno, leitor, pagamento, fechamento e pendências. Os textos são os da tela nova da F5-D7
 * (`src/features/pos/*`). Nada é calculado aqui: total, troco e diferença são os que a tela mostra (vindos do servidor).
 */
export const POS_PATH = "/dashboard/caixa";

/** Caixa › Terminais › "Novo terminal" (pos.approve). */
export async function createTerminal(page: Page, input: { name: string; code: string }) {
  await openRoute(page, `${POS_PATH}?aba=terminais`);
  await page.getByRole("button", { name: "Novo terminal" }).click();
  const dialog = page.getByRole("dialog", { name: "Novo terminal" });
  await dialog.getByLabel("Nome", { exact: true }).fill(input.name);
  await dialog.getByLabel("Código", { exact: true }).fill(input.code);
  await dialog.getByRole("button", { name: "Cadastrar terminal" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("table", { name: "Terminais do caixa" }).or(page.getByRole("list", { name: "Terminais do caixa" })).first()).toContainText(input.name);
}

/** Abre o turno no terminal com o dinheiro inicial (formulário "Abrir turno" da aba Venda). */
export async function openShift(page: Page, initial: string, terminal?: string) {
  await openRoute(page, `${POS_PATH}?aba=venda`);
  // Com mais de um terminal ativo, a tela pede o terminal (a escolha fica guardada no aparelho).
  if (terminal) await page.getByLabel("Terminal", { exact: true }).selectOption({ label: terminal });
  const form = page.getByRole("form", { name: "Abrir turno" });
  await form.getByLabel("Valor inicial em dinheiro").fill(initial);
  await form.getByRole("button", { name: "Abrir turno" }).click();
  const bar = page.getByRole("region", { name: "Turno do caixa" });
  await expect(bar).toContainText("Situação: Aberto");
  return bar;
}

/** Leitor de código de barras: digita o código (GTIN ou SKU) e Enter, `times` vezes. */
export async function scan(page: Page, code: string, times = 1) {
  const reader = page.getByLabel("Código de barras ou SKU");
  for (let index = 0; index < times; index += 1) {
    await reader.fill(code);
    await reader.press("Enter");
    await expect(reader).toHaveValue("");
  }
}

/** Abre o diálogo de pagamento (no celular o carrinho fica numa folha: "Ver carrinho" antes). */
export async function openPayment(page: Page): Promise<Locator> {
  const cartButton = page.getByRole("button", { name: /^Ver carrinho/u });
  if (await cartButton.isVisible().catch(() => false)) await cartButton.click();
  await page.getByRole("button", { name: /^Pagamento/u }).click();
  const dialog = page.getByRole("dialog", { name: "Pagamento" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Total do carrinho que a tela mostra (o do servidor). */
export async function cartTotal(page: Page): Promise<string> {
  const cartButton = page.getByRole("button", { name: /^Ver carrinho/u });
  if (await cartButton.isVisible().catch(() => false)) {
    await expect(cartButton).toContainText("R$");
    return /R\$\s?[\d.,]+/u.exec(await cartButton.innerText())![0]!.replace(/\s/gu, " ");
  }
  const total = page.getByTestId("total-venda");
  await expect(total).toContainText("R$");
  return (await total.innerText()).replace(/\s+/gu, " ").trim();
}

/** Paga com uma forma (dinheiro ou Pix) pelo valor dado e finaliza; devolve o cartão "Venda concluída". */
export async function payAndFinish(page: Page, method: "dinheiro" | "pix", amount: string): Promise<Locator> {
  const dialog = await openPayment(page);
  await dialog.getByLabel("Forma 1", { exact: true }).selectOption(method);
  await dialog.getByLabel("Valor da forma 1").fill(amount);
  await dialog.getByRole("button", { name: "Finalizar venda" }).click();
  await expect(dialog).toBeHidden();
  const done = page.getByRole("status", { name: "Venda concluída" });
  await expect(done).toBeVisible();
  return done;
}

/** Fecha o turno informando o contado por forma; com diferença preenche a justificativa. Devolve o texto do resultado. */
export async function closeShift(page: Page, counted: Record<string, string>, justification?: Record<string, string>): Promise<string> {
  const bar = page.getByRole("region", { name: "Turno do caixa" });
  await bar.getByRole("button", { name: "Fechar", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Fechar o turno" });
  await expect(dialog).toBeVisible();
  const start = dialog.getByRole("button", { name: "Iniciar fechamento" });
  if (await start.isVisible().catch(() => false)) await start.click();
  for (const [label, value] of Object.entries(counted)) await dialog.getByLabel(`Contado em ${label}`).fill(value);
  for (const [label, value] of Object.entries(justification ?? {})) await dialog.getByLabel(`Justificativa da diferença em ${label}`).fill(value);
  await dialog.getByRole("button", { name: "Fechar o turno" }).click();
  const result = dialog.getByText(/^Fechamento \d+ gravado/u);
  await expect(result).toBeVisible();
  const text = await result.innerText();
  await dialog.getByRole("button", { name: "Concluir" }).click();
  await expect(dialog).toBeHidden();
  return text;
}
