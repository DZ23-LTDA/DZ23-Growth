import { test, type BrowserContextOptions } from "@playwright/test";
import { alvoDoE2E } from "../../scripts/lib/alvo-e2e.mjs";

/**
 * F1-FIX10: spec (ou teste) que depende da API de produção só roda com a API escolhida
 * explicitamente (VITE_API_URL). Sem ela o `npm run e2e` não fala com produção: pula com o motivo.
 * FIX10b: E2E_BASE_URL sozinho escolhe o app, não a API — continua pulando.
 * Chame no topo do arquivo (vale para todos os testes) ou na primeira linha de um teste.
 */
export const MOTIVO_SEM_ALVO =
  "Depende da API de produção: sem VITE_API_URL explícito o e2e não fala com a API real (E2E_BASE_URL sozinho escolhe só o app) (F1-FIX10).";

export function exigeAlvoExplicito(): void {
  test.skip(!alvoDoE2E(process.env).explicito, MOTIVO_SEM_ALVO);
}

/**
 * FIX10b: a URL da API que os specs usam — a mesma para que o app local foi construído. Só é a API
 * de produção se VITE_API_URL for explícito; sem ele é o loopback que ninguém atende (os specs locais
 * simulam a API com `page.route` nesse endereço). Nunca cai em produção por padrão.
 */
export function urlDaApiDoE2E(): string {
  return alvoDoE2E(process.env).apiUrl.replace(/\/+$/u, "");
}

/**
 * FIX10b: opções para `browser.newContext(...)` feito à mão. Esse contexto não herda o `use` da
 * config; com a barreira ativa ele precisa do mesmo `proxy` (o ralo), senão sairia direto.
 * Sem proxy na config do projeto (alvo explícito ou outra config), não acrescenta nada.
 */
export function opcoesDeContextoDaBarreira(): Pick<BrowserContextOptions, "proxy"> {
  const proxy = test.info().project.use.proxy;
  return proxy ? { proxy } : {};
}
