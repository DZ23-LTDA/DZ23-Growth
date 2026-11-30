#!/usr/bin/env node
// Gera a configuração do nginx com a origem da API do ambiente.
//
// Por quê: o JavaScript lê VITE_API_URL no build, mas a CSP (connect-src) do
// nginx fixava https://api.dz23.com.br. Sem isto, a imagem local ou ia para a
// API de produção (site) ou era bloqueada pela CSP (Admin Master). O JS e a CSP
// precisam sair do MESMO valor validado.
//
// Uso: node scripts/nginx-api-origin.mjs <modelo> <saida>
//      (a origem vem de VITE_API_URL; sem ela, vale a de produção)
//
// Regras:
// - Com a origem de produção, a saída é uma cópia byte a byte do modelo.
// - Outra origem só é aceita se for https, sem usuário, caminho, query ou
//   fragmento, e com host terminado em ".localhost" (ambiente do PC).
// - A troca é literal (split/join), nunca por expressão regular ou shell.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PRODUCTION_API_ORIGIN = "https://api.dz23.com.br";

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
// Só caracteres de uma origem: nada de espaço, aspas, ponto e vírgula, chaves,
// barra invertida, "&", "$", "@", "?", "#" ou quebra de linha. E o que chega ao
// nginx é sempre `url.origin`, nunca o texto recebido.
const ORIGIN_CHARSET = /^[A-Za-z0-9.:/-]+$/u;

/**
 * Normaliza como `normalizeApiUrl` em src/config/runtime.ts (barra final,
 * porta 443 e maiúsculas no host somem), para o JS e a CSP verem a mesma origem.
 * Diferença deliberada: a imagem Docker só aceita https e só a produção ou um
 * host *.localhost. `http://127.0.0.1:8787` do CI vale para o Playwright fora do
 * Docker, não para a imagem servida em https pelo proxy.
 */
export function resolveApiOrigin(raw) {
  // O runtime faz `raw?.trim()` e trata vazio como ausente: aqui também.
  const trimmed = raw === undefined || raw === null ? "" : String(raw).trim();
  const value = trimmed === "" ? PRODUCTION_API_ORIGIN : trimmed;
  if (value === PRODUCTION_API_ORIGIN) return PRODUCTION_API_ORIGIN;

  if (!ORIGIN_CHARSET.test(value)) {
    throw new Error("VITE_API_URL tem caracteres fora de uma origem https canônica.");
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("VITE_API_URL não é uma URL válida.");
  }

  if (url.protocol !== "https:") throw new Error("VITE_API_URL precisa usar https.");
  if (url.username || url.password) throw new Error("VITE_API_URL não pode ter usuário ou senha.");
  if (url.search || url.hash) throw new Error("VITE_API_URL não pode ter query nem fragmento.");
  if (url.pathname !== "/") throw new Error("VITE_API_URL não pode ter caminho.");
  if (url.port !== "" && !(Number(url.port) >= 1 && Number(url.port) <= 65535)) {
    throw new Error("VITE_API_URL tem porta inválida.");
  }

  const labels = url.hostname.split(".");
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) {
    throw new Error("VITE_API_URL tem host inválido.");
  }
  if (url.origin === PRODUCTION_API_ORIGIN) return PRODUCTION_API_ORIGIN;
  if (!url.hostname.endsWith(".localhost")) {
    throw new Error(`VITE_API_URL só aceita ${PRODUCTION_API_ORIGIN} ou um host *.localhost.`);
  }
  return url.origin;
}

export function renderNginxConfig(template, apiOrigin) {
  const source = Buffer.isBuffer(template) ? template : Buffer.from(template, "utf8");
  const origin = resolveApiOrigin(apiOrigin);
  const text = source.toString("utf8");
  const occurrences = text.split(PRODUCTION_API_ORIGIN).length - 1;
  if (occurrences === 0) {
    throw new Error(`O modelo não contém ${PRODUCTION_API_ORIGIN}: nada a substituir.`);
  }
  if (origin === PRODUCTION_API_ORIGIN) return Buffer.from(source);
  return Buffer.from(text.split(PRODUCTION_API_ORIGIN).join(origin), "utf8");
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const [templatePath, outputPath] = process.argv.slice(2);
  if (!templatePath || !outputPath) {
    console.error("Uso: node scripts/nginx-api-origin.mjs <modelo> <saida>");
    process.exit(2);
  }
  try {
    const output = renderNginxConfig(readFileSync(templatePath), process.env.VITE_API_URL);
    writeFileSync(outputPath, output, { flag: "wx" });
    console.log(`nginx: origem da API = ${resolveApiOrigin(process.env.VITE_API_URL)} (${outputPath})`);
  } catch (error) {
    console.error(`nginx-api-origin: ${error.message}`);
    process.exit(1);
  }
}
