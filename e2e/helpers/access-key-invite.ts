import { expect, type Page } from "@playwright/test";

/** No primeiro acesso, o convite da chave de acesso vem entre o cadastro e o Início: a pessoa pode deixar para depois. */
export async function skipAccessKeyInvite(page: Page): Promise<void> {
  const invite = page.getByRole("region", { name: "Criar chave de acesso" });
  await expect(invite).toBeVisible({ timeout: 30_000 });
  await invite.getByRole("button", { name: "Agora não" }).click();
}
