#!/usr/bin/env node
// F1-I4 (A08): orçamento de bundle, rodado no `build` depois do `vite build`.
//
// Lê `dist/.vite/manifest.json` (o Vite gera com `build.manifest`) e os limites de
// `bundle-budget.json`, mede cada arquivo com gzip nível 9 e imprime a tabela.
// Sai com código 1 se algo passar do limite, citando o arquivo.
//
//   - JS inicial: a entrada `index.html` mais tudo o que ela importa estaticamente (em cadeia).
//     É o que o navegador baixa antes de qualquer tela. Limite: soma ≤ initialJsGzipKb.
//   - Chunks de rota: todo outro JS (telas carregadas sob demanda e pedaços compartilhados),
//     cada arquivo ≤ routeChunkGzipKb.
//   - CSS: cada folha de estilo ≤ appCssGzipKb.
//
//   node scripts/bundle-budget.mjs [--dist <pasta>] [--orcamento <arquivo.json>]
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const LIMITES = ["initialJsGzipKb", "routeChunkGzipKb", "appCssGzipKb"];

function argumento(nome, padrao) {
  const indice = process.argv.indexOf(nome);
  return indice >= 0 && process.argv[indice + 1] ? process.argv[indice + 1] : padrao;
}

function falhar(mensagem) {
  console.error(`bundle-budget: ${mensagem}`);
  process.exit(1);
}

function lerJson(caminho, descricao, proximaAcao) {
  if (!existsSync(caminho)) falhar(`${descricao} não encontrado em ${caminho}. ${proximaAcao}`);
  try {
    return JSON.parse(readFileSync(caminho, "utf8"));
  } catch (erro) {
    return falhar(`${descricao} ilegível em ${caminho}: ${erro.message}`);
  }
}

function gzipKb(dist, arquivo) {
  const caminho = join(dist, arquivo);
  if (!existsSync(caminho)) falhar(`o manifesto cita ${arquivo}, mas o arquivo não existe em ${dist}.`);
  return gzipSync(readFileSync(caminho), { level: 9 }).length / 1024;
}

/** Entrada `index.html` e o fecho dos `imports` estáticos, na ordem em que aparecem. */
function cargaInicial(manifesto) {
  const entrada = manifesto["index.html"] ?? Object.values(manifesto).find((item) => item.isEntry && item.src?.endsWith(".html"));
  if (!entrada) falhar("o manifesto não tem a entrada index.html.");
  const chaves = new Set();
  const visitar = (chave) => {
    if (chaves.has(chave) || !manifesto[chave]) return;
    chaves.add(chave);
    for (const importado of manifesto[chave].imports ?? []) visitar(importado);
  };
  const chaveEntrada = Object.keys(manifesto).find((chave) => manifesto[chave] === entrada);
  visitar(chaveEntrada);
  return [...chaves].map((chave) => manifesto[chave]);
}

function formatar(kb) {
  return kb.toFixed(1).padStart(8);
}

function main() {
  const raiz = process.cwd();
  const dist = resolve(raiz, argumento("--dist", "dist"));
  const orcamento = lerJson(
    resolve(raiz, argumento("--orcamento", "bundle-budget.json")),
    "bundle-budget.json",
    "Crie o arquivo com os limites em KB gzip.",
  );
  for (const limite of LIMITES) {
    if (typeof orcamento[limite] !== "number" || orcamento[limite] <= 0) falhar(`bundle-budget.json precisa de "${limite}" (número > 0).`);
  }
  const manifesto = lerJson(
    join(dist, ".vite", "manifest.json"),
    "manifest.json do Vite",
    "Rode `vite build` com build.manifest ligado (vite.config.ts) antes deste script.",
  );

  const inicial = cargaInicial(manifesto);
  const arquivosIniciais = new Set(inicial.map((item) => item.file));
  const todosJs = new Set();
  const todosCss = new Set();
  for (const item of Object.values(manifesto)) {
    if (item.file?.endsWith(".js")) todosJs.add(item.file);
    if (item.file?.endsWith(".css")) todosCss.add(item.file);
    for (const css of item.css ?? []) todosCss.add(css);
  }

  const estouros = [];
  const linhas = [];

  const inicialMedido = [...arquivosIniciais].filter((arquivo) => arquivo.endsWith(".js")).map((arquivo) => ({ arquivo, kb: gzipKb(dist, arquivo) }));
  const somaInicial = inicialMedido.reduce((total, item) => total + item.kb, 0);
  const inicialOk = somaInicial <= orcamento.initialJsGzipKb;
  linhas.push(`JS inicial (soma)                         ${formatar(somaInicial)} / ${orcamento.initialJsGzipKb} KB  ${inicialOk ? "ok" : "ESTOUROU"}`);
  for (const item of inicialMedido) linhas.push(`  inicial  ${item.arquivo.padEnd(48)} ${formatar(item.kb)} KB`);
  if (!inicialOk) {
    estouros.push(`JS inicial soma ${somaInicial.toFixed(1)} KB > ${orcamento.initialJsGzipKb} KB: ${inicialMedido.map((item) => `${item.arquivo} (${item.kb.toFixed(1)} KB)`).join(", ")}`);
  }

  const rotas = [...todosJs].filter((arquivo) => !arquivosIniciais.has(arquivo)).map((arquivo) => ({ arquivo, kb: gzipKb(dist, arquivo) })).sort((a, b) => b.kb - a.kb);
  for (const item of rotas) {
    const ok = item.kb <= orcamento.routeChunkGzipKb;
    linhas.push(`  rota     ${item.arquivo.padEnd(48)} ${formatar(item.kb)} / ${orcamento.routeChunkGzipKb} KB  ${ok ? "ok" : "ESTOUROU"}`);
    if (!ok) estouros.push(`chunk de rota ${item.arquivo}: ${item.kb.toFixed(1)} KB > ${orcamento.routeChunkGzipKb} KB`);
  }

  const css = [...todosCss].map((arquivo) => ({ arquivo, kb: gzipKb(dist, arquivo) })).sort((a, b) => b.kb - a.kb);
  for (const item of css) {
    const ok = item.kb <= orcamento.appCssGzipKb;
    linhas.push(`  css      ${item.arquivo.padEnd(48)} ${formatar(item.kb)} / ${orcamento.appCssGzipKb} KB  ${ok ? "ok" : "ESTOUROU"}`);
    if (!ok) estouros.push(`CSS ${item.arquivo}: ${item.kb.toFixed(1)} KB > ${orcamento.appCssGzipKb} KB`);
  }

  console.log("Orçamento de bundle (gzip nível 9)");
  console.log(linhas.join("\n"));
  if (estouros.length > 0) {
    console.error(`\nbundle-budget: ${estouros.length} item(ns) fora do orçamento:`);
    for (const estouro of estouros) console.error(`- ${estouro}`);
    console.error("Reduza (import sob demanda, divisão de chunks) antes de subir o limite em bundle-budget.json.");
    process.exit(1);
  }
  console.log(`\nTudo dentro do orçamento: ${inicialMedido.length} arquivo(s) iniciais, ${rotas.length} chunk(s) de rota, ${css.length} CSS.`);
}

main();
