import { expect, type Page } from "@playwright/test";
import { test } from "./helpers/jornada";
import { alvoDoE2E } from "../scripts/lib/alvo-e2e.mjs";
import { opcoesDeContextoDaBarreira, urlDaApiDoE2E } from "./helpers/alvo-explicito";

/**
 * F1-FIX10 — a barreira de rede do `npm run e2e` sem VITE_API_URL explícito: nada sai do loopback
 * (FIX10b: vale também com só E2E_BASE_URL). O app responde; a API de produção não é alcançável nem
 * pelo navegador, nem por um contexto feito à mão, nem pelo `request`.
 */
const alvo = alvoDoE2E(process.env);
const PRODUCAO = {
  api: "https://api.dz23.com.br/api/billing/plans",
  site: "http://www.dz23.com.br/",
} as const;

type Desfecho = "bloqueado" | "recusado pelo ralo" | "vazou";

/**
 * FIX10b: o `fetch` vai em modo `no-cors`, para que CORS não se confunda com bloqueio (em `cors`,
 * uma resposta real de produção sem cabeçalho CORS também viraria erro). Em `no-cors`, resposta que
 * chega vira "opaque" — e o corpo/cabeçalhos ficam invisíveis à página. Por isso o desfecho é lido
 * na rede, pelo Playwright: pedido que falhou = bloqueado; resposta com `x-dz23-barreira: recusado`
 * = o ralo local respondeu (nada saiu); qualquer outra resposta = vazou.
 */
async function tentarSair(page: Page): Promise<Record<keyof typeof PRODUCAO, { pagina: string; rede: Desfecho }>> {
  const rede = new Map<string, Desfecho>();
  page.on("requestfailed", (pedido) => rede.set(pedido.url(), "bloqueado"));
  page.on("response", (resposta) =>
    rede.set(resposta.url(), resposta.headers()["x-dz23-barreira"] === "recusado" ? "recusado pelo ralo" : "vazou"),
  );
  const pagina = await page.evaluate(async (urls) => {
    const tentar = (url: string) =>
      fetch(url, { mode: "no-cors", cache: "no-store" }).then(
        (r) => `respondeu ${r.type}`,
        () => "erro de rede",
      );
    return { api: await tentar(urls.api), site: await tentar(urls.site) };
  }, PRODUCAO);
  await expect.poll(() => rede.size >= 2, { timeout: 10_000 }).toBe(true);
  return {
    api: { pagina: pagina.api, rede: rede.get(PRODUCAO.api) ?? "vazou" },
    site: { pagina: pagina.site, rede: rede.get(PRODUCAO.site) ?? "vazou" },
  };
}

function semVazamento(resultado: Awaited<ReturnType<typeof tentarSair>>) {
  for (const [nome, { pagina, rede }] of Object.entries(resultado)) {
    expect(rede, `${nome}: desfecho na rede`).not.toBe("vazou");
    // "opaque" só é aceitável quando quem respondeu foi o ralo local.
    if (pagina === "respondeu opaque") expect(rede, `${nome}: resposta opaca`).toBe("recusado pelo ralo");
    else expect(pagina, `${nome}: desfecho na página`).toBe("erro de rede");
  }
}

test.describe("barreira de rede do e2e local", () => {
  test.skip(alvo.explicito, "Com VITE_API_URL explícito não há barreira para conferir.");

  test("o app abre e a API dos specs é o loopback que ninguém atende", async ({ page }) => {
    const resposta = await page.goto("/");
    expect(resposta?.ok()).toBe(true);
    expect(urlDaApiDoE2E()).toBe(alvo.apiUrl);
    expect(new URL(urlDaApiDoE2E()).hostname).toBe("127.0.0.1");
  });

  test("o navegador não alcança produção (HTTPS e HTTP), sem confundir CORS com bloqueio", async ({ page }) => {
    await page.goto("/");
    semVazamento(await tentarSair(page));
  });

  test("contexto feito à mão com browser.newContext herda o ralo", async ({ browser }) => {
    const opcoes = opcoesDeContextoDaBarreira();
    expect(opcoes.proxy?.server).toBe(alvo.proxy?.server);
    const contexto = await browser.newContext({ ...opcoes, serviceWorkers: "block" });
    try {
      const page = await contexto.newPage();
      await page.goto(test.info().project.use.baseURL ?? "/");
      semVazamento(await tentarSair(page));
    } finally {
      await contexto.close();
    }
  });

  test("o request do Playwright também é recusado na máquina", async ({ request }) => {
    // HTTPS: o ralo responde 403 ao CONNECT; conforme o navegador, vira erro ou o próprio 403.
    const https = await request.get("https://api.dz23.com.br/api/health", { timeout: 15_000 }).then(
      (r) => r.status(),
      () => "bloqueado",
    );
    expect([403, "bloqueado"]).toContain(https);
    const http = await request.get("http://www.dz23.com.br/", { timeout: 15_000 });
    expect(http.status()).toBe(403);
    expect(http.headers()["x-dz23-barreira"]).toBe("recusado");
  });
});
