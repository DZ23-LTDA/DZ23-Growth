import { expect } from "@playwright/test";

import { test } from "./helpers/jornada";
import {
  F3_ENABLED,
  F3_SKIP_REASON,
  blockExternalNetwork,
  companyFor,
  dbSelect,
  expectCleanRun,
  login,
  openRoute,
  readRun,
  saveEvidence,
  sessionHeaders,
  startTrace,
  stopTrace,
  watchScreenErrors,
} from "./helpers/f3-aceite";

/**
 * F3-J2 passo 6 — legado, tudo local e de verdade.
 *
 * A pilha grava, para a empresa deste spec, registros ANTIGOS do financeiro em workspace_records (o banco aceita só
 * do migrador depois do corte) — no formato do app antigo e no da ferramenta de agente — e três inválidos (valor não
 * numérico, sem vencimento, valor zero); e copia para o razão pela MESMA função da migração
 * (dz23_private.f3_sync_legacy_finance + f3_c3_write_report, o passo 1 da 20261203001900). Divergência do plano: a
 * empresa nasce depois das migrações (o seed usa o código atual), então a cópia roda pela função e não dentro do
 * arquivo de migração — o SQL é o mesmo.
 * Confere: os 4 títulos válidos aparecem no Financeiro com os mesmos valores (R$ 321,45, R$ 250,75, R$ 123,45 e
 * R$ 99,90), marcados "Sistema antigo"; o relatório "Do sistema antigo" lista os 3 inválidos com o motivo e põe os
 * 4 que vieram com aviso à parte ("Vieram, mas confira", sem mandar lançar de novo); `GET /api/finance` → 410.
 */
const VALID = [
  { tab: "A receber", description: "Consultoria antiga legado", amount: "R$ 321,45" },
  { tab: "A receber", description: "Cobrança criada pelo agente legado", amount: "R$ 250,75" },
  { tab: "A pagar", description: "Conta de luz antiga legado", amount: "R$ 123,45" },
  { tab: "A pagar", description: "Fornecedor X agente legado", amount: "R$ 99,90" },
] as const;
const INVALID = ["Valor estranho legado", "Sem vencimento legado", "Valor zero legado"] as const;

test.describe("F3-J2 legado do financeiro", () => {
  test.skip(!F3_ENABLED, F3_SKIP_REASON);

  test("títulos antigos (inclusive do agente) no Financeiro com os mesmos valores; \"O que não veio\" lista os inválidos; GET /api/finance 410", async ({ page, context }, testInfo) => {
    const company = companyFor("legado", testInfo);
    const blocked = await blockExternalNetwork(context);
    const screenErrors = await watchScreenErrors(page);
    await login(page, company.users.dono);
    await startTrace(context, `${testInfo.title} (${testInfo.project.name})`);
    const legacy = readRun().legacy[testInfo.project.name]!;
    const summary: Record<string, unknown> = { copia: legacy.counts };

    await test.step("os 4 títulos válidos estão no Financeiro, com os mesmos valores e a marca \"Sistema antigo\"", async () => {
      expect(legacy.counts?.migratedNow).toBe(4);
      for (const tab of ["A receber", "A pagar"] as const) {
        await openRoute(page, "/dashboard/financeiro");
        await page.getByRole("tab", { name: tab }).click();
        const panel = page.getByRole("tabpanel", { name: tab });
        for (const title of VALID.filter((item) => item.tab === tab)) {
          const row = panel.getByRole(testInfo.project.name === "chromium" ? "row" : "article").filter({ hasText: title.description });
          await expect(row).toContainText(title.amount);
          await expect(row).toContainText("Sistema antigo");
        }
      }
      // Os mesmos ids do registro antigo (a cópia guarda o id) e o valor em centavos.
      const rows = await dbSelect<{ id: string; amount: string }>(page, company.key,
        "select i.id::text, i.amount_cents::text as amount from public.fin_installments i where i.legacy_source = 'workspace' order by i.amount_cents");
      summary.parcelasCopiadas = rows.map((row) => row.amount);
      expect(rows.map((row) => row.amount)).toEqual(["9990", "12345", "25075", "32145"]);
      for (const key of ["app-receber", "app-pagar", "agente-receber", "agente-pagar"]) expect(rows.map((row) => row.id)).toContain(legacy.ids[key]);
    });

    await test.step("\"Do sistema antigo\": os 3 inválidos com o motivo; os que vieram com aviso ficam à parte", async () => {
      await openRoute(page, "/dashboard/configuracoes/financeiro");
      await page.getByRole("tab", { name: "Do sistema antigo" }).click();
      const panel = page.getByRole("tabpanel", { name: "Do sistema antigo" });
      await expect(panel.getByText("3 registros do financeiro antigo não vieram.")).toBeVisible();
      const missing = panel.getByRole("region", { name: "Título (conta a receber ou a pagar)" });
      for (const description of INVALID) await expect(missing).toContainText(description);
      await expect(missing).toContainText("Valor não numérico");
      await expect(missing).toContainText("Título sem vencimento");
      await expect(missing).toContainText("Título com valor zero");
      for (const title of VALID) await expect(missing).not.toContainText(title.description);
      const came = panel.getByRole("region", { name: "Vieram, mas confira" });
      for (const title of VALID) await expect(came).toContainText(title.description);
      await expect(came).not.toContainText("Lance o título de novo");
    });

    await test.step("GET /api/finance (rota antiga) responde 410", async () => {
      const headers = await sessionHeaders(page);
      const response = await page.request.get(`${readRun().apiUrl}/api/finance`, { headers });
      summary.rotaAntiga = { status: response.status(), corpo: (await response.text()).slice(0, 300) };
      expect(response.status()).toBe(410);
    });

    const trace = await stopTrace(context, testInfo, "migracao-legado", company);
    const video = await page.video()?.path();
    expectCleanRun(screenErrors, blocked);
    await saveEvidence(testInfo, "migracao-legado", [trace, ...(video ? [video] : [])], summary);
  });
});
