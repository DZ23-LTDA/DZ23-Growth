import { expect, test, type Page } from "@playwright/test";

import {
  F6_ENABLED, F6_SKIP_REASON, PLAN_NOW, assignProfile, closePeople, dbSelect, newCompany, openPerson, setServerClock, shot, type Person,
} from "./helpers/f6-aceite";

/** F7-LOTE-IA: a tela de chaves. Quem não tem o segredo gera um novo, guarda, e volta para salvar a mudança que tinha pedido. */
test.skip(!F6_ENABLED, F6_SKIP_REASON);
test.beforeAll(async ({ browser }) => { const page = await browser.newPage(); await setServerClock(page, PLAN_NOW); await page.close(); });

const KEYS = "/dashboard/desenvolvedores?tab=keys";
const NAME = "Loja da internet SINTETICO";

/** O segredo aparece uma vez: lê, tira da tela e só então fotografa. */
async function takeSecret(person: Person, photo: (name: string) => Promise<void>, name: string): Promise<string> {
  const dialog = person.page.getByRole("dialog", { name: "Salve esta chave agora" });
  await expect(dialog).toContainText("exibida apenas uma vez");
  const code = dialog.locator("code");
  const secret = await code.innerText();
  expect(secret.length).toBeGreaterThan(20);
  await expect(dialog.getByRole("button", { name: "Copiar chave" })).toBeInViewport();
  const style = await person.page.addStyleTag({ content: "[role=dialog] code{color:transparent!important}" });
  await photo(name);
  await style.evaluate((node: Element) => node.remove());
  await dialog.getByRole("button", { name: "Já salvei" }).click();
  await expect(dialog).toBeHidden();
  return secret;
}

/** Um programa de fora usando a chave: "200", ou a situação com o motivo da recusa. */
async function use(page: Page, secret: string): Promise<string> {
  const response = await page.request.get("http://localhost:4206/api/v1/contacts", { headers: { authorization: `Bearer ${secret}` } });
  return response.ok() ? String(response.status()) : `${response.status()} ${((await response.json()) as { code?: string }).code}`;
}

test("Chaves: criar, ser recusado sem o segredo, gerar o novo e concluir a mudança", async ({ browser, page: probe }, info) => {
  const company = await newCompany(probe, "f7-chaves", info, ["ana"]);
  const dona = await openPerson(browser, info, company, "dono");
  await assignProfile(dona, company, "ana", "Configurações e cadastros", [
    { resource: "settings", actions: ["view", "edit"] }, { resource: "customers", actions: ["view"] }, { resource: "products", actions: ["view"] },
  ]);
  const ana = await openPerson(browser, info, company, "ana");
  const savedPermissions = async () => (await dbSelect<{ permissions: string[] }>(probe, company, "SELECT permissions FROM public.developer_api_keys WHERE name = $1", [NAME])).map((row) => row.permissions);

  const first = await test.step("a dona cria a chave e recebe o segredo", async () => {
    const { page } = dona;
    await page.goto(KEYS);
    await expect(page.getByText("Nenhuma chave de integração criada ainda.")).toBeVisible();
    await page.getByRole("button", { name: "Nova chave de integração" }).click();
    const dialog = page.getByRole("dialog", { name: "Nova chave de integração" });
    await dialog.getByRole("textbox").first().fill(NAME);
    await dialog.getByRole("radio", { name: /Um sistema/u }).check();
    // Empresa de verdade: chave de teste não vale nela.
    await dialog.getByRole("combobox").click();
    await page.getByRole("option", { name: "Produção" }).click();
    await dialog.getByRole("checkbox", { name: "Ver clientes e contatos" }).click();
    await shot(dona, info, "chaves-nova");
    await dialog.getByRole("button", { name: "Criar chave" }).click();
    return takeSecret(dona, (name) => shot(dona, info, name), "chaves-segredo-da-criacao");
  });
  expect(await use(probe, first)).toBe("200");
  await expect(dona.page.getByRole("row", { name: new RegExp(NAME, "u") })).toContainText("Ver clientes e contatos");
  await shot(dona, info, "chaves-lista", true);

  const second = await test.step("outra pessoa muda as permissões: é levada a gerar um segredo novo", async () => {
    const { page } = ana;
    await page.goto(KEYS);
    await page.getByRole("button", { name: `Mudar o que ${NAME} pode fazer` }).click();
    const editing = page.getByRole("dialog", { name: "O que esta chave pode fazer" });
    await editing.getByRole("checkbox", { name: "Ver produtos e serviços" }).click();
    await shot(ana, info, "chaves-permissoes");
    await editing.getByRole("button", { name: "Salvar" }).click();
    const asking = page.getByRole("dialog", { name: "Gerar novo segredo?" });
    await expect(asking).toContainText("O segredo desta chave está com outra pessoa.");
    await expect(asking).toContainText("O segredo antigo para de valer na hora.");
    expect(await savedPermissions()).toEqual([["contacts:read"]]);
    // O motivo aparece na janela; o aviso geral, com código interno, não.
    await expect(page.getByText(/^ID: /u)).toHaveCount(0);
    await shot(ana, info, "chaves-gerar-novo-segredo", true);
    await asking.getByRole("button", { name: "Gerar novo segredo" }).click();
    return takeSecret(ana, (name) => shot(ana, info, name), "chaves-segredo-novo");
  });
  expect(second).not.toBe(first);
  expect(await use(probe, first)).toBe("401 PUBLIC_API_KEY_INVALID");
  expect(await use(probe, second)).toBe("200");

  await test.step("a mudança pedida volta marcada e agora é aceita", async () => {
    const editing = ana.page.getByRole("dialog", { name: "O que esta chave pode fazer" });
    await expect(editing.getByRole("checkbox", { name: "Ver produtos e serviços" })).toBeChecked();
    await editing.getByRole("button", { name: "Salvar" }).click();
    await expect(editing).toBeHidden();
    await expect(ana.page.getByRole("row", { name: new RegExp(NAME, "u") })).toContainText("Ver clientes e contatos, Ver produtos e serviços");
    expect(await savedPermissions()).toEqual([["contacts:read", "products:read"]]);
  });

  await test.step("desistir não troca nada, e o segredo não reaparece ao abrir a tela de novo", async () => {
    const { page } = dona;
    await page.reload();
    await page.getByRole("button", { name: `Gerar novo segredo de ${NAME}` }).click();
    const asking = page.getByRole("dialog", { name: "Gerar novo segredo?" });
    await expect(asking).not.toContainText("está com outra pessoa");
    await asking.getByRole("button", { name: "Cancelar" }).click();
    await expect(asking).toBeHidden();
    expect(await use(probe, second)).toBe("200");
    const text = await page.locator("body").innerText();
    expect([first, second].filter((secret) => text.includes(secret)).length).toBe(0);
  });
  await closePeople([dona, ana], info, company, [/^409 \/api\/developer\/api-keys\//u]);
});
