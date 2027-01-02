import { expect, type Page } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F4_ENABLED,
  F4_SKIP_REASON,
  SCREEN_ERROR_SELECTOR,
  blockExternalNetwork,
  companyFor,
  login,
  openRoute,
  saveEvidence,
  startTrace,
  stopTrace,
  user,
  watchScreenErrors,
} from "./helpers/f4-aceite";
import { SETTINGS_PATH } from "./helpers/f4-fiscal-setup";
import { FISCAL_PATH, expectNoModelWithoutEngine, fiscalTypeLabels } from "./helpers/f4-modelos";

/**
 * F4-M9 passo 3 — modelos SEM motor (NF3e, NFAg, BP-e, GTV-e; DEC-69, REQ-F4-114): a página não os oferece em lugar nenhum (abas,
 * "Mais tipos", configurações fiscais, Vendas, Início e menu) e um `POST` direto à emissão, com a sessão da própria dona, é
 * recusado com 409 FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE — nada chega ao emissor.
 */
const WITHOUT_ENGINE = ["bpe", "nf3e", "nfag", "gtve"] as const;

/** Cabeçalhos de sessão que o próprio app manda à API (o token fica só na memória do navegador; nunca é gravado). */
async function sessionHeaders(page: Page): Promise<Record<string, string>> {
  const seen = page.waitForRequest((request) => request.url().includes("/api/fiscal/") && Boolean(request.headers().authorization));
  await openRoute(page, FISCAL_PATH);
  const headers = (await seen).headers();
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name === "authorization" || /^x-(tenant|company|workspace)/u.test(name)));
}

test.describe("F4-M9 modelos sem motor", () => {
  test.skip(!F4_ENABLED, F4_SKIP_REASON);

  test("NF3e, NFAg, BP-e e GTV-e não aparecem em lugar nenhum e o POST direto é recusado com 409", async ({ page, context }, testInfo) => {
    const company = companyFor("semmotor", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    const summary: Record<string, unknown> = { projeto: testInfo.project.name };
    await login(page, user(company, "dono"));
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);

    await test.step("Notas fiscais (abas e Mais tipos), Configurações fiscais, Vendas e Início: nenhum modelo sem motor", async () => {
      const labels = await fiscalTypeLabels(page);
      await expectNoModelWithoutEngine(page, "Notas fiscais");
      summary.abas = labels;
      // A lista de Integrações não tem modelo fiscal; desde a FIX-O15 (achado A5) ela não busca mais logotipos fora do app.
      for (const path of [SETTINGS_PATH, "/dashboard/vendas", "/dashboard"]) {
        await openRoute(page, path);
        await expect(page.locator("main")).not.toHaveText("");
        await expectNoModelWithoutEngine(page, path);
      }
      summary.paginasConferidas = [FISCAL_PATH, SETTINGS_PATH, "/dashboard/vendas", "/dashboard"];
    });

    await test.step("POST direto com type bpe/nf3e/nfag/gtve → 409 FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE", async () => {
      const headers = await sessionHeaders(page);
      const results: Record<string, { status: number; code: string | null }> = {};
      for (const type of WITHOUT_ENGINE) {
        const response = await page.request.post("/api/fiscal/v2/documents", {
          headers: { ...headers, "content-type": "application/json" },
          // Corpo válido da emissão manual (o mesmo desenho da tela): só o modelo é sem motor.
          data: { type, establishmentId: "00000000-0000-4000-8000-000000000000", manualOperationId: "00000000-0000-4000-8000-000000000001",
            previewHash: "0".repeat(64), idempotencyKey: `m9-sem-motor-${type}-${Date.now()}`,
            manual: { factDate: "2026-12-12", recipientPartyId: null, items: [{ itemId: "item-1", description: "Item SINTETICO", quantity: "1", unitPriceCents: 1000, productId: null }] } },
        });
        const body = await response.json().catch(() => ({})) as { error?: { code?: string }; code?: string };
        results[type] = { status: response.status(), code: body.error?.code ?? body.code ?? null };
      }
      summary.postDireto = results;
      for (const type of WITHOUT_ENGINE) expect(results[type], type).toEqual({ status: 409, code: "FISCAL_DOCUMENT_MODEL_WITHOUT_ENGINE" });
    });

    await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
    const trace = await stopTrace(context, testInfo, "traco", company);
    Object.assign(summary, { errosDeTela: screenErrors, hostsDeForaBloqueados: [...new Set(blocked)] });
    const video = page.video();
    await page.close();
    await saveEvidence(testInfo, "modelos-sem-motor", [trace, ...(video ? [await video.path()] : [])], summary);
    expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
    expect(summary.hostsDeForaBloqueados, "nenhum pedido para fora").toEqual([]);
  });
});
