import { writeFileSync } from "node:fs";

import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  companyFor,
  control,
  createBankAccount,
  createSimpleTitle,
  dbSelect,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  saveEvidence,
  selectByText,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f3-aceite";

/**
 * F3-J2 passo 2 — "conciliação e estorno com trilha" (E2E-10 e E2E-18), tudo local e de verdade.
 *
 * Preparo: conta "Banco Simulado" (principal) e uma receita de R$ 408,27 já recebida hoje nela.
 * OFX sintético com a entrada de R$ 408,27 e uma tarifa de R$ 15,90 → a entrada aparece "Já foi … — só ligar" e é
 * confirmada sem criar outra baixa; a tarifa vira lançamento "Tarifas bancárias" com "Lembrar para as próximas";
 * importar o mesmo OFX de novo → "nada novo"; desfazer a conciliação da tarifa com motivo → a linha volta para
 * "A conciliar", o lançamento é cancelado e o DRE por caixa volta R$ 15,90; a aba "Conciliadas" e o histórico
 * mostram quem conciliou, quem desfez, quando e o motivo.
 * Open Finance (simulador): a regra da tarifa passa a "Conciliar sozinho"; "Conectar banco" → autorização no
 * simulador → volta ao app → ligar a conta → linhas novas chegam (aviso assinado do simulador + "Atualizar agora"),
 * a tarifa nova é conciliada sozinha pela regra (marcada "automaticamente, por regra") e a conta mostra "Atualizado
 * agora há pouco"; consentimento expirado: (a) autorização já vencida na volta do banco → aviso "Reconecte o banco";
 * (b) o banco passa a responder "consentimento expirado" para a conexão ligada → "Conexão expirada" e "Reconectar".
 */
const RECEITA = "Serviço conciliado J2";
const TARIFA = "TARIFA BANCARIA PACOTE J2";
const ENTRADA = "PIX RECEBIDO SERVICO J2";
const OF_TARIFA = "TARIFA BANCARIA PACOTE MENSAL OF";
const OF_ENTRADA = "PIX RECEBIDO CLIENTE OPEN FINANCE J2";

function ofx(today: string): string {
  const d = today.replace(/-/gu, "");
  return [
    "OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE", "OLDFILEUID:NONE", "NEWFILEUID:NONE",
    "<OFX>",
    `<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS><DTSERVER>${d}<LANGUAGE>POR</SONRS></SIGNONMSGSRSV1>`,
    "<BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS>",
    `<STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>0999<ACCTID>123456<ACCTTYPE>CHECKING</BANKACCTFROM>`,
    `<BANKTRANLIST><DTSTART>${d}<DTEND>${d}`,
    `<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${d}<TRNAMT>408.27<FITID>J2${d}001<MEMO>${ENTRADA}</STMTTRN>`,
    `<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>${d}<TRNAMT>-15.90<FITID>J2${d}002<MEMO>${TARIFA}</STMTTRN>`,
    `</BANKTRANLIST><LEDGERBAL><BALAMT>1392.37<DTASOF>${d}</LEDGERBAL></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`,
    "",
  ].join("\r\n");
}

async function importStatement(page: Page, file: string): Promise<string> {
  await openRoute(page, "/dashboard/conciliacao");
  await selectByText(page.getByLabel("Conta", { exact: true }), "Banco Simulado");
  await page.getByRole("button", { name: "Importar extrato" }).first().click();
  const panel = page.getByRole("dialog", { name: "Importar extrato" });
  await panel.getByLabel("Arquivo do extrato (OFX, CSV ou PDF)").setInputFiles(file);
  await panel.getByRole("button", { name: "Importar extrato" }).click();
  const outcome = panel.getByRole("status").last();
  await expect(outcome).toBeVisible();
  const text = await outcome.innerText();
  await panel.getByRole("button", { name: "Ver as linhas para conciliar" }).click();
  await expect(panel).toBeHidden();
  return text;
}

function pendingRow(page: Page, description: string) {
  return page.getByRole("tabpanel", { name: "A conciliar" }).getByRole("listitem").filter({ hasText: description });
}

function doneRow(page: Page, description: string) {
  return page.getByRole("tabpanel", { name: "Conciliadas" }).getByRole("listitem").filter({ hasText: description });
}

async function dreCashExpenses(page: Page, month: string): Promise<string> {
  await openRoute(page, "/dashboard/fluxo-e-dre");
  await page.getByRole("tab", { name: "DRE gerencial" }).click();
  const panel = page.getByRole("tabpanel", { name: "DRE gerencial" });
  await panel.getByRole("textbox", { name: "De", exact: true }).fill(month);
  await panel.getByRole("textbox", { name: "Até", exact: true }).fill(month);
  await panel.getByRole("group", { name: "Base do DRE" }).getByRole("button", { name: "Caixa" }).click();
  await expect(panel.getByText("Confere com os lançamentos")).toBeVisible();
  const cards = panel.getByRole("region", { name: "Resumo do DRE" }).locator(":scope > div");
  return (await cards.last().innerText()).replace(/\u00a0/gu, " ");
}

test.describe("F3-J2 conciliação e estorno com trilha", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("OFX: só ligar, tarifa com regra, nada novo, desfazer com motivo e trilha; Open Finance: conectar, regra automática, expirada", async ({ page, context }, testInfo) => {
    const company = companyFor("conciliacao", testInfo);
    const today = isoDay(0);
    const month = today.slice(0, 7);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { hoje: today };
    const file = testInfo.outputPath("extrato-j2.ofx");
    writeFileSync(file, ofx(today), "latin1");

    await test.step("preparo: Banco Simulado e a receita de R$ 408,27 recebida hoje", async () => {
      await createBankAccount(page, { name: "Banco Simulado", openingBalance: "1.000,00", openingDate: `${month}-01`, main: true });
      await createSimpleTitle(page, { direction: "receber", description: RECEITA, amount: "408,27", dueDate: today, category: "Prestação de serviços", account: "Banco Simulado", paidOn: today });
    });

    await test.step("importar o OFX: 2 linhas", async () => {
      summary.primeiraImportacao = await importStatement(page, file);
      expect(summary.primeiraImportacao).toContain("2 lançamentos entraram no extrato");
    });

    await test.step("a entrada de R$ 408,27 aparece \"só ligar\" e é confirmada sem criar outra baixa", async () => {
      const row = pendingRow(page, ENTRADA);
      await expect(row).toContainText("só ligar");
      const settlementsBefore = await dbSelect<{ n: string }>(page, company.key, "select count(*)::text as n from public.fin_settlements");
      await row.getByRole("button", { name: "Confirmar" }).click();
      await expect(row).toHaveCount(0);
      const settlementsAfter = await dbSelect<{ n: string }>(page, company.key, "select count(*)::text as n from public.fin_settlements");
      expect(settlementsAfter[0]!.n, "nenhuma baixa nova").toBe(settlementsBefore[0]!.n);
      summary.baixasAntesDepois = [settlementsBefore[0]!.n, settlementsAfter[0]!.n];
    });

    await test.step("a tarifa vira lançamento \"Tarifas bancárias\" com \"Lembrar para as próximas\"", async () => {
      const row = pendingRow(page, TARIFA);
      await row.getByRole("button", { name: "Criar lançamento" }).click();
      const panel = page.getByRole("dialog", { name: "Criar lançamento a pagar" });
      await panel.getByLabel("Descrição").fill("Tarifa do pacote J2");
      await selectByText(panel.getByLabel("Categoria"), "Tarifas bancárias");
      await panel.getByLabel("Lembrar para as próximas").check();
      await panel.getByRole("button", { name: "Criar lançamento e conciliar" }).click();
      await expect(panel).toBeHidden();
      await expect(pendingRow(page, TARIFA)).toHaveCount(0);
      summary.dreCaixaComTarifa = await dreCashExpenses(page, month);
    });

    await test.step("importar o mesmo OFX de novo → nada novo", async () => {
      summary.segundaImportacao = await importStatement(page, file);
      expect(summary.segundaImportacao).toContain("nada novo");
    });

    await test.step("desfazer a conciliação da tarifa com motivo: linha pendente, lançamento cancelado, DRE por caixa volta R$ 15,90", async () => {
      await openRoute(page, "/dashboard/conciliacao");
      await selectByText(page.getByLabel("Conta", { exact: true }), "Banco Simulado");
      await page.getByRole("tab", { name: "Conciliadas" }).click();
      const row = doneRow(page, TARIFA);
      await expect(row).toContainText(`Feita por ${company.users.dono.name}`);
      await row.getByRole("button", { name: "Desfazer" }).click();
      const dialog = page.getByRole("dialog", { name: "Desfazer conciliação" });
      await dialog.getByLabel("Motivo de desfazer").fill("Tarifa lançada em duplicidade no teste J2");
      await dialog.getByRole("button", { name: "Desfazer conciliação" }).click();
      await expect(dialog).toBeHidden();
      await page.getByRole("tab", { name: "A conciliar" }).click();
      await expect(pendingRow(page, TARIFA)).toHaveCount(1);
      const titles = await dbSelect<{ status: string }>(page, company.key,
        "select i.status from public.fin_installments i join public.fin_documents d on d.id = i.document_id where d.description = $1", ["Tarifa do pacote J2"]);
      expect(titles.map((title) => title.status), "lançamento da tarifa cancelado").toEqual(["cancelada"]);
      summary.dreCaixaSemTarifa = await dreCashExpenses(page, month);
      const withFee = /R\$\s?([\d.]+,\d{2})/u.exec(String(summary.dreCaixaComTarifa))![1]!;
      const withoutFee = /R\$\s?([\d.]+,\d{2})/u.exec(String(summary.dreCaixaSemTarifa))![1]!;
      const cents = (value: string) => Number(value.replace(/[.,]/gu, ""));
      expect(cents(withoutFee) - cents(withFee), "DRE por caixa volta R$ 15,90").toBe(1590);
    });

    await test.step("trilha: quem conciliou, quem desfez, quando e o motivo", async () => {
      await openRoute(page, "/dashboard/conciliacao");
      await selectByText(page.getByLabel("Conta", { exact: true }), "Banco Simulado");
      await page.getByRole("tab", { name: "Conciliadas" }).click();
      await expect(doneRow(page, ENTRADA)).toContainText(`Feita por ${company.users.dono.name}`);
      // A tarifa voltou para "A conciliar": o histórico dela aparece quando for conciliada de novo; o registro do
      // desfazimento fica na trilha (auditoria), conferida aqui no banco com o motivo.
      const undos = await dbSelect<Record<string, unknown>>(page, company.key, "select * from public.fin_reconciliation_undos");
      summary.desfazimentos = undos.map((undo) => ({ reason: undo.reason, by: undo.created_by ?? undo.undone_by, at: undo.created_at ?? undo.undone_at }));
      expect(JSON.stringify(undos)).toContain("Tarifa lançada em duplicidade no teste J2");
      const audit = await dbSelect<{ action: string; summary: string }>(page, company.key,
        "select action, coalesce(summary, '') as summary from public.audit_trail where action ilike '%reconcil%' order by occurred_at");
      summary.trilha = audit.map((entry) => entry.action);
      expect(audit.length, "trilha da conciliação na auditoria").toBeGreaterThanOrEqual(3);
    });

    await test.step("a regra da tarifa passa a \"Conciliar sozinho\"", async () => {
      await page.getByRole("tab", { name: "Regras" }).click();
      const rule = page.getByRole("list", { name: "Regras de conciliação" }).getByRole("listitem").filter({ hasText: "tarifa bancaria pacote" });
      const toggle = rule.getByRole("switch", { name: "Conciliar sozinho" });
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-checked", "true");
    });

    await test.step("Open Finance: \"Conectar banco\" no simulador e ligar a conta", async () => {
      await openRoute(page, "/dashboard/bancos");
      await page.getByRole("button", { name: "Conectar banco" }).click();
      const dialog = page.getByRole("dialog", { name: "Conectar banco" });
      await dialog.getByRole("button", { name: "Ir para o banco" }).click();
      // O navegador vai ao "banco" (simulador em 127.0.0.1), autoriza e volta para o app (/dashboard/bancos/retorno).
      const panel = page.getByRole("dialog", { name: "Ligar as contas do banco" });
      await expect(panel).toBeVisible({ timeout: 40_000 });
      const selects = panel.getByRole("combobox");
      await expect(selects).toHaveCount(2);
      await selectByText(selects.nth(0), "Banco Simulado");
      await selects.nth(1).selectOption({ label: "Não ligar esta conta" });
      await panel.getByRole("button", { name: "Ligar contas" }).click();
      await expect(panel.getByText("Contas ligadas.")).toBeVisible();
      await panel.getByRole("button", { name: "Fechar" }).last().click();
    });

    await test.step("linhas novas chegam; a tarifa nova é conciliada sozinha pela regra; \"Atualizado agora há pouco\"", async () => {
      const [link] = await dbSelect<{ item: string; account: string }>(page, company.key,
        `select c.provider_item_id as item, a.provider_account_id as account from public.fin_bank_connection_accounts a
           join public.fin_bank_connections c on c.id = a.connection_id where a.unlinked_at is null`);
      expect(link, "conta ligada à conexão").toBeTruthy();
      const added = await control<{ added: number; webhook: { delivered: boolean; status: number | null } }>(page, "/open-finance/transacoes", {
        itemId: link!.item,
        accountId: link!.account,
        transactions: [
          { postedOn: today, amountCents: -1250, description: OF_TARIFA },
          { postedOn: today, amountCents: 25_000, description: OF_ENTRADA, counterpartyName: "CLIENTE OPEN FINANCE J2" },
        ],
      });
      summary.openFinanceAviso = added;
      expect(added.added).toBe(2);
      await openRoute(page, "/dashboard/bancos");
      await page.getByRole("button", { name: "Atualizar agora" }).first().click();
      await expect(page.getByText(/Atualizado agora há pouco/u).first()).toBeVisible();

      await openRoute(page, "/dashboard/conciliacao");
      await selectByText(page.getByLabel("Conta", { exact: true }), "Banco Simulado");
      await expect(pendingRow(page, OF_ENTRADA)).toContainText("Veio do banco conectado");
      await page.getByRole("tab", { name: "Conciliadas" }).click();
      await expect(doneRow(page, OF_TARIFA)).toContainText("Conciliada automaticamente, por regra");
    });

    await test.step("consentimento expirado mostra \"Conexão expirada\" e \"Reconectar\"", async () => {
      // Segunda conexão, no outro banco do simulador, no cenário de consentimento vencido (sufixo do item "-expira").
      await page.route("http://127.0.0.1:*/__sim/authorize?**", (route) => {
        const url = new URL(route.request().url());
        url.searchParams.set("bank", "banco-exemplo-pj");
        url.searchParams.set("scenario", "expira");
        return route.continue({ url: url.toString() });
      });
      await openRoute(page, "/dashboard/bancos");
      await page.getByRole("button", { name: "Conectar banco" }).click();
      await page.getByRole("dialog", { name: "Conectar banco" }).getByRole("button", { name: "Ir para o banco" }).click();
      // O simulador responde 409 consent_expired já na leitura das contas: a volta do banco avisa e pede para reconectar.
      await expect(page.getByRole("alert")).toContainText("A autorização do banco venceu. Reconecte o banco", { timeout: 40_000 });
      await page.unroute("http://127.0.0.1:*/__sim/authorize?**");
      // A conexão ligada (Banco Simulado) passa a receber "consentimento expirado" do banco (porta de controle da
      // pilha, entre o backend e o simulador): a próxima atualização marca a conexão como vencida.
      const [active] = await dbSelect<{ item: string }>(page, company.key, "select provider_item_id as item from public.fin_bank_connections where status = 'ativa'");
      await control(page, "/open-finance/expirar", { itemId: active!.item });
      await openRoute(page, "/dashboard/bancos");
      await page.getByRole("button", { name: "Atualizar agora" }).first().click();
      await expect(page.getByText("Conexão expirada").first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Reconectar" }).first()).toBeVisible();
      await page.getByRole("button", { name: "Reconectar" }).first().click();
      await expect(page.getByRole("dialog", { name: "Reconectar banco" })).toContainText("só depois a autorização vencida é desligada");
      await page.getByRole("dialog", { name: "Reconectar banco" }).getByRole("button", { name: "Cancelar" }).click();
      summary.expirada = true;
    });

    const trace = await stopTrace(context, testInfo, "conciliacao-estorno", company);
    const video = await page.video()?.path();
    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "conciliacao-estorno", [trace, ...(video ? [video] : [])], summary);
  });
});
