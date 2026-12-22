import { expect, type Locator, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { dbSelect, issueRequests, openRoute, runFiscalWorker, type F4Company } from "./f4-aceite";

/**
 * F4-J2 — a nota pela tela (reaproveitável pela M9): prévia, confirmação, situação, detalhe, arquivos, cancelamento e o
 * recebimento no Financeiro. Só lê o banco para o que a tela não mostra (hash gravado, evento contábil).
 */
export const SIMULATION_SEAL = "Simulação — sem valor fiscal";

export function previewDialog(page: Page, model: string): Locator {
  return page.getByRole("dialog", { name: `Emitir ${model}` });
}

/** "Confirmar e emitir" e espera a situação final na própria prévia; devolve o id da nota (do link "Abrir a nota"). */
export async function confirmIssue(page: Page, dialog: Locator, expected: RegExp = /Autorizada/u): Promise<string> {
  await dialog.getByRole("button", { name: "Confirmar e emitir" }).click();
  const progress = dialog.getByRole("status", { name: "Situação da nota" });
  await expect(progress).toContainText(expected, { timeout: 60_000 });
  const href = await progress.getByRole("link", { name: "Abrir a nota" }).getAttribute("href");
  return /\/dashboard\/fiscal\/([0-9a-f-]{36})/u.exec(href ?? "")![1]!;
}

/**
 * JUNCAO-R27-W1 — "Confirmar e emitir" num caso que o emissor de verdade não faz: a tela mostra a recusa com o que fazer e nada chega ao emissor
 * (contado pela porta de controle da pilha da F4; a da F5 não tem essa contagem e passa `null`). Devolve o texto mostrado.
 */
export async function expectIssueRefused(page: Page, company: F4Company | null, dialog: Locator, message: RegExp): Promise<string> {
  const sent = async () => (company ? (await issueRequests(page, company)).openNotas.length : 0);
  const before = await sent();
  await dialog.getByRole("button", { name: "Confirmar e emitir" }).click();
  // Com a nota já registrada a recusa vem na situação; antes disso, no aviso de erro da prévia.
  const shown = dialog.getByRole("alert").or(dialog.getByRole("status", { name: "Situação da nota" })).filter({ hasText: message }).first();
  await expect(shown).toBeVisible({ timeout: 60_000 });
  await expect(dialog).not.toContainText("Autorizada");
  // Sem a empresa não há como contar os pedidos no emissor: quem chama confere no banco que nenhuma nota saiu.
  if (company) expect(await sent(), "nada chegou ao emissor").toBe(before);
  return shown.innerText();
}

export async function openNote(page: Page, documentId: string) {
  await openRoute(page, `/dashboard/fiscal/${documentId}`);
  await expect(page.getByRole("heading", { name: "Dados da nota" })).toBeVisible();
}

/** Valor de uma linha "rótulo → valor" do detalhe da nota. */
export function noteField(page: Page, label: string): Locator {
  // `.first()`: "Líquido esperado" aparece em Valores e de novo no bloco Recebimento; vale o primeiro (Dados/Valores).
  return page.locator("dt", { hasText: new RegExp(`^${label}$`, "u") }).locator("xpath=following-sibling::dd[1]").first();
}

/** Recarrega o detalhe (e pede "Reconsultar" quando há) até a situação esperada aparecer. */
export async function waitNoteStatus(page: Page, documentId: string, status: RegExp) {
  await expect.poll(async () => {
    await openNote(page, documentId);
    if (status.test(await page.locator("main").innerText())) return true;
    const reconsult = page.getByRole("button", { name: "Reconsultar" });
    if (await reconsult.isVisible().catch(() => false)) await reconsult.click();
    return status.test(await page.locator("main").innerText());
  }, { timeout: 90_000, intervals: [1_000, 2_000, 3_000] }).toBe(true);
}

/** Baixa um arquivo pela ação da nota; devolve o caminho e o SHA-256. */
export async function downloadNoteFile(page: Page, button: "Baixar XML" | "Baixar PDF", target: string): Promise<{ path: string; sha256: string; bytes: Buffer }> {
  const actions = page.getByRole("group", { name: "Ações da nota" });
  const waiting = page.waitForEvent("download");
  await actions.getByRole("button", { name: button }).click();
  const download = await waiting;
  await download.saveAs(target);
  const bytes = readFileSync(target);
  return { path: target, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

export async function recordedFileSha(page: Page, company: F4Company, documentId: string, kind: string): Promise<string | null> {
  const rows = await dbSelect<{ sha256: string }>(page, company, "SELECT sha256 FROM public.fiscal_document_files WHERE document_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT 1", [documentId, kind]);
  return rows[0]?.sha256 ?? null;
}

export async function accountingEvents(page: Page, company: F4Company, documentId: string): Promise<string[]> {
  const rows = await dbSelect<{ event_type: string }>(page, company,
    "SELECT event_type FROM public.accounting_events WHERE source_domain = 'fiscal' AND source_entity_id = $1 ORDER BY seq", [documentId]);
  return rows.map((row) => row.event_type);
}

/**
 * FIX-O10D — roda a rotina `conferencia-liquidacao` do worker fiscal até o vínculo nota × recebimento GRAVADO ficar no estado
 * esperado; devolve quantas rodadas foram precisas. Uma rodada só não basta: a rotina lê o log contábil por cursor e só anda até
 * o "limite seguro" (FIX-O17, `accounting-events/event-cursor.ts`) — se houver uma transação de escrita aberta em QUALQUER banco
 * do mesmo Postgres no instante da leitura, a rodada termina sem passar do evento do recebimento (no ar, a rodada seguinte, 10 min
 * depois, passa; no `--once` do teste a marca da rodada se perde com o processo). Foi o "Pendente" intermitente da F5-J3 com a
 * máquina carregada. A espera é no estado do banco, não em tempo: sem carga, a 1ª rodada já resolve.
 */
export async function runSettlementCheckUntil(page: Page, company: F4Company, documentId: string, state: "conferido" | "divergente" = "conferido"): Promise<number> {
  let rounds = 0;
  await expect.poll(async () => {
    rounds += 1;
    await runFiscalWorker(page, company, "conferencia-liquidacao");
    const rows = await dbSelect<{ state: string }>(page, company,
      "SELECT state FROM public.fiscal_settlement_links WHERE fiscal_document_id = $1 ORDER BY fin_document_id", [documentId]);
    return rows.map((row) => row.state).join(",");
  }, { message: `vínculo nota × recebimento da nota ${documentId} no estado ${state}`, intervals: [0, 1_000, 2_000, 5_000], timeout: 180_000 }).toBe(state);
  return rounds;
}

/**
 * JUNCAO-R27-W1: roda a rotina `emissao-automatica` até o cursor dela passar do último recebimento da empresa; devolve quantas
 * rodadas foram precisas. Mesmo motivo de `runSettlementCheckUntil`: com transação de escrita aberta em qualquer banco do mesmo
 * Postgres, a rodada termina sem ler o recebimento e a próxima lê. Só espera a leitura; quantas notas saíram quem confere é o teste.
 */
export async function runAutoIssuePastSettlement(page: Page, company: F4Company, now: () => string): Promise<number> {
  let rounds = 0;
  await expect.poll(async () => {
    rounds += 1;
    await runFiscalWorker(page, company, "emissao-automatica", now());
    const rows = await dbSelect<{ passou: boolean }>(page, company,
      `SELECT COALESCE((SELECT max(last_seq) FROM public.accounting_event_cursors WHERE consumer = 'fiscal'), 0)
         >= (SELECT max(seq) FROM public.accounting_events WHERE event_type = 'finance.settlement.created') AS passou`);
    return rows[0]?.passou === true;
  }, { message: "a emissão automática leu o último recebimento", intervals: [0, 1_000, 2_000, 5_000], timeout: 180_000 }).toBe(true);
  return rounds;
}

/** Cancela pela tela, com a justificativa; devolve o texto do resultado. */
export async function cancelNote(page: Page, justification: string): Promise<string> {
  await page.getByRole("group", { name: "Ações da nota" }).getByRole("button", { name: "Cancelar nota" }).click();
  const dialog = page.getByRole("dialog", { name: "Cancelar nota fiscal" });
  await expect(dialog.getByRole("list", { name: "Consequências do cancelamento" })).toBeVisible();
  await dialog.getByLabel(/Justificativa do cancelamento/u).fill(justification);
  await dialog.getByRole("button", { name: "Confirmar cancelamento" }).click();
  const result = dialog.getByRole("status");
  await expect(result).toContainText(/cancel/iu, { timeout: 60_000 });
  const text = await result.innerText();
  await dialog.getByRole("button", { name: "Fechar" }).first().click();
  return text;
}

/** A baixa pede a conta do pagamento: cria uma conta bancária simples (a pilha não semeia contas). */
export async function ensureBankAccount(page: Page, name = "Caixa da loja SINTETICO") {
  await openRoute(page, "/dashboard/bancos");
  if (await page.getByRole("region", { name }).count()) return;
  await page.getByRole("button", { name: "Nova conta" }).click();
  const panel = page.getByRole("dialog", { name: "Nova conta" });
  await panel.getByLabel("Nome da conta").fill(name);
  await panel.getByLabel("Saldo inicial").fill("0,00");
  await panel.getByRole("button", { name: "Salvar conta" }).click();
  await expect(panel).toBeHidden();
  await expect(page.getByRole("region", { name })).toBeVisible();
}

/** Financeiro › A receber › "Marcar como pago" no título da venda (a 1ª parcela aberta). */
export async function receiveSaleInstallment(page: Page, isMobile: boolean, saleNumber: string, account = "Caixa da loja SINTETICO") {
  await ensureBankAccount(page, account);
  await openRoute(page, "/dashboard/financeiro");
  await page.getByRole("tab", { name: "A receber" }).click();
  const base = isMobile ? page.getByTestId("finance-mobile-list").locator("article") : page.getByTestId("finance-desktop-table").getByRole("row");
  const row = base.filter({ has: page.getByRole("button", { name: `Abrir Venda nº ${saleNumber}`, exact: true }) }).first();
  await row.getByRole("button", { name: isMobile ? "Marcar como pago" : `Marcar como pago Venda nº ${saleNumber}`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Marcar como pago" });
  const select = dialog.getByLabel("Conta do pagamento");
  const value = await select.locator("option", { hasText: account }).first().getAttribute("value");
  await select.selectOption(value ?? "");
  await dialog.getByRole("button", { name: "Marcar como pago" }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toContainText(/Paga/u);
}
