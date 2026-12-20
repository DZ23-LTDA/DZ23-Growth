import { expect, type Locator, type Page } from "@playwright/test";

import { CNPJ_CLIENTE_F2 } from "../stubs/cnpj-stub.mjs";
import { formatCents, openRoute } from "./f4-aceite";
import { IBGE_SAO_PAULO, IE_SP_SINTETICA } from "./f4-fiscal-setup";
import { createLocation, manualEntry } from "./f5-cadastros";

/**
 * F4-J2 — cadastros e vendas pela tela, para as notas (reaproveitável pela M9): produto com NCM, serviço com LC 116, cliente
 * pessoa jurídica contribuinte do ICMS (CNPJ + IE + endereço) e venda confirmada. Dados SINTÉTICOS.
 */
export type ProductInput = { name: string; sku: string; price: string; ncm: string };
export type ServiceInput = { name: string; sku: string; price: string; lc116: string; nbs?: string };

export async function createProduct(page: Page, input: ProductInput) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("button", { name: "Novo produto", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Novo produto" });
  await dialog.getByLabel(/^Nome/u).first().fill(input.name);
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill(input.sku);
  await dialog.getByLabel(/^Preço de venda/u).first().fill(input.price);
  await dialog.getByLabel("NCM", { exact: true }).fill(input.ncm);
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

export async function createService(page: Page, input: ServiceInput) {
  await openRoute(page, "/dashboard/produtos");
  await page.getByRole("tab", { name: "Serviços" }).click();
  await page.getByRole("button", { name: "Novo produto", exact: true }).or(page.getByRole("button", { name: "Novo serviço", exact: true })).first().click();
  const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: /^Novo (produto|serviço)$/u }) });
  await dialog.getByText("Serviço", { exact: true }).click();
  await dialog.getByLabel(/^Nome/u).first().fill(input.name);
  await dialog.getByLabel(/^Código \(SKU\)/u).first().fill(input.sku);
  await dialog.getByLabel(/^Preço de venda/u).first().fill(input.price);
  await dialog.getByLabel("Código do serviço (LC 116)").fill(input.lc116);
  // A NFS-e Nacional exige o código de tributação nacional: a tela sugere o único do item ("Usar …").
  const useSuggested = dialog.getByRole("button", { name: /^Usar \d/u });
  await expect(useSuggested).toBeVisible();
  await useSuggested.click();
  if (input.nbs) await dialog.getByLabel("NBS", { exact: true }).fill(input.nbs);
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** CNPJ do cliente PJ da base de CNPJ falsa da F1 (`cnpj-stub.mjs`): a busca traz razão social e endereço com o município IBGE. */
export const CUSTOMER_CNPJ = CNPJ_CLIENTE_F2;
export const CUSTOMER_NAME = "CLIENTE APROVADO DO TESTE LTDA";

/**
 * Cliente pessoa jurídica pelo CNPJ ("Buscar dados pelo CNPJ" na base falsa da F1: razão social e endereço com o município
 * IBGE, que a nota exige), contribuinte do ICMS em SP com a IE SINTÉTICA.
 */
export async function createCompanyCustomer(page: Page) {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByText("Empresa", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "CNPJ" }).fill(CUSTOMER_CNPJ);
  await dialog.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
  await expect(dialog.getByRole("textbox", { name: "Nome", exact: true })).toHaveValue(CUSTOMER_NAME);
  await dialog.getByRole("textbox", { name: "E-mail" }).fill("compras@cliente-sintetico.test");
  await dialog.getByLabel("Contribuinte do ICMS").selectOption("contribuinte");
  await dialog.getByRole("textbox", { name: "Inscrição estadual" }).fill(IE_SP_SINTETICA);
  await dialog.getByLabel("UF da inscrição estadual").selectOption("SP");
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

/**
 * FIX-O13 (item 3): cliente PJ cadastrado À MÃO (sem a busca por CNPJ nem por CEP), com o município IBGE digitado no campo
 * novo do endereço — a nota exige o município, e antes ele só vinha das buscas. Mesmo nome e CNPJ do cliente da busca.
 */
export async function createCompanyCustomerManual(page: Page, address: { street: string; number: string; district: string; city: string; uf: string; cityIbge: string; postalCode: string }) {
  await openRoute(page, "/dashboard/contatos?novo=1");
  const dialog = page.getByRole("dialog", { name: "Novo cliente" });
  await dialog.getByText("Empresa", { exact: true }).click();
  await dialog.getByRole("textbox", { name: "Nome", exact: true }).fill(CUSTOMER_NAME);
  await dialog.getByRole("textbox", { name: "CNPJ" }).fill(CUSTOMER_CNPJ);
  await dialog.getByRole("textbox", { name: "E-mail" }).fill("compras@cliente-sintetico.test");
  await dialog.getByRole("button", { name: "Adicionar endereço" }).click();
  await dialog.getByLabel("CEP", { exact: true }).fill(address.postalCode);
  await dialog.getByLabel("Rua", { exact: true }).fill(address.street);
  await dialog.getByLabel("Número", { exact: true }).fill(address.number);
  await dialog.getByLabel("Bairro", { exact: true }).fill(address.district);
  await dialog.getByLabel("Cidade", { exact: true }).fill(address.city);
  await dialog.getByLabel("UF", { exact: true }).selectOption(address.uf);
  await dialog.getByLabel("Município (código IBGE)", { exact: true }).fill(address.cityIbge);
  await dialog.getByRole("button", { name: "Salvar" }).click();
  await expect(dialog).toBeHidden();
}

/** Município do cliente (IBGE) que a nota usa: São Paulo. */
export const CUSTOMER_CITY_IBGE = IBGE_SAO_PAULO;

async function pickItem(form: Locator, index: number, search: string, name: RegExp) {
  await form.getByRole("button", { name: "Adicionar item" }).click();
  await form.getByLabel(`Item ${index}`, { exact: true }).fill(search);
  await form.getByRole("button", { name }).first().click();
}

/** Nova venda (confirmada) para o cliente, com os itens e o total conferido; devolve o número da venda. */
export async function createSale(page: Page, input: {
  customer: string; items: Array<{ search: string; name: RegExp; quantity: string; price: string }>; totalCents: number;
  installments?: number;
  /** Nome da regra de operação ("Venda de mercadoria"): com mais de uma regra do modelo, a nota pede a escolha. */
  operationNature?: string;
  /** Vendedor da venda (nome do cadastro de vendedores). */
  salesperson?: string;
}): Promise<string> {
  await openRoute(page, "/dashboard/vendas/novo?novo=venda");
  const form = page.getByRole("form", { name: "Nova venda" });
  await form.getByLabel("Cliente *", { exact: true }).fill(input.customer.split(" ")[0]!);
  await form.getByRole("button", { name: new RegExp(input.customer, "iu") }).first().click();
  if (input.salesperson) await form.getByLabel("Vendedor").selectOption({ label: input.salesperson });
  for (const [index, item] of input.items.entries()) {
    await pickItem(form, index + 1, item.search, item.name);
    await form.getByLabel(`Quantidade do item ${index + 1}`).fill(item.quantity);
    await expect(form.getByLabel(`Preço unitário do item ${index + 1}`)).toHaveValue(item.price);
  }
  if (input.installments && input.installments > 1) {
    await form.getByText("Parcelado", { exact: true }).click();
    await form.getByLabel("Número de parcelas").fill(String(input.installments));
  }
  if (input.operationNature) await form.getByLabel("Natureza da operação").fill(input.operationNature);
  await expect(form.getByText(`Total: ${formatCents(input.totalCents)}`)).toBeVisible();
  await form.getByRole("button", { name: "Salvar", exact: true }).click();
  const sale = page.getByRole("dialog", { name: /^Venda nº \d+$/u });
  await expect(sale).toBeVisible();
  const title = await sale.getByRole("heading", { name: /^Venda nº \d+$/u }).first().innerText();
  return /nº (\d+)/u.exec(title)![1]!;
}

export function saleDialog(page: Page, saleNumber: string): Locator {
  return page.getByRole("dialog", { name: `Venda nº ${saleNumber}` });
}

export async function openSale(page: Page, saleNumber: string, customer: RegExp) {
  await openRoute(page, "/dashboard/vendas?aba=vendas");
  await page.getByText(customer).first().click();
  await expect(saleDialog(page, saleNumber)).toBeVisible();
}

/** Produtos SINTÉTICOS do cenário 3 da C5 (mesa R$ 1.000,00 e cadeira R$ 250,00, com NCM) e o cliente PJ contribuinte. */
export const MESA = { name: "Mesa de madeira SINTETICO", sku: "MESA-J2", price: "1.000,00", ncm: "94036000" };
export const CADEIRA = { name: "Cadeira de madeira SINTETICO", sku: "CAD-J2", price: "250,00", ncm: "94016100" };

export async function createSalesFixtures(page: Page) {
  await createProduct(page, MESA);
  await createProduct(page, CADEIRA);
  await createCompanyCustomer(page);
  await stockProducts(page, [
    { product: MESA.name, qty: "20", totalCost: "10.000,00" },
    { product: CADEIRA.name, qty: "20", totalCost: "2.000,00" },
  ]);
}

/** Venda de 1 mesa (R$ 1.000,00) ao cliente PJ, natureza "Venda de mercadoria". */
export async function createMesaSale(page: Page, salesperson?: string): Promise<string> {
  return createSale(page, {
    customer: CUSTOMER_NAME,
    items: [{ search: "Mesa", name: /Mesa de madeira SINTETICO/u, quantity: "1", price: MESA.price }],
    totalCents: 100_000,
    operationNature: "Venda de mercadoria",
    ...(salesperson ? { salesperson } : {}),
  });
}

/** Configurações › Vendas › Vendedores: um vendedor ligado ao usuário (é o que faz "só as suas vendas" valer para ele). */
export async function createSalesperson(page: Page, person: { name: string; email: string }) {
  await openRoute(page, "/dashboard/configuracoes/vendas");
  await page.getByRole("tab", { name: "Vendedores" }).click();
  await page.getByRole("button", { name: "Novo vendedor" }).click();
  const dialog = page.getByRole("dialog", { name: "Novo vendedor" });
  await dialog.getByLabel("Nome").fill(person.name);
  await dialog.getByLabel("Usuário do sistema").selectOption({ label: `${person.name} (${person.email})` });
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Depósito da F4 (padrão de venda): desde a F5 a venda baixa o estoque e recusa produto sem saldo (E2E-03). */
export const F4_LOCATION = { name: "Depósito F4 SINTETICO", code: "F4", defaultForSales: true } as const;

/**
 * F5-J2B-FIX — desde a F5 a venda exige estoque ("Estoque insuficiente…"). Como a F5 faz (e2e/helpers/f5-cadastros.ts), pela
 * tela e pela API do próprio sistema: Configurações › Estoque › "Novo depósito" (padrão de venda) e Estoque › "Lançar movimento"
 * › Entrada (com custo) de cada produto. O produto e a regra de venda não mudam. Dados SINTÉTICOS.
 */
export async function stockProducts(page: Page, items: Array<{ product: string; qty: string; totalCost: string }>) {
  await createLocation(page, F4_LOCATION);
  for (const item of items) {
    await manualEntry(page, { product: item.product, location: F4_LOCATION.name, qty: item.qty, totalCost: item.totalCost, reason: "Saldo inicial SINTETICO da F4" });
  }
}
