import { expect, type Page } from "@playwright/test";

import { openRoute } from "./f4-aceite";
import { grid } from "./f5-aceite";

/**
 * F5-J2 — cadastros pela TELA que as jornadas da F5 usam: depósito (Configurações › Estoque), produto com GTIN, fornecedor pessoa
 * jurídica, entrada manual com custo (Estoque › Lançar movimento) e a alçada de aprovação de compras. Dados SINTÉTICOS.
 */

/** CNPJ com os dois dígitos verificadores (base de 12 dígitos). */
export function cnpjWithCheckDigits(base12: string): string {
  const digits = base12.split("").map(Number);
  const dv = (weights: number[]) => {
    const rest = weights.reduce((total, weight, index) => total + weight * digits[index]!, 0) % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  digits.push(dv([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  digits.push(dv([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]));
  return digits.join("");
}

/** GTIN-13 (EAN) com o dígito verificador, a partir de 12 dígitos. */
export function gtin13(base12: string): string {
  const sum = base12.split("").map(Number).reduce((total, digit, index) => total + digit * (index % 2 === 0 ? 1 : 3), 0);
  return `${base12}${(10 - (sum % 10)) % 10}`;
}

export type LocationInput = { name: string; code: string; defaultForSales?: boolean };

/** Configurações › Estoque › "Novo depósito". */
export async function createLocation(page: Page, input: LocationInput) {
  await openRoute(page, "/dashboard/configuracoes/estoque");
  await page.getByRole("button", { name: "Novo depósito" }).click();
  const dialog = page.getByRole("dialog", { name: "Novo depósito" });
  await dialog.getByLabel("Nome", { exact: true }).fill(input.name);
  await dialog.getByLabel("Código", { exact: true }).fill(input.code);
  if (input.defaultForSales) await dialog.getByLabel("Padrão de venda desta unidade").check();
  await dialog.getByRole("button", { name: "Salvar depósito" }).click();
  await expect(dialog).toBeHidden();
  await expect(grid(page, "Depósitos").root).toContainText(input.name);
}

export type F5ProductInput = { name: string; sku: string; price: string; ncm: string; gtin?: string; unit?: string; service?: false; lots?: { expiry: boolean } };

/** Produtos › "Novo produto" (produto simples), com NCM e, se pedido, o código de barras (GTIN). */
export async function createProduct(page: Page, input: F5ProductInput) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("button", { name: "Novo produto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Novo produto" });
  await dialog.getByLabel(/^Nome/u).first().fill(input.name);
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill(input.sku);
  await dialog.getByLabel(/^Preço de venda/u).first().fill(input.price);
  if (input.gtin) await dialog.getByLabel("Código de barras (GTIN)").fill(input.gtin);
  await dialog.getByLabel("NCM", { exact: true }).fill(input.ncm);
  // FIX-O11B / JUNCAO-O11: lote e validade pela seção Estoque do cadastro (a validade só habilita com o lote marcado).
  if (input.lots) {
    await dialog.getByRole("checkbox", { name: "Controla lote" }).check();
    if (input.lots.expiry) await dialog.getByRole("checkbox", { name: "Controla validade" }).check();
  }
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Fornecedores › "Novo fornecedor" (pessoa jurídica, à mão). */
export async function createSupplier(page: Page, input: { name: string; cnpj: string }) {
  await openRoute(page, "/dashboard/fornecedores?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo fornecedor" });
  await dialog.getByText("Empresa", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(input.name);
  await dialog.getByRole("textbox", { name: "CNPJ" }).fill(input.cnpj);
  await dialog.getByRole("textbox", { name: "E-mail" }).fill("vendas@fornecedor-sintetico.test");
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

/** Compras › "Alçada de aprovação": a partir do valor, quem criou não aprova o próprio pedido. */
export async function setApprovalRule(page: Page, fromValue: string) {
  await openRoute(page, "/dashboard/compras");
  await page.getByRole("button", { name: "Alçada de aprovação" }).click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Salvar alçada" }) });
  await dialog.getByLabel("A partir de (valor do pedido)").fill(fromValue);
  await dialog.getByLabel("Quem criou o pedido não aprova o próprio pedido a partir deste valor").check();
  await dialog.getByLabel("Alçada ligada").check();
  await dialog.getByRole("button", { name: "Salvar alçada" }).click();
  await expect(page.getByText("Alçada salva.")).toBeVisible();
}

/** Estoque › Saldos › "Lançar movimento" › Entrada (com custo): quantidade e custo TOTAL; devolve o texto do valor real. */
export async function manualEntry(page: Page, input: { product: string; location: string; qty: string; totalCost: string; reason: string; lot?: { code: string; expiresOn: string } }) {
  await openRoute(page, "/dashboard/estoque?aba=saldos");
  await page.getByRole("button", { name: "Lançar movimento" }).click();
  const dialog = page.getByRole("dialog", { name: "Lançar movimento" });
  await dialog.getByLabel("Tipo", { exact: true }).selectOption({ label: "Entrada (com custo)" });
  await dialog.getByLabel("Produto", { exact: true }).fill(input.product.split(" ")[0]!);
  await dialog.getByRole("list", { name: "Produtos encontrados" }).getByRole("button", { name: new RegExp(input.product, "u") }).first().click();
  await dialog.getByLabel("Depósito", { exact: true }).selectOption({ label: input.location });
  if (input.lot) {
    await dialog.getByLabel("Código do lote novo").fill(input.lot.code);
    await dialog.getByLabel("Validade do lote novo").fill(input.lot.expiresOn);
  }
  await dialog.getByLabel("Quantidade", { exact: true }).fill(input.qty);
  await dialog.getByLabel("Custo total (R$)").fill(input.totalCost);
  await dialog.getByLabel("Motivo", { exact: true }).fill(input.reason);
  await dialog.getByRole("button", { name: "Lançar" }).click();
  const real = dialog.getByTestId("valor-real");
  await expect(real).toBeVisible();
  const text = (await real.innerText()).replace(/\s+/gu, " ");
  return { dialog, text };
}
