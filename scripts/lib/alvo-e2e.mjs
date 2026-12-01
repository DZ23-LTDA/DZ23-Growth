// F1-FIX10: para onde o `npm run e2e` (playwright.config.ts) aponta.
//
// Regra do projeto: nenhum portão local pede nada a produção. Os specs liam
// `VITE_API_URL ?? https://api.dz23.com.br` e o app local também caía na API de produção por padrão.
//
// - API explícita (VITE_API_URL, não em branco): o usuário escolheu a API; sem barreira.
// - Sem VITE_API_URL: a API é um endereço de loopback que ninguém atende (os specs locais simulam a
//   API com `page.route`), e o navegador e o `request` do Playwright saem por um "proxy" que é um
//   ralo local (e2e/barreira-rede.global-setup.ts): todo host fora do loopback é recusado ali, na
//   própria máquina. Os specs que dependem da API de produção pulam com o motivo.
// - FIX10b: só E2E_BASE_URL (sem VITE_API_URL) escolhe o APP, não a API. A API continua no loopback e
//   o ralo continua ligado; o host do app escolhido (se não for loopback) passa direto pelo ralo.
//
// O alvo é recalculado sempre do ambiente do usuário (nada é gravado em process.env): runner e
// workers herdam o mesmo ambiente e chegam ao mesmo alvo. Nenhum marcador herdado (como o antigo
// "alvo explícito = 1") desliga a barreira.

import { ehLoopback } from './barreira-rede.mjs';

export const API_LOCAL_E2E = 'http://127.0.0.1:59986';
const PORTA_BARREIRA_PADRAO = 47923;
/** Hosts que passam direto (não vão ao ralo): só loopback. */
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]', '*.localhost'];

function preenchido(valor) {
  return typeof valor === 'string' && valor.trim() !== '';
}

function portaDaBarreira(bruto) {
  if (!preenchido(bruto)) return PORTA_BARREIRA_PADRAO;
  const porta = Number(bruto);
  if (!Number.isInteger(porta) || porta < 1024 || porta > 65_535) {
    throw new Error('E2E_BARREIRA_PORTA precisa ser um inteiro entre 1024 e 65535.');
  }
  return porta;
}

/** Host do app escolhido em E2E_BASE_URL que precisa passar direto (loopback já passa). */
function hostsDoApp(baseUrl) {
  if (!preenchido(baseUrl)) return [];
  let url;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('E2E_BASE_URL não é uma URL válida.');
  }
  return ehLoopback(url.hostname) ? [] : [url.hostname.toLowerCase()];
}

export function alvoDoE2E(env = process.env) {
  const hostsLiberados = hostsDoApp(env.E2E_BASE_URL);

  if (preenchido(env.VITE_API_URL)) {
    return { explicito: true, apiUrl: env.VITE_API_URL.trim(), proxy: undefined, hostsLiberados };
  }

  const porta = portaDaBarreira(env.E2E_BARREIRA_PORTA);
  return {
    explicito: false,
    apiUrl: API_LOCAL_E2E,
    porta,
    proxy: { server: `http://127.0.0.1:${porta}`, bypass: [...LOOPBACK, ...hostsLiberados].join(',') },
    hostsLiberados,
  };
}
