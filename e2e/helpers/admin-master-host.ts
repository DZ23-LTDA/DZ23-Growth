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
  if (!onAdminHost.test(page.url())) {
    await expect(page.getByRole("heading", { name: /Admin Master tem endereço próprio/iu })).toBeVisible();
  }
  // Nenhuma tela da plataforma abre dentro do app comum.
  await expect(page.getByText("Admin Master — acesso restrito")).toHaveCount(0);
  await expect(page.getByRole("navigation").getByText("Super Admin DZ23")).toHaveCount(0);
}
