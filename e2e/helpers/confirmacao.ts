/*
 * A janela "Confirme que é você" respondida como uma pessoa responde, sem atalho no produto: com a chave de
 * acesso, ou ligando o aplicativo autenticador com a chave mostrada na tela (os códigos são calculados aqui
 * como o aplicativo do celular calcula, RFC 6238).
 */
import { createHmac } from "node:crypto";

import { expect, type CDPSession, type Locator, type Page } from "@playwright/test";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const apps = new Map<string, { secret: string; lastStep: number }>();

function codeFor(secret: string, step: number): string {
  let bits = "";
  for (const char of secret.replace(/=+$/u, "").toUpperCase()) bits += BASE32.indexOf(char).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/gu) ?? []).map((byte) => Number.parseInt(byte, 2)));
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** O código que o aplicativo desta pessoa mostra agora; um código já usado não volta, então espera o próximo. */
export async function authenticatorCode(email: string): Promise<string> {
  const app = apps.get(email);
  if (!app) throw new Error("aplicativo autenticador ainda não ligado nesta execução");
  for (;;) {
    const now = Math.floor(Date.now() / 30_000);
    const step = Math.max(now, app.lastStep + 1);
    // O servidor aceita um passo à frente, o mesmo desencontro de relógio de um celular.
    if (step <= now + 1) {
      app.lastStep = step;
      return codeFor(app.secret, step);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

export const confirmationDialog = (page: Page): Locator => page.getByRole("dialog", { name: "Confirme que é você" });

/** Conta sem nenhum método: senha, aplicativo autenticador, códigos e o próximo código. */
export async function enrollAuthenticatorInDialog(page: Page, user: { email: string; password: string }): Promise<void> {
  const dialog = confirmationDialog(page);
  const password = dialog.getByLabel("Senha atual");
  await expect(password).toHaveAttribute("type", "password");
  await password.fill(user.password);
  await dialog.getByRole("button", { name: "Continuar" }).click();
  await dialog.getByRole("button", { name: "Usar aplicativo autenticador" }).click();
  const secret = (await dialog.locator("code").innerText()).trim();
  apps.set(user.email, { secret, lastStep: 0 });
  await dialog.getByLabel("Código do aplicativo", { exact: true }).fill(await authenticatorCode(user.email));
  await dialog.getByRole("button", { name: "Ligar o aplicativo" }).click();
  await dialog.getByRole("button", { name: "Já guardei os códigos" }).click();
  await dialog.getByLabel("Próximo código").fill(await authenticatorCode(user.email));
  await dialog.getByRole("button", { name: "Confirmar código" }).click();
  await expect(dialog).toBeHidden();
}

const credentialsOf = async (cdp: CDPSession, authenticatorId: string) => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials;
type DeviceCredential = Awaited<ReturnType<typeof credentialsOf>>[number];
/** O "celular" de cada pessoa: as chaves de acesso que ela já criou nesta execução. */
const devices = new Map<string, DeviceCredential[]>();

/**
 * Depois de uma ação sensível: se a janela aparecer, a pessoa confirma com a chave de acesso (e, se ainda não
 * tem nenhuma, prova a senha e cria). O autenticador é o virtual do Chromium. A chave de acesso não muda a
 * entrada por senha, então os logins seguintes do roteiro continuam como antes. Se a confirmação desta
 * sessão ainda vale, segue sem janela. `done` é o que aparece quando a ação termina.
 */
export async function confirmIfAsked(page: Page, user: { email: string; password: string }, done: Locator): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  for (const credential of devices.get(user.email) ?? []) await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  try {
    const dialog = confirmationDialog(page);
    await expect(dialog.or(done).first()).toBeVisible();
    if (!(await dialog.isVisible())) return;
    const password = dialog.getByLabel("Senha atual");
    if (await password.isVisible()) {
      await expect(password).toHaveAttribute("type", "password");
      await password.fill(user.password);
      await dialog.getByRole("button", { name: "Continuar" }).click();
      await dialog.getByRole("button", { name: "Criar chave de acesso" }).click();
      // A primeira chave traz os códigos de recuperação, mostrados uma vez.
      await dialog.getByRole("button", { name: "Já guardei os códigos" }).click();
    }
    await dialog.getByRole("button", { name: "Confirmar com chave de acesso" }).click();
    await expect(dialog).toBeHidden();
  } finally {
    devices.set(user.email, await credentialsOf(cdp, authenticatorId));
    await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
    await cdp.detach();
  }
}
