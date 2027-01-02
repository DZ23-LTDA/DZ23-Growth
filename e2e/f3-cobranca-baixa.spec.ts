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
  createPersonCustomer,
  createSimpleTitle,
  dbSelect,
  expectCleanRun,
  isoDay,
  login,
  openRoute,
  readRun,
  runFinanceWorker,
  saveEvidence,
  selectByText,
  sessionHeaders,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f3-aceite";

/**
 * F3-J2 passo 3 — "cobrança paga baixa sozinha" (E2E-04 com os simuladores), tudo local e de verdade.
 *
 * Preparo: conta "Banco Simulado" (principal), cliente pessoa física com CPF e e-mail, receita de R$ 1.200,00 em 3
 * parcelas de R$ 400,00 e uma venda de R$ 600,00 para o cartão.
 *   - 2ª parcela: boleto com Pix (parceiro simulado); a página pública abre num contexto anônimo, sem o CPF; o
 *     simulador paga → em até 5 s a parcela está paga no Financeiro, o saldo sobe R$ 400,00, a cobrança está "Paga";
 *     o extrato que chega depois (OFX com a entrada) aparece "só ligar"; o MESMO aviso reenviado não muda nada; aviso
 *     com assinatura errada é recusado e não muda nada;
 *   - 1ª parcela: Pix imediato (PSP Pix simulado, com o aviso do Pix registrado) paga e baixa;
 *   - venda de R$ 600,00: link de cartão em até 12x (Stripe simulado) paga e baixa;
 *   - régua: relógio do worker 3 dias antes do vencimento da 3ª parcela às 08h, `worker:financeiro --once
 *     --job=regua-cobranca` duas vezes → um e-mail na caixa do simulador; paga a 3ª parcela e, no dia do vencimento,
 *     nenhuma mensagem nova.
 * O Pix Automático (contrato com mandato) está em teste à parte neste arquivo.
 */
const CPF = "529.982.247-25";
const CLIENTE = "Cliente Cobrança J2";
const RECEITA = "Mensalidade de serviço J2";
const CLIENTE_PIX = "Cliente Pix Automático J2";
const CARTAO = "Venda no cartão J2";

const notSunday = (iso: string) => new Date(`${iso}T12:00:00Z`).getUTCDay() !== 0;

function plan() {
  // 3ª parcela e "3 dias antes" fora de domingo (a régua não manda no domingo, padrão da empresa).
  for (let gap = 7; gap < 14; gap += 1) {
    const third = isoDay(1 + 2 * gap);
    if (notSunday(third) && notSunday(isoDay(1 + 2 * gap - 3))) return { today: isoDay(0), firstDue: isoDay(1), gap, secondDue: isoDay(1 + gap), thirdDue: third };
  }
  throw new Error("sem plano de datas");
}

/** Cobranças › Nova cobrança: escolhe a parcela e o meio; devolve o link da página pública. */
async function newCharge(page: Page, parcel: RegExp, kind: string, cardInstallments?: string): Promise<string> {
  await openRoute(page, "/dashboard/cobrancas");
  await page.getByRole("button", { name: "Nova cobrança" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Cobrar" });
  await dialog.locator("label").filter({ hasText: parcel }).first().click();
  await dialog.locator("label").filter({ has: page.getByText(kind, { exact: true }) }).first().click();
  if (cardInstallments) await dialog.getByLabel("Parcelar em até").selectOption({ label: cardInstallments });
  await dialog.getByRole("button", { name: "Gerar cobrança" }).click();
  await expect(dialog.getByText("Cobrança gerada")).toBeVisible();
  const link = await dialog.getByRole("textbox", { name: "Link da página de pagamento" }).inputValue();
  await dialog.getByRole("button", { name: "Pronto" }).click();
  return link;
}

async function chargeOf(page: Page, companyKey: string, installmentNumber: number, description: string) {
  const rows = await dbSelect<{ id: string; kind: string; status: string; provider_charge_id: string | null; txid: string | null }>(page, companyKey,
    `select c.id, c.kind, c.status, c.provider_charge_id, c.txid from public.fin_charges c
       join public.fin_installments i on i.id = c.installment_id join public.fin_documents d on d.id = i.document_id
      where d.description = $1 and i.number = $2 order by c.created_at desc`, [description, installmentNumber]);
  expect(rows[0], `cobrança da parcela ${installmentNumber} de ${description}`).toBeTruthy();
  return rows[0]!;
}

async function installmentStatus(page: Page, companyKey: string, description: string, number: number) {
  const rows = await dbSelect<{ status: string }>(page, companyKey,
    "select i.status from public.fin_installments i join public.fin_documents d on d.id = i.document_id where d.description = $1 and i.number = $2", [description, number]);
  return rows[0]?.status;
}

async function settlementsCount(page: Page, companyKey: string) {
  return Number((await dbSelect<{ n: string }>(page, companyKey, "select count(*)::text as n from public.fin_settlements"))[0]!.n);
}

async function balanceText(page: Page) {
  await openRoute(page, "/dashboard/bancos");
  const account = page.getByRole("region", { name: "Banco Simulado" });
  // O título da tela aparece antes do saldo: só lê depois que ele carregou. O valor continua lido uma vez, sem nova tentativa.
  await expect(account).toContainText("Saldo hoje");
  await expect(account).not.toContainText("Carregando o saldo");
  return (await account.innerText()).replace(/\u00a0/gu, " ");
}

test.describe("F3-J2 cobrança paga baixa sozinha", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("boleto com Pix pago pelo simulador baixa sozinho; aviso repetido e assinatura errada não mudam nada; Pix e cartão 12x; régua", async ({ page, context, browser, isMobile }, testInfo) => {
    const company = companyFor("cobranca", testInfo);
    const dates = plan();
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = { ...dates };

    await test.step("preparo: conta, cliente com CPF e e-mail, receita em 3 parcelas e venda para o cartão", async () => {
      await createBankAccount(page, { name: "Banco Simulado", openingBalance: "1.000,00", openingDate: `${dates.today.slice(0, 7)}-01`, main: true });
      await createPersonCustomer(page, { name: CLIENTE, cpf: CPF, email: "cliente.cobranca.j2@exemplo.test" });
      await createSimpleTitle(page, { direction: "receber", description: RECEITA, amount: "1.200,00", dueDate: dates.firstDue, competence: dates.today, category: "Prestação de serviços",
        account: "Banco Simulado", party: CLIENTE, installments: { count: 3, gapDays: dates.gap } });
      await createSimpleTitle(page, { direction: "receber", description: CARTAO, amount: "600,00", dueDate: isoDay(10), competence: dates.today, category: "Vendas de produtos",
        account: "Banco Simulado", party: CLIENTE });
    });

    let boletoLink = "";
    await test.step("2ª parcela: boleto com Pix", async () => {
      boletoLink = await newCharge(page, new RegExp(`${RECEITA}[\\s\\S]*Parcela 2/3`, "u"), "Boleto com Pix");
      expect(boletoLink).toMatch(/^http:\/\/localhost:4188\/cobranca\//u);
    });

    await test.step("página pública num contexto anônimo, sem CPF na tela", async () => {
      const anon = await browser.newContext({ locale: "pt-BR", timezoneId: "America/Sao_Paulo", serviceWorkers: "block", viewport: isMobile ? { width: 390, height: 844 } : { width: 1280, height: 900 } });
      const anonBlocked = await blockExternalNetwork(anon);
      const publicPage = await anon.newPage();
      await publicPage.goto(boletoLink);
      await expect(publicPage.getByRole("heading", { level: 1 })).toContainText("Olá, Cliente");
      await expect(publicPage.getByText("R$ 400,00").first()).toBeVisible();
      await expect(publicPage.getByRole("heading", { name: "Pagar com boleto" })).toBeVisible();
      const text = await publicPage.locator("body").innerText();
      expect(text).not.toContain(CPF);
      expect(text).not.toContain(CPF.replace(/\D/gu, ""));
      expect(text).not.toContain("cliente.cobranca.j2@exemplo.test");
      summary.paginaPublicaSemDadoPessoal = true;

      const before = await settlementsCount(page, company.key);
      const charge = await chargeOf(page, company.key, 2, RECEITA);
      const started = Date.now();
      await control(page, "/parceiro/pagar", { id: charge.provider_charge_id });
      await expect.poll(() => installmentStatus(page, company.key, RECEITA, 2), { timeout: 5_000, intervals: [250] }).toBe("paga");
      summary.segundosAteABaixa = (Date.now() - started) / 1000;
      expect(await settlementsCount(page, company.key)).toBe(before + 1);
      await expect(publicPage.getByText("Pagamento recebido. Obrigado!")).toBeVisible({ timeout: 30_000 });
      await anon.close();
      expect(anonBlocked, "página pública sem pedido para fora").toEqual([]);
    });

    await test.step("no app: parcela paga, saldo +R$ 400,00, cobrança \"Paga\"", async () => {
      expect(await balanceText(page)).toContain("R$ 1.400,00");
      await openRoute(page, "/dashboard/cobrancas");
      await page.getByRole("tab", { name: /^Pagas/u }).click();
      await expect(page.getByRole("tabpanel")).toContainText(CLIENTE);
      await openRoute(page, "/dashboard/financeiro");
      await page.getByRole("button", { name: new RegExp(`^Abrir .*${RECEITA}`, "u") }).first().click();
      await expect(page.getByRole("button", { name: "Marcar como pago parcela 2" })).toHaveCount(0);
    });

    await test.step("aviso repetido e aviso com assinatura errada não mudam nada", async () => {
      const before = await settlementsCount(page, company.key);
      const repeated = await control<{ status: number; body: string }>(page, "/parceiro/reenviar", {});
      const forged = await control<{ status: number; body: string }>(page, "/parceiro/reenviar", { assinaturaErrada: true });
      summary.avisoRepetido = repeated;
      summary.avisoAssinaturaErrada = forged.status;
      expect(repeated.status).toBe(200);
      expect(repeated.body).toContain("duplicado");
      expect(forged.status).toBeGreaterThanOrEqual(400);
      expect(await settlementsCount(page, company.key)).toBe(before);
      expect(await balanceText(page)).toContain("R$ 1.400,00");
    });

    await test.step("o extrato que chega depois sugere \"só ligar\"", async () => {
      const d = dates.today.replace(/-/gu, "");
      const file = testInfo.outputPath("extrato-cobranca.ofx");
      writeFileSync(file, ["OFXHEADER:100", "DATA:OFXSGML", "VERSION:102", "SECURITY:NONE", "ENCODING:USASCII", "CHARSET:1252", "COMPRESSION:NONE", "OLDFILEUID:NONE", "NEWFILEUID:NONE",
        "<OFX><BANKMSGSRSV1><STMTTRNRS><TRNUID>1<STATUS><CODE>0<SEVERITY>INFO</STATUS><STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>0999<ACCTID>123456<ACCTTYPE>CHECKING</BANKACCTFROM>",
        `<BANKTRANLIST><DTSTART>${d}<DTEND>${d}<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>${d}<TRNAMT>400.00<FITID>COB${d}1<MEMO>BOLETO RECEBIDO CLIENTE J2</STMTTRN></BANKTRANLIST>`,
        "</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>", ""].join("\r\n"), "latin1");
      await openRoute(page, "/dashboard/conciliacao");
      await selectByText(page.getByLabel("Conta", { exact: true }), "Banco Simulado");
      await page.getByRole("button", { name: "Importar extrato" }).first().click();
      const panel = page.getByRole("dialog", { name: "Importar extrato" });
      await panel.getByLabel("Arquivo do extrato (OFX, CSV ou PDF)").setInputFiles(file);
      await panel.getByRole("button", { name: "Importar extrato" }).click();
      await panel.getByRole("button", { name: "Ver as linhas para conciliar" }).click();
      const row = page.getByRole("tabpanel", { name: "A conciliar" }).getByRole("listitem").filter({ hasText: "BOLETO RECEBIDO CLIENTE J2" });
      await expect(row).toContainText("só ligar");
    });

    await test.step("1ª parcela: Pix imediato paga e baixa", async () => {
      // O aviso do Pix é registrado no PSP pela rota da empresa (não há tela para isso; é configuração de integração).
      const headers = await sessionHeaders(page);
      const response = await page.request.post(`${readRun().apiUrl}/api/finance/pix/webhook`, { headers: { ...headers, "content-type": "application/json" }, data: {} });
      expect(response.ok(), `registro do aviso do Pix: ${response.status()} ${(await response.text()).slice(0, 300)}`).toBe(true);
      await newCharge(page, new RegExp(`${RECEITA}[\\s\\S]*Parcela 1/3`, "u"), "Pix");
      const charge = await chargeOf(page, company.key, 1, RECEITA);
      expect(charge.kind).toBe("pix");
      await control(page, "/pix/pagar", { txid: charge.txid });
      await expect.poll(() => installmentStatus(page, company.key, RECEITA, 1), { timeout: 10_000 }).toBe("paga");
    });

    await test.step("venda de R$ 600,00: link de cartão em até 12x paga e baixa", async () => {
      await newCharge(page, new RegExp(CARTAO, "u"), "Link de cartão (até 12x)", "12x");
      const charge = await chargeOf(page, company.key, 1, CARTAO);
      expect(charge.kind).toBe("cartao_link");
      const paid = await control<{ status: number; body: string }>(page, "/stripe/pagar", { sessionId: charge.provider_charge_id });
      expect(paid.status).toBe(200);
      await expect.poll(() => installmentStatus(page, company.key, CARTAO, 1), { timeout: 10_000 }).toBe("paga");
      summary.cartao12x = (await dbSelect<{ max_installments: number }>(page, company.key, "select max_installments from public.fin_charges where id = $1", [charge.id]))[0];
      expect(await balanceText(page)).toContain("R$ 2.400,00");
    });

    await test.step("régua: 3 dias antes do vencimento da 3ª parcela, às 08h, duas rodadas → um e-mail", async () => {
      const before = await control<{ email: number }>(page, "/mensagens");
      const at = `${isoDay(1 + 2 * dates.gap - 3)}T08:05:00-03:00`;
      const first = await runFinanceWorker(page, company.key, "regua-cobranca", at, true);
      const second = await runFinanceWorker(page, company.key, "regua-cobranca", at, true);
      const after = await control<{ email: number }>(page, "/mensagens");
      summary.regua = { antes: before.email, depois: after.email, rodadas: [first.ticks.at(-1), second.ticks.at(-1)] };
      expect(after.email - before.email).toBe(1);
    });

    await test.step("paga a 3ª parcela; no dia do vencimento, nenhuma mensagem nova", async () => {
      await openRoute(page, "/dashboard/financeiro");
      await page.getByRole("button", { name: new RegExp(`^Abrir .*${RECEITA}`, "u") }).first().click();
      await page.getByRole("button", { name: "Marcar como pago parcela 3" }).click();
      const dialog = page.getByRole("dialog", { name: "Marcar como pago" });
      await selectByText(dialog.getByLabel("Conta do pagamento"), "Banco Simulado");
      await expect(dialog.getByText("Total a pagar: R$ 400,00")).toBeVisible();
      await dialog.getByRole("button", { name: "Marcar como pago" }).click();
      await expect(dialog).toBeHidden();
      const before = await control<{ email: number; sms: number; whatsapp: number }>(page, "/mensagens");
      await runFinanceWorker(page, company.key, "regua-cobranca", `${dates.thirdDue}T08:05:00-03:00`, true);
      const after = await control<{ email: number; sms: number; whatsapp: number }>(page, "/mensagens");
      expect(after).toEqual(before);
    });

    const trace = await stopTrace(context, testInfo, "cobranca-baixa", company);
    const video = await page.video()?.path();
    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "cobranca-baixa", [trace, ...(video ? [video] : [])], summary);
  });

  test("Pix Automático: contrato com mandato autorizado no simulador; 9 dias antes o job cria a cobrança e o pagamento simulado baixa", async ({ page, context }, testInfo) => {
    const company = companyFor("cobranca", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const summary: Record<string, unknown> = {};
    // Vencimento mensal no dia de hoje + 20 (limitado a 28): a 1ª competência cai no mês que vem ou neste.
    const dueDay = Math.min(28, Number(isoDay(20).slice(8, 10)));

    await test.step("aviso do Pix registrado, serviço da mensalidade e contrato mensal ativo", async () => {
      const headers = await sessionHeaders(page);
      const response = await page.request.post(`${readRun().apiUrl}/api/finance/pix/webhook`, { headers: { ...headers, "content-type": "application/json" }, data: {} });
      expect(response.ok()).toBe(true);
      await createPersonCustomer(page, { name: CLIENTE_PIX, cpf: "111.444.777-35", email: "cliente.pix.j2@exemplo.test" });
      await openRoute(page, "/dashboard/produtos");
      await page.getByRole("button", { name: "Novo produto", exact: true }).click();
      const item = page.getByRole("dialog", { name: /^Novo (produto|serviço)$/u });
      await item.getByText("Serviço", { exact: true }).click();
      await item.getByLabel(/^Nome/u).first().fill("Mensalidade Pix J2");
      await item.getByLabel(/^Código \(SKU\)/u).first().fill("MENS-PIX-J2");
      await item.getByLabel(/^Preço de venda/u).first().fill("150,00");
      await item.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(item).toBeHidden();

      await openRoute(page, "/dashboard/vendas/novo?novo=contrato");
      const form = page.getByRole("form", { name: "Nova venda recorrente" });
      await form.getByLabel("Cliente *", { exact: true }).fill("Cliente Pix");
      await form.getByRole("button", { name: new RegExp(CLIENTE_PIX, "u") }).first().click();
      await form.getByRole("button", { name: "Adicionar item" }).click();
      await form.getByLabel("Item 1", { exact: true }).fill("Mensalidade Pix");
      await form.getByRole("button", { name: /Mensalidade Pix J2/u }).first().click();
      await form.getByLabel("Frequência").selectOption("mensal");
      await form.getByLabel("Dia do vencimento").fill(String(dueDay));
      await form.getByLabel("Início").fill(isoDay(0));
      await form.getByText("Sem fim", { exact: true }).click();
      await form.getByLabel("Reajuste").selectOption("nenhum");
      const activate = form.getByRole("checkbox", { name: /Ativar ao salvar/u });
      if (!(await activate.isChecked())) await activate.check();
      await form.getByRole("button", { name: "Salvar", exact: true }).click();
      await expect(page).toHaveURL(/contrato=/u);
    });

    await test.step("pedir a autorização do Pix Automático e o cliente autoriza no simulador", async () => {
      const panel = page.getByRole("dialog", { name: /^Contrato nº \d+$/u });
      await expect(panel).toContainText("Ativo");
      const card = panel.getByRole("region", { name: "Pix Automático" });
      await card.getByRole("button", { name: "Pedir autorização ao cliente" }).click();
      await expect(card).toContainText("Aguardando o cliente autorizar");
      const [mandate] = await dbSelect<{ provider_mandate_id: string }>(page, company.key, "select provider_mandate_id from public.fin_pix_mandates order by created_at desc limit 1");
      await control(page, "/pix/autorizar", { idRec: mandate!.provider_mandate_id });
      await expect.poll(async () => (await dbSelect<{ status: string }>(page, company.key, "select status from public.fin_pix_mandates order by created_at desc limit 1"))[0]?.status, { timeout: 10_000 }).toBe("ativa");
      await page.reload();
      await expect(page.getByRole("dialog", { name: /^Contrato nº \d+$/u }).getByRole("region", { name: "Pix Automático" })).toContainText("Ativo");
    });

    await test.step("a parcela do contrato é gerada (worker de contratos no dia do vencimento) e, 9 dias antes, o job cria a cobrança", async () => {
      // O contrato feito pela tela gera o título no próprio dia do vencimento (antecedência 0, sem campo na tela) e o
      // Pix Automático só agenda parcela que vence entre hoje + 2 e hoje + 10. Com relógios separados por processo:
      // o worker de contratos roda NO dia do vencimento (gera o título) e o do Pix Automático 9 dias ANTES dele.
      // (Achado registrado no README: sem antecedência, o contrato da tela nunca entra na janela no tempo real.)
      const [contract] = await dbSelect<{ next: string }>(page, company.key,
        "select to_char(next_billing_date, 'YYYY-MM-DD') as next from public.sales_contracts where status = 'ativo' order by created_at desc limit 1");
      const due = contract!.next;
      summary.vencimento = due;
      await control(page, "/worker/contratos", { company: company.key, now: `${due}T09:00:00-03:00` });
      const rows = await dbSelect<{ id: string }>(page, company.key,
        `select i.id from public.fin_installments i where i.status = 'aberta' and i.due_date = $1::date`, [due]);
      expect(rows, "um título do contrato no vencimento").toHaveLength(1);
      const nineBefore = new Date(Date.parse(`${due}T12:00:00Z`) - 9 * 86_400_000).toISOString().slice(0, 10);
      const tick = await runFinanceWorker(page, company.key, "pix-automatico-agendamento", `${nineBefore}T09:30:00-03:00`, true);
      summary.agendamento = tick.ticks.at(-1);
      const charges = await dbSelect<{ id: string; txid: string; status: string }>(page, company.key,
        "select id, txid, status from public.fin_charges where kind = 'pix_automatico' and installment_id = $1", [rows[0]!.id]);
      expect(charges, "uma cobrança Pix Automático").toHaveLength(1);
      summary.cobranca = charges[0]!.status;
      await control(page, "/pix/pagar", { txid: charges[0]!.txid });
      await expect.poll(async () => (await dbSelect<{ status: string }>(page, company.key, "select status from public.fin_installments where id = $1", [rows[0]!.id]))[0]?.status, { timeout: 10_000 }).toBe("paga");
    });

    const trace = await stopTrace(context, testInfo, "pix-automatico", company);
    const video = await page.video()?.path();
    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "pix-automatico", [trace, ...(video ? [video] : [])], summary);
  });
});
