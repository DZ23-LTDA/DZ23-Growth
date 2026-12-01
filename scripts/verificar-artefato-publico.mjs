#!/usr/bin/env node
/**
 * Inspeciona TUDO que vai para o servidor público: HTML, JS, CSS, JSON, mapas.
 *
 * Duas coisas, ambas nascidas de defeito real que chegou a produção:
 *
 * 1. ENDEREÇO INTERNO. O pré-renderizador gravou
 *    `http://127.0.0.1:4179/assets/...` no HTML publicado, e o CSP bloqueou —
 *    dezesseis erros de console na home, cento e dezessete na página de termos.
 *    O `verify:browser` pega isso nas quatro páginas que ele abre; este pega em
 *    qualquer arquivo do pacote, inclusive nos que ninguém abre no teste.
 *
 * 2. ORÇAMENTO DE DESEMPENHO. Sem teto declarado, cada funcionalidade nova
 *    empurra o pacote um pouco e ninguém percebe até o Lighthouse cair. Os
 *    limites abaixo são os valores medidos hoje com folga deliberada — o
 *    objetivo é barrar regressão, não congelar o produto.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { extname, join, relative, resolve } from 'node:path';

import { MODULOS_DO_APLICATIVO } from './lib/public-bundle-forbidden.mjs';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'dist');

/** Endereços que só fazem sentido na máquina de quem constrói. */
const ENDERECOS_INTERNOS = [
  /\bhttps?:\/\/127\.0\.0\.1(?::\d+)?/u,
  /\bhttps?:\/\/localhost(?::\d+)?/u,
  /\bhttps?:\/\/0\.0\.0\.0(?::\d+)?/u,
  /\bhost\.docker\.internal\b/u,
  /\bhttps?:\/\/\[::1\](?::\d+)?/u,
];

/**
 * Ocorrências justificadas, reconhecidas pelo CONTEXTO e não pelo nome do
 * arquivo — os nomes carregam hash e mudam a cada build.
 *
 * Bibliotecas usam `http://localhost` como base inalcançável ao construir uma
 * URL quando não existe `window`: o React Router faz isso, e o cliente de API
 * também. No navegador `location.origin` sempre existe, então o valor nunca é
 * usado. São reportadas como informação, nunca escondidas.
 */
const CONTEXTOS_JUSTIFICADOS = [
  { padrao: /location\.origin/u, motivo: 'fallback de biblioteca quando não há window' },
  { padrao: /typeof window/u, motivo: 'fallback de biblioteca quando não há window' },
];

/** Quantos caracteres em volta da ocorrência considerar ao julgar o contexto. */
const JANELA_DE_CONTEXTO = 160;

/**
 * Teto por artefato, em KiB comprimido — é assim que o visitante recebe.
 * Medidos em 2026-08-23 e arredondados para cima com folga.
 */
const ORCAMENTO = {
  'html da home': { limite: 24, real: () => tamanhoGzip(join(DIST, 'index.html')) },
  'js do caminho critico': { limite: 100, real: () => somaGzip(recursosDaHome('.js')) },
  'css do caminho critico': { limite: 16, real: () => somaGzip(recursosDaHome('.css')) },
  'js do bundle da landing': { limite: 130, real: () => somaGzip(bundleDaLanding('.js')) },
  'css do bundle da landing': { limite: 20, real: () => somaGzip(bundleDaLanding('.css')) },
};

/**
 * Tudo que a landing baixa, incluindo o que chega por import dinâmico.
 *
 * Medido em 2026-08-24 num navegador real, rolando a página inteira: 18
 * arquivos JS somando 341 KiB sem compressão, mais 1 CSS de 43 KiB. O teto
 * abaixo é esse valor comprimido, com folga — serve para barrar regressão, não
 * para congelar o produto.
 *
 * O maior item é o bundle de entrada, com React, roteador e núcleo. Nenhum
 * módulo do aplicativo autenticado aparece aqui, e a lista de proibidos abaixo
 * existe para que continue assim.
 */
// Lista compartilhada com verify-production-bundle.mjs; inclui os módulos que saíram da v1.

function bundleDaLanding(extensao) {
  // O `dist` inteiro contém o aplicativo autenticado. A landing é o que o
  // `index.html` declara mais o que a página inicial importa: o próprio
  // MarketingRoot, a LandingPage e as dependências deles.
  const daLanding = /^(index|rolldown-runtime|LandingPage|MarketingRoot|catalog|utils|billing-api-client|BillingCycleToggle|company|checkoutEligibility|usePageTitle|SofiaMascot|SofiaSalesAssistant|workbox-window)/u;
  return arquivosDe(extensao).filter((caminho) => {
    const nome = relative(DIST, caminho).replace(/^assets\//u, '');
    return daLanding.test(nome) || (extensao === '.css' && nome.startsWith('index'));
  });
}

/**
 * O que a home realmente pede, lido do HTML publicado — `<script src>`,
 * `<link rel=modulepreload>` e `<link rel=stylesheet>`.
 *
 * Medir o `dist` inteiro seria enganoso: ele contém o aplicativo autenticado
 * completo, que o visitante da landing nunca baixa. Um teto sobre esse número
 * reprovaria funcionalidade nova sem relação nenhuma com a página pública.
 */
function recursosDaHome(extensao) {
  // Caminho crítico: o que o HTML declara e o navegador busca antes de
  // executar qualquer coisa. Os demais pedaços chegam por import dinâmico,
  // depois, e não seguram a primeira pintura.
  const html = readFileSync(join(DIST, 'index.html'), 'utf8');
  const referencias = new Set();
  for (const encontro of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/gu)) {
    if (extname(encontro[1]) === extensao) referencias.add(join(DIST, encontro[1]));
  }
  return [...referencias].filter((caminho) => existsSync(caminho));
}

const LIMITE_DE_ARQUIVOS_JS = 30;

function todosOsArquivos(dir = DIST) {
  const encontrados = [];
  for (const entrada of readdirSync(dir, { withFileTypes: true })) {
    const caminho = join(dir, entrada.name);
    if (entrada.isDirectory()) encontrados.push(...todosOsArquivos(caminho));
    else encontrados.push(caminho);
  }
  return encontrados;
}

const tamanhoGzip = (caminho) => gzipSync(readFileSync(caminho)).length / 1024;
const somaGzip = (caminhos) => caminhos.reduce((total, c) => total + tamanhoGzip(c), 0);

function arquivosDe(extensao, filtro) {
  return todosOsArquivos()
    .filter((c) => extname(c) === extensao)
    .filter((c) => !filtro || filtro.test(relative(DIST, c).replaceAll('\\', '/')));
}

const falhas = [];
const justificadas = [];
const INSPECIONAVEIS = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.txt', '.xml', '.map']);

// A exceção de prerender em loopback existe só para gerar estas cinco
// páginas. Confirme o resultado final: nenhuma pode herdar noindex e cada uma
// precisa apontar para si mesma, enquanto a 404 faz o oposto.
for (const [arquivo, canonicalEsperado] of [
  ['index.html', 'https://www.dz23.com.br/'],
  ['precos/index.html', 'https://www.dz23.com.br/precos'],
  ['termos/index.html', 'https://www.dz23.com.br/termos'],
  ['privacidade/index.html', 'https://www.dz23.com.br/privacidade'],
  ['excluir-conta/index.html', 'https://www.dz23.com.br/excluir-conta'],
]) {
  const html = readFileSync(join(DIST, arquivo), 'utf8');
  const canonical = /<link[^>]*rel="canonical"[^>]*href="([^"]+)"/u.exec(html)?.[1];
  if (canonical !== canonicalEsperado) {
    falhas.push(`${arquivo}: canonical ${canonical ?? 'ausente'}, esperava ${canonicalEsperado}`);
  }
  if (/<meta[^>]*name="robots"[^>]*content="[^"]*noindex/iu.test(html)) {
    falhas.push(`${arquivo}: página pública saiu com noindex`);
  }
}

const html404 = readFileSync(join(DIST, '404.html'), 'utf8');
if (/rel="canonical"/u.test(html404)) falhas.push('404.html: não pode declarar canonical');
if (!/<meta[^>]*name="robots"[^>]*content="[^"]*noindex[^"]*nofollow/iu.test(html404)) {
  falhas.push('404.html: precisa declarar noindex, nofollow');
}

for (const caminho of todosOsArquivos()) {
  if (!INSPECIONAVEIS.has(extname(caminho))) continue;
  const relativo = relative(DIST, caminho).replaceAll('\\', '/');
  // Read once and inspect that same immutable snapshot. A separate stat before
  // read introduced a TOCTOU window in mutable build directories.
  const snapshot = readFileSync(caminho);
  if (snapshot.byteLength > 8 * 1024 * 1024) continue;
  const conteudo = snapshot.toString('utf8');
  for (const padrao of ENDERECOS_INTERNOS) {
    const achado = padrao.exec(conteudo);
    if (!achado) continue;

    const inicio = Math.max(0, achado.index - JANELA_DE_CONTEXTO);
    const contexto = conteudo.slice(inicio, achado.index + JANELA_DE_CONTEXTO);
    const justificativa = CONTEXTOS_JUSTIFICADOS.find((item) => item.padrao.test(contexto));

    if (justificativa) justificadas.push(`${relativo}: ${achado[0]} — ${justificativa.motivo}`);
    else falhas.push(`${relativo}: contém ${achado[0]} — endereço interno no artefato público`);
    break;
  }
}

console.log('ORÇAMENTO DE DESEMPENHO (KiB comprimido)\n');
for (const [nome, { limite, real }] of Object.entries(ORCAMENTO)) {
  const medido = real();
  const folga = ((limite - medido) / limite) * 100;
  const marca = medido > limite ? 'ESTOUROU' : `${folga.toFixed(0)}% de folga`;
  console.log(`  ${nome.padEnd(28)} ${medido.toFixed(1).padStart(7)} / ${String(limite).padStart(4)}   ${marca}`);
  if (medido > limite) falhas.push(`${nome}: ${medido.toFixed(1)} KiB excede o teto de ${limite} KiB`);
}

// Nenhum módulo do aplicativo autenticado pode entrar no pacote da landing.
// Verificado em 2026-08-24 num navegador real: 18 arquivos, nenhum deles.
const vazando = bundleDaLanding('.js')
  .map((caminho) => relative(DIST, caminho).replace(/^assets\//u, ''))
  .filter((nome) => MODULOS_DO_APLICATIVO.test(nome));
if (vazando.length > 0) {
  falhas.push(`módulo do aplicativo autenticado no pacote da landing: ${vazando.join(', ')}`);
}

const quantidadeJs = recursosDaHome('.js').length;
console.log(`  ${'arquivos javascript'.padEnd(28)} ${String(quantidadeJs).padStart(7)} / ${String(LIMITE_DE_ARQUIVOS_JS).padStart(4)}`);
if (quantidadeJs > LIMITE_DE_ARQUIVOS_JS) {
  falhas.push(`a home pede ${quantidadeJs} arquivos javascript, acima do teto de ${LIMITE_DE_ARQUIVOS_JS}`);
}

if (justificadas.length > 0) {
  console.log('\nOcorrências justificadas (reportadas, não escondidas):');
  for (const item of justificadas) console.log(`  · ${item}`);
}

if (falhas.length > 0) {
  console.error('\nArtefato público com problema:\n' + falhas.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log('\nArtefato público conferido: nenhum endereço interno, orçamento de desempenho respeitado.');
}
