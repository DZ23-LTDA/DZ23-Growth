import { expect, type Browser, type Page } from "@playwright/test";
import { test } from "./helpers/jornada";
import { opcoesDeContextoDaBarreira } from "./helpers/alvo-explicito";
import { BRANCH_PROFILES, splitMenu } from "../src/app/modules/branch-profiles";
import { menuEntries } from "../src/app/modules/registry";
import { openRoute, prepareOwnerSession } from "./helpers/owner-session";

/**
 * F1-I2 — navegação só por teclado no app de empresa (dono A, build local, API simulada).
 *
 * - Tab a partir do carregamento chega ao "Pular para o conteúdo"; Enter leva o foco ao `<main>`.
 * - Todo item do menu é alcançável por Tab e abre com Enter.
 * - Ctrl+K abre a paleta; setas e Enter navegam; Esc fecha e o foco volta para onde estava.
 * - O diálogo "Descartar edições?" prende o foco (Tab e Shift+Tab não saem dele).
 * - `:focus-visible` tem indicador com contraste ≥ 3:1 contra o fundo (lido do estilo computado).
 *
 * Roda só pelo `playwright.a11y.config.ts`.
 */

const enabled = process.env.E2E_A11Y === "1";
const apiUrl = process.env.E2E_A11Y_API_URL ?? "";
const MAX_TABS = 120;

async function ownerPage(browser: Browser, path = "/dashboard") {
  const context = await browser.newContext({ ...opcoesDeContextoDaBarreira(), serviceWorkers: "block" });
  await prepareOwnerSession(context, apiUrl, "comercio");
  const page = await context.newPage();
  await openRoute(page, path);
  return { context, page };
}

/** Descrição curta do elemento com foco: tag, nome acessível aproximado e `href`. */
async function focused(page: Page) {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { tag: "body", text: "", href: "", id: "", inMain: false };
    const label = el.getAttribute("aria-label") ?? el.textContent ?? "";
    return {
      tag: el.tagName.toLowerCase(),
      text: label.replace(/\s+/gu, " ").trim(),
      href: el instanceof HTMLAnchorElement ? new URL(el.href).pathname : "",
      id: el.id,
      inMain: Boolean(el.closest("main")),
    };
  });
}

/** Pressiona Tab até `match` ser verdadeiro para o elemento focado (ou desiste em MAX_TABS). */
async function tabUntil(page: Page, match: (info: Awaited<ReturnType<typeof focused>>) => boolean) {
  for (let i = 0; i < MAX_TABS; i += 1) {
    await page.keyboard.press("Tab");
    const info = await focused(page);
    if (match(info)) return info;
  }
  return null;
}

test.describe("F1-I2 navegação por teclado", () => {
  test.skip(!enabled || !apiUrl, "Rode com: npx playwright test -c playwright.a11y.config.ts");

  test("Tab a partir do carregamento chega ao skip-link e Enter leva o foco ao main", async ({ browser }) => {
    const { context, page } = await ownerPage(browser);
    await page.keyboard.press("Tab");
    const first = await focused(page);
    expect(first.text, "o primeiro Tab cai no Pular para o conteúdo").toBe("Pular para o conteúdo");
    await page.keyboard.press("Enter");
    const target = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return { tag: el?.tagName.toLowerCase() ?? "", id: el?.id ?? "" };
    });
    expect(target).toEqual({ tag: "main", id: "conteudo" });
    await context.close();
  });

  // Menu por ramo (decisão da dona, 08/12/2026): o dono de comércio vê o principal e o grupo "Mais" recolhido.
  const { main, more } = splitMenu(menuEntries(), BRANCH_PROFILES.comercio, []);

  test("todo item do menu principal é alcançável por Tab e abre com Enter", async ({ browser }) => {
    const { context, page: first } = await ownerPage(browser);
    await first.close();
    for (const { entry } of main) {
      // Aba nova a cada item: o Firefox aborta um goto feito logo depois da navegação da SPA.
      const page = await context.newPage();
      await openRoute(page, "/dashboard");
      const hit = await tabUntil(page, (info) => info.tag === "a" && info.href === entry.path && !info.inMain);
      expect(hit, `item "${entry.label}" (${entry.path}) não foi alcançado por Tab`).not.toBeNull();
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).pathname, { message: `Enter em "${entry.label}"` }).toBe(entry.path);
      await page.close();
    }
    await context.close();
  });

  test("F3-J1: o grupo 'Mais' abre por Tab + Enter e todo item dele é alcançável por Tab e abre com Enter", async ({ browser }) => {
    const { context, page: first } = await ownerPage(browser);
    await first.close();
    expect(more.map((item) => item.entry.id), "o 'Mais' de comércio guarda as telas do financeiro que não são do ramo").toEqual(
      expect.arrayContaining(["conciliacao", "pagamentos", "fluxo-dre"]),
    );
    for (const { entry } of more) {
      const page = await context.newPage();
      await openRoute(page, "/dashboard");
      const botao = await tabUntil(page, (info) => info.tag === "button" && /^Mais/u.test(info.text) && !info.inMain);
      expect(botao, "o botão 'Mais' não foi alcançado por Tab").not.toBeNull();
      await page.keyboard.press("Enter");
      const hit = await tabUntil(page, (info) => info.tag === "a" && info.href === entry.path && !info.inMain);
      expect(hit, `item "${entry.label}" (${entry.path}) de 'Mais' não foi alcançado por Tab`).not.toBeNull();
      await page.keyboard.press("Enter");
      await expect.poll(() => new URL(page.url()).pathname, { message: `Enter em "${entry.label}"` }).toBe(entry.path);
      await page.close();
    }
    await context.close();
  });

  test("Ctrl+K abre a paleta, setas e Enter navegam, Esc fecha e o foco volta", async ({ browser }) => {
    const { context, page } = await ownerPage(browser);
    // Foco num ponto conhecido antes de abrir: o próprio main.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    // O texto do main muda enquanto os dados chegam: compara só quem é o elemento.
    const identity = ({ tag, id, href }: Awaited<ReturnType<typeof focused>>) => ({ tag, id, href });
    const before = identity(await focused(page));
    expect(before).toEqual({ tag: "main", id: "conteudo", href: "" });

    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "Buscar no DZ23" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("combobox")).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const after = identity(await focused(page));
    expect(after, "Esc devolve o foco ao elemento de antes").toEqual(before);

    // Setas e Enter: vai até "Ir para · Clientes" e abre.
    await page.keyboard.press("Control+k");
    await expect(dialog).toBeVisible();
    await page.keyboard.type("Clientes");
    let selected = "";
    for (let i = 0; i < 20 && !selected.startsWith("Clientes"); i += 1) {
      await page.keyboard.press("ArrowDown");
      selected = (await dialog.locator('[cmdk-item][aria-selected="true"]').first().textContent())?.trim() ?? "";
      if (selected === "Clientes") break;
    }
    expect(selected, "as setas chegam ao item Clientes de Ir para").toBe("Clientes");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
    await expect.poll(() => new URL(page.url()).pathname).toBe("/dashboard/contatos");
    await context.close();
  });

  test("o diálogo Descartar edições? prende o foco", async ({ browser }) => {
    const { context, page } = await ownerPage(browser, "/dashboard/contatos");
    await page.getByRole("button", { name: "Novo cliente" }).first().click();
    const form = page.getByRole("dialog", { name: "Novo cliente" });
    await expect(form).toBeVisible();
    await page.keyboard.type("Cliente de teste");
    await page.keyboard.press("Escape");

    const discard = page.getByRole("alertdialog", { name: "Descartar edições?" });
    await expect(discard).toBeVisible();
    await expect(discard.getByRole("button", { name: "Continuar editando" })).toBeFocused();
    for (const key of ["Tab", "Tab", "Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab", "Shift+Tab"]) {
      await page.keyboard.press(key);
      const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('[role="alertdialog"]')));
      expect(inside, `${key} não pode tirar o foco do diálogo`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(discard).toBeHidden();
    await expect(form).toBeVisible();
    await context.close();
  });

  test(":focus-visible tem contorno com contraste ≥ 3:1", async ({ browser }) => {
    const { context, page } = await ownerPage(browser);
    const problems: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < 60; i += 1) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate(measureFocusIndicator);
      if (!info || seen.has(info.key)) continue;
      seen.add(info.key);
      if (!(info.ratio >= 3)) problems.push(`${info.key}: ${info.detail} (contraste ${info.ratio.toFixed(2)}:1)`);
    }
    expect(seen.size, "o teste passou por elementos focáveis").toBeGreaterThan(10);
    expect(problems).toEqual([]);
    await context.close();
  });
});

/**
 * Roda na página: contraste do indicador de foco do elemento ativo contra o fundo efetivo atrás
 * dele. O indicador é o `outline` (estilo base do DS) ou, quando não há contorno, o anel desenhado
 * por `box-shadow` (utilitário `ring`). As cores passam por um canvas para virar RGBA, o que
 * resolve `oklch()`, `color-mix()` e transparência do jeito que o navegador desenha.
 */
function measureFocusIndicator() {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body || !el.matches(":focus-visible")) return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const toRgba = (color: string): [number, number, number, number] => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const blend = (top: [number, number, number, number], bottom: [number, number, number]): [number, number, number] =>
    [0, 1, 2].map((i) => top[i] * top[3] + bottom[i] * (1 - top[3])) as [number, number, number];
  const luminance = ([r, g, b]: [number, number, number]) => {
    const lin = (v: number) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  };
  const contrast = (a: [number, number, number], b: [number, number, number]) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  // Fundo efetivo: o contorno fica fora da caixa (offset), então conta o fundo do pai para cima.
  const background = (start: Element | null): [number, number, number] => {
    const layers: [number, number, number, number][] = [];
    for (let node = start; node; node = node.parentElement) {
      const rgba = toRgba(getComputedStyle(node).backgroundColor);
      if (rgba[3] > 0) layers.push(rgba);
      if (rgba[3] >= 1) break;
    }
    let base: [number, number, number] = [255, 255, 255];
    for (const layer of layers.reverse()) base = blend(layer, base);
    return base;
  };
  const style = getComputedStyle(el);
  const key = `${el.tagName.toLowerCase()}:${(el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 40)}`;
  const outlineWidth = Number.parseFloat(style.outlineWidth) || 0;
  const offset = Number.parseFloat(style.outlineOffset) || 0;
  const behind = background(offset > 0 || outlineWidth > 0 ? el.parentElement : el);
  if (style.outlineStyle !== "none" && outlineWidth >= 1) {
    const color = blend(toRgba(style.outlineColor), behind);
    return { key, ratio: contrast(color, behind), detail: `outline ${style.outlineWidth} ${style.outlineColor}` };
  }
  // Anel por box-shadow: pega a sombra de espalhamento (o "ring" do Tailwind).
  const shadows = style.boxShadow === "none" ? [] : style.boxShadow.split(/,(?![^(]*\))/u);
  let best = 0;
  let detail = `sem outline; box-shadow ${style.boxShadow}`;
  for (const shadow of shadows) {
    const colorMatch = shadow.match(/(rgba?\([^)]*\)|oklch\([^)]*\)|oklab\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8})/iu);
    const numbers = shadow.replace(colorMatch?.[0] ?? "", "").match(/-?[\d.]+px/gu) ?? [];
    const spread = numbers.length >= 4 ? Number.parseFloat(numbers[3]) : 0;
    if (!colorMatch || spread < 1) continue;
    const ratio = contrast(blend(toRgba(colorMatch[0]), behind), behind);
    if (ratio > best) {
      best = ratio;
      detail = `ring ${shadow.trim()}`;
    }
  }
  return { key, ratio: best, detail };
}
