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
  const devPage = page.getByRole("heading", { name: /Admin Master tem endereço próprio/iu });
  // F3-FIX8: espera o destino FINAL — o host do admin (build de produção) ou a página que explica o endereço (build de
  // desenvolvimento). Antes a regex também aceitava o próprio caminho antigo (/admin-master, /admin…), que é a URL
  // INICIAL: o poll passava na hora, antes do redirect, e a verificação seguinte corria contra o estado errado.
  await expect
    .poll(async () => onAdminHost.test(page.url()) || (await devPage.isVisible()), { timeout: 15_000 })
    .toBe(true);
  // A página que explica o endereço pode aparecer um instante antes do redirecionamento: confere o que ficou na tela.
  await expect(async () => {
    if (onAdminHost.test(page.url())) {
      // F3-FIX7a: asserção POSITIVA no host do admin, sem depender de sessão nele: o painel abre (sessão do admin)
      // ou o login PRÓPRIO do host aparece (sem sessão). Página em branco ou erro não passam.
      await expect(
        page.getByRole("navigation").getByRole("link", { name: "Visão geral" }).or(page.getByLabel("E-mail")).first(),
      ).toBeVisible({ timeout: 15_000 });
    } else {
      await expect(devPage).toBeVisible();
      // F3-FIX7a: asserção POSITIVA no build de desenvolvimento: o link leva ao host do admin, no caminho equivalente.
      const link = page.getByRole("link", { name: /adm\./u });
      await expect(link).toBeVisible();
      expect(await link.getAttribute("href")).toMatch(onAdminHost);
    }
    // Nenhuma tela da plataforma abre dentro do app comum.
    await expect(page.getByText("Admin Master — acesso restrito")).toHaveCount(0);
    await expect(page.getByRole("navigation").getByText("Super Admin DZ23")).toHaveCount(0);
  }).toPass({ timeout: 30_000 });
}
