import { expect, type Locator, type Page } from "@playwright/test";

import { openRoute } from "./f4-aceite";

/**
 * F5-J2 — a ordem de serviço pela tela (`src/features/service-orders/*`): nova OS com cliente, peças e serviços do catálogo e o
 * agendamento do técnico. Dados SINTÉTICOS; o cliente é o PJ da base de CNPJ falsa da F1 ("Cliente Aprovado").
 */
/** Busca e escolhe num SearchPicker (lista de resultados com botões). */
export async function pick(scope: Locator, label: string, search: string, list: string, option: RegExp) {
  await scope.getByLabel(label, { exact: true }).fill(search);
  await scope.getByRole("list", { name: list }).getByRole("button", { name: option }).first().click();
}

/** "YYYY-MM-DDTHH:mm" no fuso do navegador (America/Sao_Paulo), para campos datetime-local. */
export function localInput(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour") === "24" ? "00" : get("hour")}:${get("minute")}`;
}

export async function newServiceOrder(page: Page, items: Array<{ kind: "Peça" | "Serviço"; search: string; option: RegExp }>, issue: string): Promise<string> {
  await openRoute(page, "/dashboard/ordens-de-servico");
  await page.getByRole("button", { name: "Nova OS" }).first().click();
  const form = page.getByRole("dialog", { name: "Nova ordem de serviço" });
  await pick(form, "Cliente", "CLIENTE", "Clientes encontrados", /Cliente Aprovado/iu);
  await form.getByLabel("Equipamento").fill("Notebook SINTETICO");
  await form.getByLabel("Problema relatado").fill(issue);
  for (const [index, item] of items.entries()) {
    await form.getByRole("button", { name: "Adicionar item" }).click();
    const group = form.getByRole("group", { name: `Item ${index + 1}` });
    await group.getByLabel("Tipo do item").selectOption({ label: item.kind });
    await pick(group, item.kind === "Peça" ? "Peça do catálogo" : "Serviço do catálogo", item.search, item.kind === "Peça" ? "Peças encontradas" : "Serviços encontrados", item.option);
  }
  await form.getByRole("button", { name: "Abrir OS" }).click();
  const heading = page.getByRole("heading", { level: 1, name: /^OS-\d+$/u });
  await expect(heading).toBeVisible();
  return (await heading.innerText()).trim();
}

export async function schedule(page: Page, technician: string, when: string): Promise<Locator> {
  await page.getByRole("button", { name: "Agendar", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Agendar a OS" });
  await dialog.getByLabel("Técnico").selectOption({ label: technician });
  await dialog.getByLabel("Data e hora").fill(when);
  await dialog.getByLabel("Duração (minutos)").fill("60");
  await dialog.getByRole("button", { name: "Agendar", exact: true }).click();
  return dialog;
}

