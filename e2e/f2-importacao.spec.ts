import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F2_ENABLED,
  F2_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  login,
  navigate,
  openRoute,
  saveEvidence,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f2-aceite";

/**
 * F2-J2 passo 3 — importação de verdade (E1/E2 no backend local, banco descartável).
 *
 * Planilha SINTÉTICA gerada aqui, no layout de clientes da Conta Azul (cabeçalhos do layout da E2;
 * CPFs inventados, com dígito válido, e um CPF inválido): o servidor detecta a origem, a prévia mostra
 * 1 erro com linha e coluna, a importação cria os clientes válidos, eles aparecem na lista de Clientes,
 * e "Desfazer esta importação" tira os que ninguém mexeu.
 */
const HEADER = ["Nome do cliente", "CPF", "CNPJ", "E-mail", "Celular", "Optante pelo SIMPLES", "Código do cliente"];
const ROWS = [
  ["Ana Importada J2", "529.982.247-25", "", "ana.j2@exemplo.test", "(11) 98888-1111", "Não", "CA-1"],
  ["Bruno Importado J2", "111.444.777-35", "", "bruno.j2@exemplo.test", "(11) 98888-2222", "Não", "CA-2"],
  ["Carla Invalida J2", "123.456.789-00", "", "carla.j2@exemplo.test", "", "Não", "CA-3"],
];
const CSV = `${[HEADER, ...ROWS].map((row) => row.join(";")).join("\r\n")}\r\n`;

async function clientesList(page: Page) {
  await openRoute(page, "/dashboard/contatos");
}

test.describe("F2-J2 importação da Conta Azul", () => {
  test.skip(!F2_ENABLED, F2_SKIP_REASON);

  test("planilha no layout da Conta Azul → detectada → prévia com 1 erro → importar → clientes na lista → desfazer", async ({ page, context }, testInfo) => {
    const company = companyFor("importacao", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("Clientes vazio → Importar planilha", async () => {
      await clientesList(page);
      await expect(page.getByText("Nenhum cliente cadastrado ainda")).toBeVisible();
      await page.getByRole("link", { name: "Importar planilha" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Importar dados" })).toBeVisible();
      await expect(page.getByRole("radio", { name: "Clientes" })).toBeChecked();
    });

    await test.step("enviar a planilha: origem detectada e prévia com 1 erro", async () => {
      await page.getByRole("button", { name: "Continuar" }).click();
      await page.getByLabel(/Arquivo da planilha/u).setInputFiles({ name: "clientes-conta-azul.csv", mimeType: "text/csv", buffer: Buffer.from(CSV, "utf8") });
      await page.getByRole("button", { name: "Enviar e conferir" }).click();
      await expect(page.getByRole("heading", { name: /Conferir/u })).toBeVisible();
      await expect(page.getByText(/Formato reconhecido: Conta Azul/u)).toBeVisible();
      const resumo = page.getByRole("group", { name: "Resumo da planilha" });
      await expect(resumo).toContainText("3linhas");
      await expect(resumo).toContainText("1com erro");
      const problemas = page.getByRole("list", { name: "Linhas com problema" });
      await expect(problemas.getByRole("listitem")).toHaveCount(1);
      await expect(problemas).toContainText(/Linha 4 · coluna CPF/u);
    });

    await test.step("importar (pula a linha com erro)", async () => {
      await page.getByRole("button", { name: "Continuar" }).click();
      await expect(page.getByRole("radio", { name: /Pular/u })).toBeChecked();
      await page.getByRole("button", { name: "Importar agora" }).click();
      await expect(page.getByRole("heading", { name: /Resultado/u })).toBeVisible();
      await expect(page.getByRole("group", { name: "Resultado da importação" })).toContainText("2criados");
    });

    const importUrl = new URL(page.url());
    await test.step("clientes importados aparecem na lista", async () => {
      await clientesList(page);
      await expect(page.getByText("Ana Importada J2").first()).toBeVisible();
      await expect(page.getByText("Bruno Importado J2").first()).toBeVisible();
      await expect(page.getByText("Carla Invalida J2")).toHaveCount(0);
    });

    await test.step("desfazer a importação", async () => {
      await navigate(page, importUrl.pathname + importUrl.search);
      await page.getByRole("button", { name: "Desfazer esta importação" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Desfazer" }).click();
      const undo = page.getByRole("region", { name: "Importação desfeita" });
      await expect(undo).toBeVisible();
      await expect(undo).toContainText(/2 (removidos|desfeitos|apagados)/u);
      await clientesList(page);
      await expect(page.getByText("Nenhum cliente cadastrado ainda")).toBeVisible();
      await expect(page.getByText("Ana Importada J2")).toHaveCount(0);
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    const summary = { projeto: testInfo.project.name, errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] };
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "importacao", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
