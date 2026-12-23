import { expect, test, type BrowserContext, type Locator, type Page, type TestInfo } from "@playwright/test";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { missionSetFor } from "../backend/shared/src/onboarding-missions";
import { MISSION_CATALOG } from "../src/app/modules/missions";
import { CNPJ_COMERCIO, CNPJ_SERVICOS } from "./stubs/cnpj-stub.mjs";

/**
 * F1-J2 — primeiro uso sem treinamento, ponta a ponta, tudo local e de verdade.
 *
 * Cada jornada começa com uma pessoa nova que se cadastra pelo próprio app (teste grátis do
 * checkout público → página do Stripe de teste local → webhook assinado → e-mail de primeiro
 * acesso na caixa local → cria a senha → entra → configuração inicial), sem abrir nenhuma ajuda.
 * O backend, o banco e o app são os reais; falsos são só os provedores de fora (CNPJ, Stripe,
 * Resend), servidos em 127.0.0.1 pela pilha do playwright.first-use.config.ts.
 *
 * Em cada jornada: tempo do cadastro até a primeira missão feita pela pessoa < 3 min, nenhum
 * `ScreenState kind="error"` na tela em momento nenhum e nenhum pedido a host de fora.
 *
 * O traço é gravado em duas partes, SEM o trecho em que a senha é digitada (criar senha e entrar):
 * o Playwright guarda o texto digitado e o corpo dos pedidos, e a senha não vai para a evidência.
 */
const enabled = process.env.E2E_FIRST_USE === "1";
const MAILBOX = "http://127.0.0.1:59444/mailbox";
const THREE_MINUTES = 3 * 60 * 1000;
const EVIDENCE_DIR = process.env.E2E_FIRST_USE_EVIDENCE;
const HELP_URL = /ajuda|help|suporte|wa\.me|mailto:|\/docs|central-de-ajuda/iu;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Erro de tela do `ScreenState`/`StateShell`: o único `role="alert"` com `aria-live="assertive"` e título. */
const SCREEN_ERROR_SELECTOR = 'div[role="alert"][aria-live="assertive"]:has(h1, h2, h3, h4)';

type Journey = {
  key: "comercio" | "servicos" | "misto";
  companyName: string;
};

function uniqueEmail(key: string, project: string): string {
  return `j2-${key}-${project}-${Date.now().toString(36)}@primeiro-uso.test`;
}

function randomPassword(): string {
  // Só desta execução; nunca vai para log, traço nem relatório.
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return `J2-${Buffer.from(bytes).toString("base64url")}!9a`;
}

/** Observa a tela inteira: qualquer erro de ScreenState que apareça, mesmo por um instante, é registrado. */
async function watchScreenErrors(page: Page, found: string[]) {
  await page.exposeFunction("__j2ReportScreenError", (title: string, url: string) => {
    found.push(`${url} → ${title}`);
  });
  await page.addInitScript((selector) => {
    const seen = new WeakSet<Element>();
    const scan = () => {
      for (const element of Array.from(document.querySelectorAll(selector))) {
        if (seen.has(element)) continue;
        seen.add(element);
        const title = element.querySelector("h1, h2, h3, h4")?.textContent ?? "(sem título)";
        void (window as unknown as { __j2ReportScreenError: (t: string, u: string) => void }).__j2ReportScreenError(title, location.pathname + location.search);
      }
    };
    new MutationObserver(scan).observe(document, { childList: true, subtree: true });
    document.addEventListener("DOMContentLoaded", scan);
  }, SCREEN_ERROR_SELECTOR);
}

/** Nada sai da máquina: pedido a host de fora é abortado e anotado. */
async function blockExternalNetwork(context: BrowserContext, blocked: string[]) {
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "data:" || url.protocol === "blob:" || LOCAL_HOSTS.has(url.hostname)) return route.continue();
    blocked.push(url.host);
    return route.abort("blockedbyclient");
  });
}

/**
 * Traço em partes: `pause()` antes de digitar a senha, `resume()` depois de entrar. Cada parte é
 * uma gravação separada (`tracing.start` → `tracing.stop`): com `stopChunk` o registro de rede
 * continuava e o corpo do login (com a senha) ia para a parte seguinte.
 */
async function startTrace(context: BrowserContext, testInfo: TestInfo) {
  const parts: string[] = [];
  let open = false;
  const begin = async () => {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false, title: `${testInfo.title} — parte ${parts.length + 1}` });
    open = true;
  };
  const end = async () => {
    if (!open) return;
    const path = testInfo.outputPath(`traco-parte-${parts.length + 1}.zip`);
    await context.tracing.stop({ path });
    parts.push(path);
    open = false;
  };
  await begin();
  return {
    pause: end,
    resume: begin,
    async stop() {
      await end();
      return parts;
    },
  };
}

/** Lê todas as entradas de um .zip (formato do traço do Playwright) e diz se alguma contém `needle`. */
function zipContains(path: string, needle: string): boolean {
  const zip = readFileSync(path);
  const target = Buffer.from(needle, "utf8");
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  if (eocd < 0) throw new Error(`zip inválido: ${path}`);
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  for (let index = 0; index < count; index += 1) {
    const method = zip.readUInt16LE(offset + 10);
    const compressedSize = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extraLength = zip.readUInt16LE(offset + 30);
    const commentLength = zip.readUInt16LE(offset + 32);
    const localOffset = zip.readUInt32LE(offset + 42);
    const dataStart = localOffset + 30 + zip.readUInt16LE(localOffset + 26) + zip.readUInt16LE(localOffset + 28);
    const raw = zip.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    if (data.includes(target)) return true;
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return false;
}

function mainMenuNav(page: Page, isMobile: boolean): Locator {
  return isMobile ? page.getByRole("navigation", { name: "Atalhos" }) : page.getByRole("navigation", { name: "Menu principal" });
}

async function firstMenuItemAfterHome(page: Page, isMobile: boolean): Promise<string> {
  const names = await mainMenuNav(page, isMobile).getByRole("link").allInnerTexts();
  const cleaned = names.map((name) => name.trim().split("\n")[0]!.trim()).filter((name) => name && name !== "Início");
  return cleaned[0] ?? "";
}

/** Cadastro pelo app até o link de primeiro acesso (traço ligado). */
async function signUp(page: Page, email: string, journey: Journey) {
  await page.goto("/auth/register");
  await page.getByRole("link", { name: /^Essencial/u }).click();
  await expect(page.getByRole("heading", { level: 1, name: /Teste o Essencial com 14 dias grátis/u })).toBeVisible();
  await page.getByRole("textbox", { name: "Seu nome" }).fill(`Dona ${journey.key}`);
  await page.getByRole("textbox", { name: "E-mail de acesso" }).fill(email);
  await page.getByRole("textbox", { name: "Nome da empresa" }).fill(journey.companyName);
  await page.getByRole("checkbox", { name: /Termos de Uso/u }).check();
  await page.getByRole("checkbox", { name: /Política de Privacidade/u }).check();
  await page.getByRole("button", { name: "Começar teste grátis" }).click();

  // Página do Stripe de teste (local): 14 dias grátis, sem cartão.
  await expect(page).toHaveURL(/127\.0\.0\.1:59444|localhost:59444/u);
  await page.getByRole("button", { name: "Começar teste grátis" }).click();
  await expect(page).toHaveURL(/\/checkout\/success/u);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

  // Caixa de e-mail local: o link de primeiro acesso que o backend mandou.
  let link = "";
  await expect.poll(async () => {
    const response = await page.request.get(`${MAILBOX}?to=${encodeURIComponent(email)}`);
    const messages = (await response.json()) as Array<{ text: string }>;
    link = /https?:\/\/\S+\/onboarding\/first-login\?token=\S+/u.exec(messages.at(-1)?.text ?? "")?.[0] ?? "";
    return link;
  }, { timeout: 30_000, message: "e-mail de primeiro acesso" }).not.toBe("");
  return link;
}

/** Cria a senha e entra (FORA do traço). */
async function createPasswordAndLogin(page: Page, link: string, email: string, password: string) {
  await page.goto(link);
  await page.getByRole("textbox", { name: "Nova senha" }).fill(password);
  await page.getByRole("textbox", { name: "Confirmar senha" }).fill(password);
  await page.getByRole("button", { name: "Criar senha e continuar" }).click();
  await expect(page).toHaveURL(/\/auth\/login/u);
  await page.getByRole("textbox", { name: "E-mail" }).fill(email);
  await page.getByRole("textbox", { name: "Senha", exact: true }).fill(password);
  await page.getByRole("button", { name: "Entrar", exact: true }).click();
  await expect(page).toHaveURL(/\/onboarding$/u);
  await expect(page.getByRole("heading", { level: 1, name: "Configuração inicial" })).toBeVisible();
  // Sai da tela de login antes de voltar a gravar.
  await page.getByRole("region", { name: "Sua empresa" }).waitFor();
}

async function lookUpCnpj(page: Page, cnpj: string) {
  const region = page.getByRole("region", { name: "Sua empresa" });
  await region.getByRole("textbox", { name: "CNPJ" }).fill(cnpj);
  await region.getByRole("button", { name: "Buscar dados pelo CNPJ" }).click();
  await expect(region.getByRole("status", { name: "Situação da consulta do CNPJ" })).toContainText("Dados encontrados");
  await region.getByRole("button", { name: "Continuar" }).click();
}

async function finishOnboarding(page: Page, branchTitle: string) {
  const ready = page.getByRole("region", { name: "Pronto" });
  await expect(ready).toContainText(branchTitle);
  await ready.getByRole("button", { name: "Concluir e ir para o Início" }).click();
  await expect(page).toHaveURL(/\/dashboard$/u);
  await expect(page.getByText("Empresa não identificada")).toHaveCount(0);
}

function missionsPanel(page: Page): Locator {
  return page.getByRole("region", { name: "Primeiros passos" });
}

/** O Início mostra exatamente as missões do ramo, na ordem do servidor. */
async function expectMissionsOf(page: Page, branch: "comercio" | "servicos" | "misto") {
  const expected = missionSetFor(branch).map((id) => MISSION_CATALOG[id].title);
  const items = missionsPanel(page).getByRole("list", { name: "Missões" }).getByRole("listitem");
  await expect(items).toHaveCount(expected.length);
  for (const [index, title] of expected.entries()) {
    await expect(items.nth(index)).toContainText(title);
  }
}

/** Salva o cadastro novo: o formulário fecha e a ficha da pessoa abre com o nome dela (F2). */
async function saveNewPerson(page: Page, dialog: Locator, name: string) {
  await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("dialog", { name })).toBeVisible();
}

async function expectMissionDone(page: Page, title: string) {
  const item = missionsPanel(page).getByRole("listitem").filter({ hasText: title });
  await expect(item).toContainText("Feito");
}

async function saveEvidence(testInfo: TestInfo, journey: Journey, parts: string[], summary: Record<string, unknown>) {
  if (!EVIDENCE_DIR) return;
  const dir = join(EVIDENCE_DIR, `${journey.key}-${testInfo.project.name}`);
  mkdirSync(dir, { recursive: true });
  parts.forEach((path, index) => copyFileSync(path, join(dir, `traco-parte-${index + 1}.zip`)));
  writeFileSync(join(dir, "resumo.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

test.describe("F1-J2 primeiro uso sem treinamento", () => {
  test.skip(!enabled, "Rode com: npx playwright test -c playwright.first-use.config.ts");

  const journeys: Journey[] = [
    { key: "comercio", companyName: "Loja da Jornada A" },
    { key: "servicos", companyName: "Escritório da Jornada B" },
    { key: "misto", companyName: "Lanchonete da Jornada C" },
  ];

  for (const journey of journeys) {
    test(`(${journey.key}) cadastro → configuração → primeira missão`, async ({ page, context, isMobile }, testInfo) => {
      const screenErrors: string[] = [];
      const blockedHosts: string[] = [];
      const visited: string[] = [];
      await blockExternalNetwork(context, blockedHosts);
      await watchScreenErrors(page, screenErrors);
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) visited.push(frame.url());
      });

      const email = uniqueEmail(journey.key, testInfo.project.name);
      const password = randomPassword();
      const trace = await startTrace(context, testInfo);
      const startedAt = Date.now();
      let firstMissionMs = Number.NaN;

      const link = await signUp(page, email, journey);
      await trace.pause();
      await createPasswordAndLogin(page, link, email, password);
      await trace.resume();

      // JUNCAO-W7: o login já traz a empresa (antes ficava "Empresa não identificada" até recarregar).
      await expect(page.getByText("Empresa não identificada")).toHaveCount(0);

      if (journey.key === "comercio") {
        await lookUpCnpj(page, CNPJ_COMERCIO);
        const suggestion = page.getByRole("region", { name: "Sugestão para a sua empresa" });
        await expect(suggestion).toContainText("Comércio · Minimercado");
        await suggestion.getByRole("button", { name: "Confirmar" }).click();
        await finishOnboarding(page, "Comércio · Minimercado");
        await expectMissionsOf(page, "comercio");

        // N e C: o atalho da paleta "Novo registro" abre o cadastro de cliente.
        await page.getByRole("heading", { level: 1 }).click();
        await page.keyboard.press("n");
        await page.keyboard.press("c");
        const dialog = page.getByRole("dialog", { name: "Novo cliente" });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("textbox", { name: /^Nome/u }).fill("Primeiro Cliente da Jornada");
        await dialog.getByRole("textbox", { name: "Telefone" }).fill("11987654321");
        await saveNewPerson(page, dialog, "Primeiro Cliente da Jornada");

        await page.goto("/dashboard");
        await expectMissionDone(page, MISSION_CATALOG.primeiro_cliente.title);
        firstMissionMs = Date.now() - startedAt;

        // Demonstração: carrega, aparece marcada, e sai com um clique.
        await missionsPanel(page).getByRole("button", { name: "Ver com dados de exemplo" }).click();
        const demo = page.getByRole("region", { name: "Dados de demonstração" });
        await expect(demo).toContainText("Você está vendo dados de demonstração");
        await demo.getByRole("button", { name: "Remover demonstração" }).click();
        await expect(demo).toBeHidden();
        await expect(missionsPanel(page).getByRole("button", { name: "Ver com dados de exemplo" })).toBeVisible();
        // O cliente da própria pessoa continua lá e a missão continua feita.
        await expectMissionDone(page, MISSION_CATALOG.primeiro_cliente.title);
      }

      if (journey.key === "servicos") {
        await lookUpCnpj(page, CNPJ_SERVICOS);
        const suggestion = page.getByRole("region", { name: "Sugestão para a sua empresa" });
        await expect(suggestion).toContainText("Serviços · Serviços profissionais");
        await expect(page.getByRole("region", { name: "Como fica para Serviços" })).toContainText("O menu passa a começar por Agenda");
        await suggestion.getByRole("button", { name: "Confirmar" }).click();
        await finishOnboarding(page, "Serviços · Serviços profissionais");
        await expectMissionsOf(page, "servicos");
        expect(await firstMenuItemAfterHome(page, isMobile)).toBe("Agenda");

        // Cria o serviço pela própria missão.
        const mission = missionsPanel(page).getByRole("listitem").filter({ hasText: MISSION_CATALOG.primeiro_servico.title });
        await mission.getByRole("link", { name: MISSION_CATALOG.primeiro_servico.actionLabel }).click();
        const dialog = page.getByRole("dialog", { name: "Novo serviço" });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("textbox", { name: /^Nome/u }).fill("Consultoria de implantação");
        await dialog.getByRole("textbox", { name: /^Código \(SKU\)/u }).fill("CONSULTORIA");
        await dialog.getByRole("textbox", { name: /^Preço de venda/u }).fill("350,00");
        await dialog.getByRole("button", { name: "Salvar", exact: true }).click();
        await expect(dialog).toBeHidden();

        await page.goto("/dashboard");
        await expectMissionDone(page, MISSION_CATALOG.primeiro_servico.title);
        firstMissionMs = Date.now() - startedAt;
      }

      if (journey.key === "misto") {
        // Sem CNPJ: marca a opção e escolhe o ramo na mão.
        const company = page.getByRole("region", { name: "Sua empresa" });
        await company.getByRole("checkbox", { name: "Ainda não tenho CNPJ / sou pessoa física" }).check();
        await company.getByRole("button", { name: "Continuar" }).click();
        const branch = page.getByRole("region", { name: "Seu ramo" });
        // "Misto" aparece para o dono como "Comércio e serviços" (BRANCH_LABELS.misto).
        await branch.getByRole("radio", { name: "Comércio e serviços" }).check();
        await branch.getByRole("button", { name: "Continuar" }).click();
        await finishOnboarding(page, "Comércio e serviços");
        await expectMissionsOf(page, "misto");

        const first = missionSetFor("misto").find((id) => id === "primeiro_cliente" || id === "primeiro_produto")!;
        const mission = missionsPanel(page).getByRole("listitem").filter({ hasText: MISSION_CATALOG[first].title });
        await mission.getByRole("link", { name: MISSION_CATALOG[first].actionLabel }).click();
        // No misto a primeira missão de cadastro é a do cliente; se a ordem mudar, o teste avisa.
        expect(first).toBe("primeiro_cliente");
        const dialog = page.getByRole("dialog", { name: "Novo cliente" });
        await expect(dialog).toBeVisible();
        await dialog.getByRole("textbox", { name: /^Nome/u }).fill("Cliente da Lanchonete");
        await dialog.getByRole("textbox", { name: "Telefone" }).fill("11912345678");
        await saveNewPerson(page, dialog, "Cliente da Lanchonete");

        await page.goto("/dashboard");
        await expectMissionDone(page, MISSION_CATALOG[first].title);
        firstMissionMs = Date.now() - startedAt;
      }

      // A tela final também não pode estar em erro.
      await expect(page.locator(SCREEN_ERROR_SELECTOR)).toHaveCount(0);
      const parts = await trace.stop();
      const summary = {
        jornada: journey.key,
        projeto: testInfo.project.name,
        segundosAtePrimeiraMissao: Math.round(firstMissionMs / 1000),
        errosDeTela: screenErrors,
        hostsDeForaBloqueados: [...new Set(blockedHosts)],
        ajudaAberta: visited.filter((url) => HELP_URL.test(url)),
      };
      testInfo.annotations.push({ type: "primeiro-uso", description: JSON.stringify(summary) });
      // A senha não pode estar em parte nenhuma do traço (nem no texto digitado nem no corpo do login).
      const leaked = parts.filter((path) => zipContains(path, password));
      expect(leaked, "senha gravada no traço").toEqual([]);
      await saveEvidence(testInfo, journey, parts, summary);

      expect(firstMissionMs, "tempo até a primeira missão feita").toBeLessThan(THREE_MINUTES);
      expect(screenErrors, "ScreenState de erro apareceu").toEqual([]);
      expect(summary.ajudaAberta, "a pessoa não abriu ajuda").toEqual([]);
    });
  }
});
