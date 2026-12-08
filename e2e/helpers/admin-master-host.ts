import { expect, type Page } from "@playwright/test";

/**
 * ADM-SEP (pedido da dona em 08/12/2026): o Admin Master fica em domínio separado. No app comum,
 * um endereço antigo do painel da plataforma não mostra nada da plataforma: o build de produção
 * leva ao host do admin (adm.*), no caminho equivalente, onde o login é próprio; um build de
 * desenvolvimento mostra a página que explica o endereço.
 */
export async function expectAdminMasterOutsideCommonApp(page: Page, adminPath: string): Promise<void> {
  const escaped = adminPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const onAdminHost = new RegExp(`^https?://adm\\.[^/]+${escaped}(?:[?#]|$)`, "u");
  await expect.poll(() => page.url(), { timeout: 15_000 }).toMatch(
    new RegExp(`${onAdminHost.source}|/(dashboard/administracao|admin-master|admin)(/|$)`, "u"),
  );
  if (onAdminHost.test(page.url())) {
    // F3-FIX7a: asserção POSITIVA no host do admin, sem depender de sessão nele: o painel abre (sessão do admin)
    // ou o login PRÓPRIO do host aparece (sem sessão). Página em branco ou erro não passam.
    await expect(
      page.getByRole("navigation").getByRole("link", { name: "Visão geral" }).or(page.getByLabel("E-mail")).first(),
    ).toBeVisible({ timeout: 15_000 });
  } else {
    await expect(page.getByRole("heading", { name: /Admin Master tem endereço próprio/iu })).toBeVisible();
    // F3-FIX7a: asserção POSITIVA no build de desenvolvimento: o link leva ao host do admin, no caminho equivalente.
    const link = page.getByRole("link", { name: /adm\./u });
    await expect(link).toBeVisible();
    expect(await link.getAttribute("href")).toMatch(onAdminHost);
  }
  // Nenhuma tela da plataforma abre dentro do app comum.
  await expect(page.getByText("Admin Master — acesso restrito")).toHaveCount(0);
  await expect(page.getByRole("navigation").getByText("Super Admin DZ23")).toHaveCount(0);
}
