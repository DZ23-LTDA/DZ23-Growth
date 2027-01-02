import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  dbSelect,
  forceProviderRule,
  issueRequests,
  login,
  openRoute,
  runFiscalWorker,
  saveEvidence,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
  type F4Company,
} from "./helpers/f4-aceite";
import { CUSTOMER_NAME, createMesaSale, createSalesFixtures, saleDialog } from "./helpers/f4-comercio";
import { SETTINGS_PATH, configureFiscal, connectSecrets } from "./helpers/f4-fiscal-setup";
import { openNote, previewDialog, receiveSaleInstallment, waitNoteStatus } from "./helpers/f4-notas";

/**
 * F4-J2 passo 2 — "Reenvio idempotente não duplica", contra o simulador do open_notas_br (regras de teste por referência,
 * aplicadas pela porta de controle na referência determinística da tentativa — a mesma conta do backend):
 *   1. clique duplo em "Confirmar e emitir" → UMA nota e UM pedido de emissão no emissor;
 *   2. referência com `QUEDA` (o emissor autoriza e a conexão cai sem resposta) → "Situação incerta" → a rotina de
 *      reconsulta (`worker:fiscal -- --once --job=reconsulta-fiscal`) resolve para "Autorizada" sem segundo pedido;
 *   3. referência com `REJ` → "Rejeitada" → "Corrigir e reenviar" → tentativa 2 autorizada; a 1 fica "Rejeitada";
 *   4. emissão automática ligada pela dona (prévia + texto da autorização + confirmação) → pagamento da parcela → UMA nota;
 *      o mesmo job duas vezes (`--job=emissao-automatica`) → nenhuma nota nova.
 */
const CUSTOMER = new RegExp(CUSTOMER_NAME, "iu");

async function saleId(page: Page, company: F4Company, number: string): Promise<string> {
  const rows = await dbSelect<{ id: string }>(page, company, "SELECT id FROM public.sales_documents WHERE kind = 'venda' AND number = $1", [Number(number)]);
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

async function notesOf(page: Page, company: F4Company, originId: string) {
  return dbSelect<{ id: string; attempt: number; canonical_status: string; reference: string }>(page, company,
    "SELECT id, attempt, canonical_status, reference FROM public.fiscal_documents WHERE origin_kind = 'venda' AND origin_id = $1 ORDER BY attempt", [originId]);
}

async function postsFor(page: Page, company: F4Company, reference: string): Promise<number> {
  return (await issueRequests(page, company)).openNotas.filter((request) => request.ref === reference).length;
}

async function openSaleAndPreview(page: Page, saleNumber: string) {
  await openRoute(page, "/dashboard/vendas?aba=vendas");
  await page.getByText(CUSTOMER).first().click();
  const sale = saleDialog(page, saleNumber);
  await sale.getByRole("button", { name: "Emitir nota" }).click();
  const preview = previewDialog(page, "NF-e");
  await expect(preview.getByRole("button", { name: "Confirmar e emitir" })).toBeEnabled();
  return preview;
}

test.describe("F4-J2 reenvio idempotente não duplica", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("clique duplo, queda de conexão, rejeição e emissão automática: nenhuma nota em dobro", async ({ page, context, isMobile }, testInfo) => {
    const company = companyFor("idempotencia", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, user(company, "dono"));
    await configureFiscal(page, company);
    await connectSecrets(page, company, { csc: false });
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    await createSalesFixtures(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };

    await test.step("clique duplo em Confirmar e emitir → uma nota, um pedido", async () => {
      const number = await createMesaSale(page);
      await page.keyboard.press("Escape");
      const id = await saleId(page, company, number);
      const preview = await openSaleAndPreview(page, number);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).dblclick();
      await expect(preview.getByRole("status", { name: "Situação da nota" })).toContainText("Autorizada", { timeout: 60_000 });
      const notes = await notesOf(page, company, id);
      expect(notes).toHaveLength(1);
      expect(await postsFor(page, company, notes[0]!.reference)).toBe(1);
      summary.cliqueDuplo = { venda: number, notas: notes.length, pedidosAoEmissor: 1 };
    });

    await test.step("QUEDA → Situação incerta → reconsulta resolve sem segunda nota", async () => {
      const number = await createMesaSale(page);
      await page.keyboard.press("Escape");
      const id = await saleId(page, company, number);
      const reference = await forceProviderRule(page, company, { originKind: "venda", originId: id, type: "nfe", attempt: 1, rule: "QUEDA" });
      const preview = await openSaleAndPreview(page, number);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      const progress = preview.getByRole("status", { name: "Situação da nota" });
      await expect(progress).toContainText(/Situação incerta/u, { timeout: 60_000 });
      const [note] = await notesOf(page, company, id);
      expect(note!.reference).toBe(reference);
      const worker = await runFiscalWorker(page, company, "reconsulta-fiscal");
      await waitNoteStatus(page, note!.id, /Autorizada/u);
      const after = await notesOf(page, company, id);
      expect(after).toHaveLength(1);
      expect(after[0]!.canonical_status).toBe("autorizada");
      expect(await postsFor(page, company, reference)).toBe(1);
      summary.queda = { venda: number, notas: after.length, pedidosAoEmissor: 1, rodadasDoWorker: worker.ticks.length };
    });

    await test.step("REJ → Rejeitada → Corrigir e reenviar → tentativa 2 autorizada; a 1 fica Rejeitada", async () => {
      const number = await createMesaSale(page);
      await page.keyboard.press("Escape");
      const id = await saleId(page, company, number);
      await forceProviderRule(page, company, { originKind: "venda", originId: id, type: "nfe", attempt: 1, rule: "REJ" });
      const preview = await openSaleAndPreview(page, number);
      await preview.getByRole("button", { name: "Confirmar e emitir" }).click();
      await expect(preview.getByRole("status", { name: "Situação da nota" })).toContainText(/Rejeitada/u, { timeout: 60_000 });
      const [first] = await notesOf(page, company, id);
      await preview.getByRole("button", { name: "Fechar" }).first().click();
      await openNote(page, first!.id);
      await expect(page.locator("main")).toContainText("Motivo informado pelo emissor");
      await page.getByRole("group", { name: "Ações da nota" }).getByRole("button", { name: "Corrigir e reenviar" }).click();
      const again = previewDialog(page, "NF-e");
      await again.getByRole("button", { name: "Confirmar e emitir" }).click();
      await expect(again.getByRole("status", { name: "Situação da nota" })).toContainText("Autorizada", { timeout: 60_000 });
      const notes = await notesOf(page, company, id);
      expect(notes.map((note) => [note.attempt, note.canonical_status])).toEqual([[1, "rejeitada"], [2, "autorizada"]]);
      expect(notes[1]!.reference).not.toBe(notes[0]!.reference);
      await again.getByRole("button", { name: "Fechar" }).first().click();
      await openNote(page, notes[1]!.id);
      await expect(page.locator("main")).toContainText("Tentativa nº 2");
      await openNote(page, notes[0]!.id);
      await expect(page.locator("main")).toContainText(/Rejeitada/u);
      summary.rejeicao = { venda: number, tentativas: notes.map((note) => ({ tentativa: note.attempt, situacao: note.canonical_status })) };
    });

    await test.step("emissão automática ligada pela dona → pagamento → uma nota; o job duas vezes não cria outra", async () => {
      await openRoute(page, SETTINGS_PATH);
      const section = page.locator("#emissao-automatica");
      await section.getByRole("button", { name: "Ligar a emissão automática" }).click();
      const dialog = page.getByRole("dialog", { name: "Ligar a emissão automática" });
      await dialog.getByLabel("Ao receber o pagamento").check();
      await dialog.getByLabel("NF-e (produtos)").check();
      await dialog.getByRole("button", { name: "Ver o texto da autorização" }).click();
      await expect(dialog.getByRole("region", { name: "Texto da autorização" })).toBeVisible();
      await dialog.getByLabel("Li o texto acima e concordo em ligar a emissão automática.").check();
      await dialog.getByRole("button", { name: "Confirmar e ligar" }).click();
      await expect(dialog).toBeHidden();
      await expect(section).toContainText("Emissão automática ligada.");

      const number = await createMesaSale(page);
      await page.keyboard.press("Escape");
      const id = await saleId(page, company, number);
      expect(await notesOf(page, company, id)).toHaveLength(0);
      await receiveSaleInstallment(page, isMobile, number);
      // A rotina só lê eventos gravados há mais de 2 minutos (folga para transação lenta, AUTO_ISSUE_EVENT_GRACE_MS): o relógio
      // do processo do worker anda 3 minutos (no ar, a rotina roda a cada poucos minutos).
      const later = () => new Date(Date.now() + 3 * 60_000).toISOString();
      const first = await runFiscalWorker(page, company, "emissao-automatica", later());
      await expect.poll(async () => (await notesOf(page, company, id)).length).toBe(1);
      const second = await runFiscalWorker(page, company, "emissao-automatica", later());
      const notes = await notesOf(page, company, id);
      expect(notes).toHaveLength(1);
      expect(await postsFor(page, company, notes[0]!.reference)).toBe(1);
      const standing = await dbSelect<{ standing_approval_id: string | null }>(page, company, "SELECT standing_approval_id FROM public.fiscal_documents WHERE id = $1", [notes[0]!.id]);
      expect(standing[0]!.standing_approval_id, "a nota automática grava a autorização permanente").not.toBeNull();
      summary.emissaoAutomatica = { venda: number, notas: notes.length, situacao: notes[0]!.canonical_status, rodadas: [first.ticks.length, second.ticks.length] };
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "idempotencia-incerteza", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
