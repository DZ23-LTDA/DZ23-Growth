/*
 * Chave de acesso de ponta a ponta, com o servidor real em banco descartável e o autenticador virtual do
 * Chromium. Cada roteiro usa uma pessoa própria. Cancelar o pedido do aparelho é simulado no navegador
 * (o mesmo erro que ele devolve quando a pessoa fecha o pedido); aparelho físico não é provado aqui.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import AxeBuilder from "@axe-core/playwright";
import { expect, type CDPSession, type Page, type TestInfo } from "@playwright/test";

import { test } from "./helpers/jornada";
import { authenticatorCode, confirmationDialog, enrollAuthenticatorInDialog } from "./helpers/confirmacao";
import { F2_ENABLED, F2_SKIP_REASON, blockExternalNetwork, login, openRoute, readRun, type F2User } from "./helpers/f2-aceite";

test.skip(!F2_ENABLED, F2_SKIP_REASON);

const IMAGES = process.env.E2E_CHAVE_IMAGENS;
const SECURITY = "/dashboard/configuracoes?section=seguranca";
const ADD = "Adicionar nova chave de acesso";

type Person = F2User;
function person(testInfo: TestInfo, key: string, company = "chave"): Person {
  const found = (readRun().companies[`${company}-${testInfo.project.name}`]!.users as Record<string, Person>)[key];
  if (!found) throw new Error(`pessoa ${key} não está no arquivo da execução`);
  return found;
}

/** Console limpo: toleram-se só as linhas que o navegador anota nas recusas provocadas; erro 5xx nunca. */
function watchConsole(page: Page) {
  const problems: string[] = [];
  const serverErrors: string[] = [];
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("response", (response) => {
    if (response.status() >= 500) serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`);
  });
  page.on("console", (message) => {
    if (message.type() !== "error" && message.type() !== "warning") return;
    if (/^Failed to load resource/u.test(message.text())) return;
    // O próprio teste bloqueia o service worker (serviceWorkers: "block").
    if (message.text() === "Service Worker registration blocked by Playwright") return;
    problems.push(`${message.type()}: ${message.text()}`);
  });
  return { problems, serverErrors };
}

async function prepare(page: Page) {
  const blocked = await blockExternalNetwork(page.context());
  const watched = watchConsole(page);
  const cdp: CDPSession = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const device = { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } as const;
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: device });
  let current = authenticatorId;
  type Keys = Awaited<ReturnType<typeof saved>>;
  const saved = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId: current })).credentials;
  return {
    ...watched,
    blocked,
    /** Troca o aparelho por um que confere (ou não) a pessoa, levando as mesmas chaves guardadas. */
    async verifiesPerson(verifies: boolean) {
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId: current });
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: current });
      current = (await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { ...device, hasUserVerification: verifies, isUserVerified: verifies } })).authenticatorId;
      for (const credential of credentials) await cdp.send("WebAuthn.addCredential", { authenticatorId: current, credential });
    },
    /**
     * Imita o aparelho que acha a própria chave e responde sem conferir a pessoa: o autenticador virtual só a acha quando o
     * pedido diz qual é. Vale a partir da próxima página aberta.
     */
    async findsKeyWithoutCheck() {
      await page.addInitScript((ids) => {
        const real = navigator.credentials.get.bind(navigator.credentials);
        navigator.credentials.get = (options) => {
          const publicKey = options?.publicKey;
          if (!publicKey || publicKey.allowCredentials?.length) return real(options);
          const allowCredentials = ids.map((id) => ({ type: "public-key" as const, id: Uint8Array.from(atob(id), (char) => char.charCodeAt(0)) }));
          return real({ ...options, publicKey: { ...publicKey, allowCredentials } });
        };
      }, (await saved()).map((credential) => credential.credentialId));
    },
    /** Põe outro aparelho no lugar, com as chaves dadas (nenhuma: aparelho novo), e devolve as do que saiu. */
    async swapDevice(keys: Keys = []): Promise<Keys> {
      const previous = await saved();
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId: current });
      current = (await cdp.send("WebAuthn.addVirtualAuthenticator", { options: device })).authenticatorId;
      for (const credential of keys) await cdp.send("WebAuthn.addCredential", { authenticatorId: current, credential });
      return previous;
    },
  };
}

/** Confere o que a tela mostra agora (sem rolagem lateral, axe) e guarda a imagem, com dados fictícios. */
async function audit(page: Page, testInfo: TestInfo, name: string) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `${name}: sem rolagem lateral` }).toBeLessThanOrEqual(0);
  const inDialog = await page.locator('[role="dialog"], [role="alertdialog"]').count();
  if (inDialog) {
    const overflow = await page.locator('[role="dialog"], [role="alertdialog"]').first().evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow, `${name}: janela sem rolagem lateral`).toBeLessThanOrEqual(0);
  }
  // Os avisos flutuantes somem sozinhos e a animação falseia o contraste.
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 30_000 });
  // Tela em repouso: sem o cursor parado sobre um botão.
  await page.mouse.move(0, 0);
  const axe = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]);
  if (inDialog) axe.include('[role="dialog"], [role="alertdialog"]');
  const result = await axe.analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => `${n.target.join(" ")} [${n.any.map((c) => c.message).join(" ")}]`).join(" | ")}`), `${name}: axe`).toEqual([]);
  if (IMAGES) {
    mkdirSync(IMAGES, { recursive: true });
    await page.screenshot({ path: join(IMAGES, `${testInfo.project.name}-${name}.png`), fullPage: !inDialog, animations: "disabled" });
  }
}

async function signOut(page: Page) {
  await page.context().clearCookies();
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.goto("/auth/login");
}

const PASSWORD_FIRST = "Entrar com senha e chave de acesso";

async function enterWithKey(page: Page, user: Pick<Person, "email">) {
  await page.getByRole("textbox", { name: "E-mail" }).fill(user.email);
  await page.getByRole("button", { name: "Entrar com chave de acesso" }).click();
}

async function inside(page: Page) {
  await expect(page).toHaveURL(/\/dashboard/u);
  await expect(page.locator("h1").first()).toBeVisible();
}

/**
 * Muda de tela sem recarregar, como quem clica no menu: recarregar renova o acesso e a confirmação de
 * identidade desta sessão deixa de valer (regra do servidor).
 */
async function goInside(page: Page, path: string) {
  await page.evaluate((to) => { history.pushState({}, "", to); dispatchEvent(new PopStateEvent("popstate")); }, path);
  await expect(page.locator("h1").first()).toBeVisible();
}

/** Os códigos de recuperação que vêm com a primeira chave, mostrados uma vez. */
async function keepCodes(page: Page): Promise<string[]> {
  const list = page.getByRole("list", { name: "Códigos de recuperação" });
  await expect(list.getByRole("listitem")).toHaveCount(10);
  const codes = (await list.getByRole("listitem").allInnerTexts()).map((code) => code.trim());
  await page.getByRole("button", { name: "Já guardei os códigos" }).click();
  await expect(page.getByText("Restam 10 códigos")).toBeVisible();
  return codes;
}

/** Cadastra uma chave na seção Segurança; no primeiro método a janela pede a senha e a tela entrega os códigos. */
async function addKey(page: Page, user: Person, name: string, options: { asksPassword?: boolean } = { asksPassword: true }): Promise<string[]> {
  await goInside(page, SECURITY);
  await page.getByLabel("Nome da chave de acesso").fill(name);
  await page.getByRole("button", { name: ADD }).click();
  if (options.asksPassword) {
    const dialog = confirmationDialog(page);
    await dialog.getByLabel("Senha atual").fill(user.password);
    await dialog.getByRole("button", { name: "Continuar" }).click();
  }
  await expect(page.getByRole("listitem").filter({ hasText: name })).toContainText("Ainda não usada");
  return options.asksPassword ? keepCodes(page) : [];
}

async function openNewKey(page: Page, name: string) {
  await openRoute(page, "/dashboard/configuracoes?section=api-keys");
  await page.getByRole("button", { name: "Nova API Key" }).click();
  await page.getByRole("dialog").getByRole("textbox").first().fill(name);
  await page.getByRole("button", { name: "Criar chave", exact: true }).click();
}

const noProblems = (watched: { problems: string[]; serverErrors: string[]; blocked: string[] }) => {
  expect(watched.serverErrors, "sem erro do servidor").toEqual([]);
  expect(watched.problems, "console limpo").toEqual([]);
  expect(watched.blocked, "nada para fora").toEqual([]);
};

test("cadastrar, entrar com a chave, confirmar a criação da chave de integração e remover", async ({ page, isMobile }, testInfo) => {
  const watched = await prepare(page);
  const owner = person(testInfo, "dono");
  const keyName = "Aparelho ficticio da dona";

  await login(page, owner);
  await openRoute(page, SECURITY);
  await expect(page.getByRole("heading", { name: "Chaves de acesso" })).toBeVisible();
  await expect(page.getByText(isMobile ? "Dá para salvar neste celular" : "Dá para salvar neste computador")).toBeVisible();
  await expect(page.getByRole("button", { name: ADD })).toBeEnabled();
  await audit(page, testInfo, "01-seguranca-sem-chave");

  // Cancelar o pedido do aparelho: a tela diz o que houve, nada é cadastrado e dá para tentar de novo.
  await page.evaluate(() => {
    const real = navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.create = () => {
      navigator.credentials.create = real;
      return Promise.reject(new DOMException("cancelado", "NotAllowedError"));
    };
  });
  await page.getByLabel("Nome da chave de acesso").fill(keyName);
  await page.getByRole("button", { name: ADD }).press("Enter");
  const first = confirmationDialog(page);
  await expect(first.getByLabel("Senha atual")).toBeFocused();
  await audit(page, testInfo, "02-confirmacao-pede-senha");
  await first.getByLabel("Senha atual").fill(owner.password);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: /cancel/iu })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: keyName })).toHaveCount(0);

  await page.getByRole("button", { name: ADD }).click();
  const row = page.getByRole("listitem").filter({ hasText: keyName });
  await expect(row).toContainText("Ainda não usada");
  await expect(row).toContainText("Só em um aparelho");
  await audit(page, testInfo, "03-codigos-da-primeira-chave");
  await keepCodes(page);
  await audit(page, testInfo, "03-seguranca-com-chave");

  await signOut(page);
  await audit(page, testInfo, "04-entrada");
  await page.evaluate(() => {
    const real = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = () => {
      navigator.credentials.get = real;
      return Promise.reject(new DOMException("cancelado", "NotAllowedError"));
    };
  });
  await enterWithKey(page, owner);
  await expect(page.getByRole("alert").filter({ hasText: /cancel/iu })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Senha", exact: true })).toBeEditable();
  await audit(page, testInfo, "05-entrada-pedido-cancelado");
  await page.getByRole("button", { name: "Entrar com chave de acesso" }).click();
  await inside(page);

  // Com a senha só, a ação sensível pede confirmação; desistir mantém o que foi digitado.
  await signOut(page);
  await login(page, owner);
  await openNewKey(page, "Integracao ficticia");
  const confirmation = confirmationDialog(page);
  await expect(confirmation.getByRole("button", { name: "Confirmar com chave de acesso" })).toBeVisible();
  await audit(page, testInfo, "06-confirmacao-com-chave");
  await page.keyboard.press("Escape");
  await expect(confirmation).toBeHidden();
  const form = page.getByRole("dialog", { name: "Nova API Key" });
  await expect(form.getByRole("textbox").first()).toHaveValue("Integracao ficticia");
  await expect(form.getByRole("button", { name: "Criar chave", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await confirmation.getByRole("button", { name: "Confirmar com chave de acesso" }).press("Enter");
  await expect(page.getByRole("button", { name: "Já salvei" })).toBeVisible();
  await page.getByRole("button", { name: "Já salvei" }).click();

  await openRoute(page, SECURITY);
  await page.getByRole("button", { name: `Remover ${keyName}` }).click();
  const removal = page.getByRole("alertdialog");
  await expect(removal).toContainText("serão encerradas");
  await audit(page, testInfo, "07-remover");
  await removal.getByRole("button", { name: "Remover" }).click();
  // A página foi recarregada depois da última confirmação: remover pede de novo.
  await confirmation.getByRole("button", { name: "Confirmar com chave de acesso" }).click();
  await expect(page.getByRole("button", { name: `Remover ${keyName}` })).toHaveCount(0);
  await expect(page.getByText("Nenhuma chave de acesso")).toBeVisible();
  noProblems(watched);
});

test("chave que não confere a pessoa pede a senha ou um código; cada código de recuperação vale uma vez", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "vendedor");

  await login(page, user);
  const codes = await addKey(page, user, "Aparelho sem PIN ficticio");

  await watched.verifiesPerson(false);
  await watched.findsKeyWithoutCheck();
  await signOut(page);
  await enterWithKey(page, user);
  await page.getByRole("button", { name: "Usar minha senha" }).click();
  await expect(page.getByRole("heading", { name: "Falta a sua senha" })).toBeVisible();
  await audit(page, testInfo, "08-falta-a-senha");
  await page.getByLabel("Senha", { exact: true }).fill("Senha-errada-ficticia-1!");
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Senha incorreta. Tentativas restantes" })).toBeVisible();
  await page.getByLabel("Senha", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await inside(page);

  await goInside(page, SECURITY);
  await expect(page.getByText("Restam 10 códigos")).toBeVisible();
  await audit(page, testInfo, "09-codigos-guardados");

  // Entrada: a chave sem conferência também aceita um código.
  await signOut(page);
  await enterWithKey(page, user);
  await expect(page.getByRole("button", { name: "Usar minha senha" })).toBeVisible();
  await audit(page, testInfo, "10-entrada-pede-codigo");
  await page.getByRole("textbox", { name: "Código de recuperação" }).fill(codes[0]!);
  await page.getByRole("button", { name: "Confirmar código" }).click();
  await inside(page);

  await signOut(page);
  await enterWithKey(page, user);
  await page.getByRole("textbox", { name: "Código de recuperação" }).fill(codes[0]!);
  await page.getByRole("button", { name: "Confirmar código" }).click();
  await expect(page.locator("#totp-error")).toBeVisible();
  await audit(page, testInfo, "11-codigo-ja-usado");
  await page.getByRole("textbox", { name: "Código de recuperação" }).fill(codes[1]!);
  await page.getByRole("button", { name: "Confirmar código" }).click();
  await inside(page);

  // Na confirmação extra vale a mesma regra.
  await signOut(page);
  await watched.verifiesPerson(true);
  await login(page, user);
  await goInside(page, SECURITY);
  await page.getByRole("button", { name: "Gerar novos códigos" }).click();
  await page.getByRole("button", { name: "Gerar novos", exact: true }).click();
  const confirmation = confirmationDialog(page);
  await confirmation.getByLabel("Código de recuperação").fill(codes[1]!);
  await confirmation.getByRole("button", { name: "Confirmar código" }).click();
  await expect(confirmation.getByRole("alert")).toContainText("Código incorreto");
  await confirmation.getByLabel("Código de recuperação").fill(codes[2]!);
  await confirmation.getByRole("button", { name: "Confirmar código" }).click();
  await expect(page.getByRole("list", { name: "Códigos de recuperação" }).getByRole("listitem")).toHaveCount(10);
  noProblems(watched);
});

test("sem método nenhum, liga o aplicativo na própria janela; depois a chave sem conferência pede o código dele", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "dono", "chave2");

  await login(page, user);
  await openNewKey(page, "Integracao da outra empresa");
  await expect(confirmationDialog(page)).toContainText("o que você preencheu continua na tela");
  await enrollAuthenticatorInDialog(page, user);
  // O mesmo pedido continua, com o nome digitado antes da janela.
  await expect(page.getByRole("button", { name: "Já salvei" })).toBeVisible();
  await page.getByRole("button", { name: "Já salvei" }).click();
  await expect(page.getByText("Integracao da outra empresa")).toBeVisible();

  await addKey(page, user, "Aparelho ficticio com codigo", { asksPassword: false });
  await watched.verifiesPerson(false);
  await watched.findsKeyWithoutCheck();
  await signOut(page);
  await enterWithKey(page, user);
  await page.getByLabel("Código de verificação").fill(await authenticatorCode(user.email));
  await page.getByRole("button", { name: "Confirmar código" }).click();
  await inside(page);
  noProblems(watched);
});

test("a chave que o aparelho acha entra sozinha; a que ele não acha entra depois da senha; e-mail sem conta tem a mesma resposta", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "entrada");
  const stranger = { email: `ninguem-${testInfo.project.name}@f2-aceite.test` };
  const optionsAnswer = async (who: Pick<Person, "email">) => {
    const waiting = page.waitForResponse((response) => response.url().endsWith("/passkeys/authentication/options"));
    await enterWithKey(page, who);
    const answer = await waiting;
    const raw = await answer.text();
    const { data, requestId, timestamp } = JSON.parse(raw) as { data: { challenge: string; allowCredentials: unknown[] }; requestId: string; timestamp: string };
    expect(data.allowCredentials).toEqual([]);
    return [String(answer.status()), ...[data.challenge, requestId, timestamp].map((value) => String(value.length)), [data.challenge, requestId, timestamp].reduce((text, value) => text.replaceAll(value, "#"), raw)].join("|");
  };

  await login(page, user);
  await signOut(page);
  // Sem chave no aparelho, com conta e sem conta: a mesma resposta e o mesmo aviso.
  const reference = await optionsAnswer(stranger);
  const notice = page.locator("#passkey-notice");
  await expect(notice).toContainText(PASSWORD_FIRST);
  const withoutKey = await notice.innerText();
  await audit(page, testInfo, "18-aparelho-nao-achou-a-chave");
  expect(await optionsAnswer(user)).toBe(reference);
  await expect(notice).toHaveText(withoutKey);

  await login(page, user);
  await addKey(page, user, "Aparelho ficticio da entrada");
  await signOut(page);
  expect(await optionsAnswer(user), "com chave cadastrada, a resposta é a mesma").toBe(reference);
  await inside(page);

  // O aparelho tem a chave da pessoa, mas o e-mail não tem conta.
  await signOut(page);
  expect(await optionsAnswer(stranger)).toBe(reference);
  await expect(notice).toContainText("Não foi possível entrar com essa chave de acesso");

  // Sem digital, rosto nem PIN: o aparelho não acha a chave sozinho; com a senha antes, acha.
  await watched.verifiesPerson(false);
  expect(await optionsAnswer(user)).toBe(reference);
  await expect(notice).toHaveText(withoutKey);
  const passwordFirst = page.getByRole("button", { name: PASSWORD_FIRST });
  await passwordFirst.click();
  await expect(notice).toContainText("Digite o e-mail e a senha");
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill("Senha-errada-ficticia-1!");
  await passwordFirst.click();
  await expect(notice).toHaveText("E-mail ou senha inválidos.");
  await audit(page, testInfo, "19-senha-primeiro-recusada");
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(user.password);
  await passwordFirst.press("Enter");
  await inside(page);
  // A senha e a chave juntas confirmam quem é para cuidar das próprias chaves.
  await goInside(page, SECURITY);
  await page.getByRole("button", { name: "Gerar novos códigos" }).click();
  await page.getByRole("button", { name: "Gerar novos", exact: true }).click();
  await expect(page.getByRole("list", { name: "Códigos de recuperação" }).getByRole("listitem")).toHaveCount(10);
  noProblems(watched);
});

test("sem senha, a única chave de acesso não pode ser removida", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "vendedor2");
  const keyName = "Unica chave ficticia";

  await login(page, user);
  await addKey(page, user, keyName);
  const changed = await page.request.post(`${readRun().controlUrl}/chave/credencial`, { data: { email: user.email, action: "sem-senha" } });
  expect(changed.ok()).toBe(true);

  await signOut(page);
  await enterWithKey(page, user);
  await inside(page);
  await goInside(page, SECURITY);
  await page.getByRole("button", { name: `Remover ${keyName}` }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remover" }).click();
  await expect(page.getByText(/única forma de entrar/u).first()).toBeVisible();
  await expect(page.getByRole("button", { name: `Remover ${keyName}` })).toBeVisible();
  await audit(page, testInfo, "12-ultima-forma-de-entrar");
  noProblems(watched);
});

test("quem está em duas empresas escolhe uma sem usar a chave outra vez", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "multi");

  await page.goto("/auth/login");
  await page.getByRole("textbox", { name: "E-mail" }).fill(user.email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await page.getByRole("button", { name: /Empresa Um Ficticia/u }).click();
  await inside(page);
  await addKey(page, user, "Aparelho ficticio de duas empresas");

  await signOut(page);
  let asked = 0;
  page.on("request", (request) => { if (request.url().endsWith("/passkeys/authentication/options")) asked += 1; });
  await enterWithKey(page, user);
  await expect(page.getByRole("heading", { name: "Escolha a empresa" })).toBeVisible();
  await audit(page, testInfo, "13-escolha-da-empresa");
  await page.getByRole("button", { name: /Empresa Dois Ficticia/u }).click();
  await inside(page);
  expect(asked, "a chave é pedida uma vez só").toBe(1);
  noProblems(watched);
});

test("com o e-mail por confirmar, a tela explica antes de qualquer tentativa", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "contador");

  await login(page, user);
  const changed = await page.request.post(`${readRun().controlUrl}/chave/credencial`, { data: { email: user.email, action: "email-por-confirmar" } });
  expect(changed.ok()).toBe(true);
  let tried = 0;
  page.on("request", (request) => { if (request.url().includes("/passkeys/registration/")) tried += 1; });
  await openRoute(page, SECURITY);
  await expect(page.getByRole("button", { name: "Receber o link no e-mail" })).toBeVisible();
  await expect(page.getByRole("button", { name: ADD })).toBeDisabled();
  await audit(page, testInfo, "14-email-por-confirmar");
  expect(tried).toBe(0);
  noProblems(watched);
});

test("redefinir a senha suspende as chaves; a pessoa reativa a que reconhece e as outras saem", async ({ page }, testInfo) => {
  const watched = await prepare(page);
  const user = person(testInfo, "revisao");
  const [mine, other] = ["Celular ficticio", "Aparelho ficticio nao reconhecido"];
  const newPassword = "Senha-Ficticia-Nova-2026!";

  async function resetPassword(password: string) {
    const asked = await page.request.post(`${readRun().controlUrl}/chave/credencial`, { data: { email: user.email, action: "link-de-senha" } });
    const { token } = await asked.json() as { token: string };
    await signOut(page);
    await page.goto(`/auth/reset?token=${token}`);
    await page.getByLabel("Nova senha").fill(password);
    await page.getByLabel("Confirmar senha").fill(password);
    await page.getByRole("button", { name: "Redefinir" }).click();
    await expect(page.getByRole("heading", { name: "Revise suas chaves de acesso" })).toBeVisible();
  }

  await login(page, user);
  await addKey(page, user, mine);
  await signOut(page);
  await enterWithKey(page, user);
  await inside(page);
  const myKeys = await watched.swapDevice();
  await addKey(page, user, other, {});

  await resetPassword(newPassword);
  await expect(page.getByRole("listitem")).toHaveCount(2);
  await audit(page, testInfo, "15-revisao-das-chaves");
  const otherKeys = await watched.swapDevice(myKeys);
  await page.getByRole("button", { name: `Reativar ${mine}` }).press("Enter");
  await expect(page.getByRole("listitem").filter({ hasText: mine })).toContainText("Reativada");
  await audit(page, testInfo, "16-revisao-uma-reativada");
  await page.getByRole("button", { name: "Concluir sem a chave que sobrou" }).click();
  await expect(page).toHaveURL(/\/auth\/login/u);
  await enterWithKey(page, user);
  await inside(page);

  // O aparelho que saiu na revisão ainda guarda a chave, mas ela não entra.
  await signOut(page);
  const reactivated = await watched.swapDevice(otherKeys);
  await enterWithKey(page, user);
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(page).toHaveURL(/\/auth\/login/u);

  // Decidir depois: a mesma chave aparece suspensa em Segurança e volta com a senha nova e o aparelho.
  await watched.swapDevice(reactivated);
  const lastPassword = "Senha-Ficticia-Outra-2026!";
  await resetPassword(lastPassword);
  await page.getByRole("button", { name: "Decidir depois" }).click();
  await login(page, { ...user, password: lastPassword });
  await goInside(page, SECURITY);
  await expect(page.getByRole("listitem").filter({ hasText: mine })).toContainText("Suspensa");
  await audit(page, testInfo, "17-seguranca-chave-suspensa");
  await page.getByRole("button", { name: `Reativar ${mine}` }).click();
  const dialog = confirmationDialog(page);
  await dialog.getByLabel("Senha atual").fill(lastPassword);
  await dialog.getByRole("button", { name: "Continuar" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: mine })).not.toContainText("Suspensa");
  noProblems(watched);
});
