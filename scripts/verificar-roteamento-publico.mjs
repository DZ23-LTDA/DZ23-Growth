#!/usr/bin/env node
/**
 * Sobe o nginx de produção com o `dist` real e audita o roteamento público.
 *
 * História deste arquivo, que explica o formato dele: uma terceira lista de
 * rotas mantida à mão no nginx divergiu na primeira oportunidade. `/termos` foi
 * criado no roteador e no build, esquecido na lista, e passou a devolver erro.
 * `/privacidade` quebrou de outro jeito — `try_files $uri/` redireciona 301
 * para a URL com barra final. E, pior, a lista rejeitava tudo que não fosse
 * página: `robots.txt`, `sitemap.xml` e `llms.txt` viraram 404 em produção,
 * porque o `return 404` roda antes do `try_files`.
 *
 * A versão anterior deste verificador conferia páginas e não conferia esses
 * três arquivos — exatamente os que quebraram. Agora confere o conjunto que o
 * Google realmente busca, e imprime a matriz de status.
 *
 * Usa o nginx de verdade, com a configuração de verdade e o build de verdade.
 * Nenhuma leitura de arquivo substitui isso.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractVisibleText } from './lib/html-visible-text.mjs';
import { docker } from './lib/docker-local.mjs';
import { alvoDeVerificacao, esperarResposta } from './lib/alvo-verificacao.mjs';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'dist');
const CONTAINER = 'dz23-verifica-roteamento';
const PORTA = 18099;
// F0-D9 (A10): com BASE_URL (e VERIFY_PROXY) confere uma pilha já no ar; sem, sobe o nginx próprio.
const alvo = alvoDeVerificacao(process.env, { porta: PORTA });
// F0-E1: o arquivo temporário do curl sai da pasta temporária do sistema (no Windows o /tmp do
// curl do Git não é o mesmo do Node).
const ARQUIVO_RESPOSTA = join(tmpdir(), 'dz23-verifica-rota.out');
const IMAGEM = 'nginxinc/nginx-unprivileged:1.30.4-alpine3.24';
const ORIGEM_CANONICA = 'https://www.dz23.com.br';
const ORIGEM_APLICACAO = 'https://app.dz23.com.br';

/** Prefixos que jamais podem aparecer no sitemap nem ser rastreáveis. */
const PREFIXOS_PRIVADOS = ['/dashboard', '/auth', '/admin', '/api', '/onboarding'];

function analisarUrlDaOrigem(valor, origemEsperada) {
  try {
    const url = new URL(valor);
    return url.origin === origemEsperada && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

if (!existsSync(join(DIST, 'index.html'))) {
  console.error('Sem dist/: rode `npm run build` antes.');
  process.exit(1);
}

/** As páginas que o build pré-renderizou, descobertas do próprio dist. */
function paginasPreRenderizadas() {
  const rotas = ['/'];
  for (const entrada of readdirSync(DIST, { withFileTypes: true })) {
    if (!entrada.isDirectory() || entrada.name === 'assets') continue;
    if (existsSync(join(DIST, entrada.name, 'index.html'))) rotas.push(`/${entrada.name}`);
  }
  return rotas;
}


if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
if (!alvo.externo) docker(['run', '-d', '--name', CONTAINER, '-p', `${PORTA}:8080`,
  '-v', `${join(RAIZ, 'nginx.conf')}:/etc/nginx/conf.d/default.conf:ro`,
  '-v', `${DIST}:/usr/share/nginx/html:ro`, IMAGEM]);

const falhas = [];
const matriz = [];

try {
  if (!esperarResposta(alvo, 'www.dz23.com.br', { spawn: spawnSync, devNull })) {
    falhas.push(alvo.externo ? `o alvo ${alvo.base} não respondeu` : 'o nginx não respondeu na porta de teste');
    throw new Error('nginx indisponível');
  }

  /** Uma requisição, sem seguir redirect: um 301 tem de aparecer como 301. */
  const respostasAuditadas = new Map();
  const pedir = (caminho, host = 'www.dz23.com.br') => {
    const chave = `${host}|${caminho}`;
    const respostaExistente = respostasAuditadas.get(chave);
    if (respostaExistente) return respostaExistente;
    const saida = execFileSync('curl', ['-s', '--max-redirs', '0', '-o', ARQUIVO_RESPOSTA,
      '-w', '%{http_code}|%{content_type}|%{redirect_url}',
      ...alvo.curl(host), alvo.url(host, caminho)], { encoding: 'utf8' });
    const [status, tipo, destino] = saida.trim().split('|');
    const corpo = readFileSync(ARQUIVO_RESPOSTA, 'utf8');
    const texto = extractVisibleText(corpo);
    const canonical = /<link[^>]+rel="canonical"[^>]+href="([^"]+)"/u.exec(corpo)?.[1] ?? '';
    const title = /<title>([^<]*)<\/title>/u.exec(corpo)?.[1] ?? '';
    const naoIndexavel = /<meta[^>]+name="robots"[^>]+content="[^"]*noindex/u.test(corpo);
    const resposta = { status, tipo: tipo ?? '', destino: destino ?? '', corpo, texto, canonical, title, naoIndexavel };
    respostasAuditadas.set(chave, resposta);
    return resposta;
  };

  const registrar = (url, r, extra) => matriz.push({
    url, status: r.status,
    indexavel: r.status !== '200' ? '—' : r.naoIndexavel ? 'não' : 'sim',
    canonical: r.canonical || '—', ...extra,
  });

  const cabecalhos = (caminho, host = 'www.dz23.com.br') => execFileSync(
    'curl',
    ['-sI', ...alvo.curl(host), alvo.url(host, caminho)],
    { encoding: 'utf8' },
  ).toLowerCase();

  const home = pedir('/');

  // ── 1. Arquivos que o rastreador busca por nome fixo ─────────────────────
  // Foram estes que o `return 404` derrubou. `.txt` e `.xml` não casam com o
  // bloco de extensões estáticas do nginx, então dependem do `location /`.
  const ARQUIVOS_DE_CRAWL = [
    ['/robots.txt', 'text/plain'],
    ['/sitemap.xml', 'xml'],
    ['/llms.txt', 'text/plain'],
    ['/favicon.ico', 'image/'],
    ['/manifest.webmanifest', 'manifest'],
  ];
  for (const [caminho, tipoEsperado] of ARQUIVOS_DE_CRAWL) {
    const r = pedir(caminho);
    if (r.status !== '200') falhas.push(`${caminho}: esperava 200, veio ${r.status} — o rastreador não consegue ler`);
    else if (!r.tipo.includes(tipoEsperado)) falhas.push(`${caminho}: content-type ${r.tipo}, esperava ${tipoEsperado}`);
    registrar(caminho, r, { emSitemap: '—', origem: 'nome fixo' });
  }

  // ── 2. Páginas pré-renderizadas ──────────────────────────────────────────
  const respostasPreRenderizadas = new Map();
  for (const rota of paginasPreRenderizadas()) {
    const r = pedir(rota);
    respostasPreRenderizadas.set(rota, r);
    if (r.status !== '200') falhas.push(`${rota}: esperava 200, veio ${r.status}`);
    else if (r.texto.length < 300) falhas.push(`${rota}: só ${r.texto.length} caracteres — conteúdo raso, o Google trata como soft 404`);
    else if (rota !== '/' && r.texto === home.texto) falhas.push(`${rota}: serviu o conteúdo da home`);
    if (r.status === '200' && !r.canonical) falhas.push(`${rota}: sem canonical`);
    if (r.status === '200' && r.canonical && !analisarUrlDaOrigem(r.canonical, ORIGEM_CANONICA)) {
      falhas.push(`${rota}: canonical aponta para fora da origem canônica (${r.canonical})`);
    }
    if (r.status === '200' && rota !== '/' && r.canonical === `${ORIGEM_CANONICA}/`) {
      falhas.push(`${rota}: canonical aponta para a home — o Google descarta a página`);
    }
    registrar(rota, r, { emSitemap: '?', origem: 'pré-renderizada' });
  }

  // ── 3. Sitemap: toda URL anunciada tem de existir ────────────────────────
  const sitemap = pedir('/sitemap.xml');
  const urlsDoSitemap = [...sitemap.corpo.matchAll(/<loc>([^<]+)<\/loc>/gu)].map((m) => m[1]);
  if (sitemap.status === '200' && urlsDoSitemap.length === 0) {
    falhas.push('sitemap.xml não declara nenhuma URL');
  }
  for (const url of urlsDoSitemap) {
    const urlAnalisada = analisarUrlDaOrigem(url, ORIGEM_CANONICA);
    if (!urlAnalisada || urlAnalisada.search || urlAnalisada.hash) {
      falhas.push(`sitemap anuncia URL fora da origem canônica: ${url}`);
      continue;
    }
    const caminho = urlAnalisada.pathname || '/';
    if (PREFIXOS_PRIVADOS.some((p) => caminho.startsWith(p))) {
      falhas.push(`sitemap anuncia rota privada: ${caminho}`);
    }
    const r = respostasPreRenderizadas.get(caminho);
    if (!r) {
      falhas.push(`sitemap anuncia ${caminho}, que não foi pré-renderizada`);
      continue;
    }
    if (r.status !== '200') falhas.push(`sitemap anuncia ${caminho}, que responde ${r.status}`);
    if (r.status === '200' && r.canonical && r.canonical !== url) {
      falhas.push(`${caminho}: sitemap diz ${url}, canonical diz ${r.canonical}`);
    }
    const linha = matriz.find((item) => item.url === caminho);
    if (linha) linha.emSitemap = 'sim'; else registrar(caminho, r, { emSitemap: 'sim', origem: 'sitemap' });
  }
  for (const linha of matriz) if (linha.emSitemap === '?') linha.emSitemap = 'não';

  // ── 4. Endereços inexistentes ────────────────────────────────────────────
  // /sign/<token> era a assinatura eletrônica avançada, removida da v1 (F0-B3): não pode voltar a
  // entregar a casca da aplicação no site institucional. O convite da equipe em campo (F0-B3/B6) também não.
  for (const rota of ['/pagina-que-nao-existe-123456', '/abcxyz-invalid-route', '/termos-inexistente-test', '/dashboard-falso', '/sign/token-de-exemplo', ['/equipe', 'campo'].join('-')]) {
    const r = pedir(rota);
    if (r.status !== '404') falhas.push(`${rota}: devolveu ${r.status}, não 404 — isso é soft 404 para o Google`);
    if (r.texto === home.texto) falhas.push(`${rota}: serviu o conteúdo da home`);
  }

  // ── 4b. A página de erro não pode se anunciar como a home ───────────────
  const erro = pedir('/pagina-que-nao-existe-123456');
  if (/rel="canonical"/u.test(erro.corpo)) {
    falhas.push('a página 404 declara canonical — o Google leria todo endereço inexistente como a home');
  }
  if (!erro.naoIndexavel) {
    falhas.push('a página 404 não está marcada como noindex');
  }

  // ── 4c. Cada host recebe o robots.txt que lhe cabe ──────────────────────
  // O mesmo container atende app., www. e o ápice. Sem separação, a aplicação
  // autenticada apareceria ao rastreador com as permissões do site público.
  const robotsPublico = pedir('/robots.txt', 'www.dz23.com.br');
  const robotsAplicacao = pedir('/robots.txt', 'app.dz23.com.br');
  if (robotsAplicacao.status !== '200') {
    falhas.push(`app.dz23.com.br/robots.txt devolveu ${robotsAplicacao.status}`);
  } else if (!/Disallow:\s*\/\s*$/mu.test(robotsAplicacao.corpo)) {
    falhas.push('app.dz23.com.br/robots.txt não bloqueia a aplicação inteira');
  }
  if (robotsPublico.corpo === robotsAplicacao.corpo) {
    falhas.push('www e app recebem o mesmo robots.txt');
  }

  // ── 4d. A aplicação autenticada precisa responder às rotas dela ─────────
  //
  // Este bloco existe porque a correção do soft 404 quebrou o produto: eu fiz
  // rota desconhecida devolver 404 com uma lista que só continha endereços do
  // site institucional, e a aplicação inteira passou a responder 404 —
  // /auth/login, /dashboard e tudo abaixo. No navegador ninguém percebia,
  // porque a página de erro é a mesma casca da SPA e o roteador assumia. Para
  // monitor, rastreador e qualquer cliente HTTP, o produto estava fora do ar.
  const ROTAS_DA_APLICACAO = [
    '/auth/login',
    '/dashboard',
    '/dashboard/vendas',
    '/dashboard/planos',
    '/dashboard/administracao/visao-geral',
    '/onboarding',
    '/planos',
  ];
  for (const rota of ROTAS_DA_APLICACAO) {
    const r = pedir(rota, ORIGEM_APLICACAO.replace('https://', ''));
    if (r.status !== '200') {
      falhas.push(`app.dz23.com.br${rota}: HTTP ${r.status} — a aplicação precisa receber a casca`);
    }
  }

  // Entradas administrativas/autenticadas no domínio público precisam chegar
  // ao host canônico da aplicação. Sem /login nesta lista, o alias comum
  // caía no 404 do site institucional enquanto /auth/login funcionava.
  for (const rota of ['/login', '/auth/login', '/dashboard']) {
    const r = pedir(rota);
    const destinoEsperado = `${ORIGEM_APLICACAO}${rota}`;
    if (r.status !== '308' || r.destino !== destinoEsperado) {
      falhas.push(`www.dz23.com.br${rota}: esperava 308 para ${destinoEsperado}, veio ${r.status} para ${r.destino || '(sem destino)'}`);
    }
  }

  // ── 4e. A casca da aplicação precisa dos mesmos cabeçalhos ──────────────
  //
  // `add_header` de um bloco filho no nginx não SOMA com o do pai, SUBSTITUI.
  // O `@aplicacao` não declarava nenhum e herdava os seis de segurança — mas
  // o Cache-Control só existia dentro de `location /`, então a aplicação era
  // servida sem instrução de cache. É assim que uma aba aberta acaba com um
  // index.html velho apontando para assets que o deploy já apagou.
  const CABECALHOS_OBRIGATORIOS = [
    'strict-transport-security', 'content-security-policy', 'x-frame-options',
    'x-content-type-options', 'referrer-policy', 'permissions-policy', 'cache-control',
  ];
  for (const [host, rota, cacheEsperado] of [
    ['app.dz23.com.br', '/dashboard', 'no-store'],
    ['www.dz23.com.br', '/', 'no-cache'],
  ]) {
    const bruto = cabecalhos(rota, host);
    const ausentes = CABECALHOS_OBRIGATORIOS.filter((h) => !bruto.includes(`${h}:`));
    if (ausentes.length > 0) falhas.push(`${host}${rota}: sem os cabeçalhos ${ausentes.join(', ')}`);
    if (!bruto.includes(`cache-control: ${cacheEsperado}`)) {
      falhas.push(`${host}${rota}: Cache-Control não é ${cacheEsperado}`);
    }
  }

  // ── 4g. App e fluxos com estado nunca podem herdar o canonical da home ─
  for (const [host, rota] of [
    ['app.dz23.com.br', '/'],
    ['app.dz23.com.br', '/auth/login'],
    ['app.dz23.com.br', '/dashboard'],
    ['www.dz23.com.br', '/auth/login'],
    ['www.dz23.com.br', '/checkout'],
    ['www.dz23.com.br', '/pricing/checkout'],
    ['www.dz23.com.br', '/onboarding'],
  ]) {
    const bruto = cabecalhos(rota, host);
    if (!bruto.includes('x-robots-tag: noindex, nofollow')) {
      falhas.push(`${host}${rota}: sem X-Robots-Tag noindex, nofollow`);
    }
  }
  for (const rota of paginasPreRenderizadas()) {
    const bruto = cabecalhos(rota);
    if (bruto.includes('x-robots-tag:')) {
      falhas.push(`www.dz23.com.br${rota}: página pública recebeu X-Robots-Tag indevido`);
    }
  }

  // ── 4f. O retorno do OAuth do Google precisa chegar ao lugar certo ──────
  //
  // O Google exige correspondência exata do redirect_uri e não segue
  // redirecionamento. O endereço registrado é o do ápice, e havia duas regras
  // no caminho: o redirect canônico do ápice para www, e o que manda /auth/*
  // para app.dz23.com.br. Qualquer uma delas antes desta mataria a
  // autorização com redirect_uri_mismatch.
  for (const host of ['dz23.com.br', 'www.dz23.com.br', 'app.dz23.com.br']) {
    const r = pedir('/auth/callback/google-calendar?code=teste&state=teste', host);
    if (r.status !== '302') {
      falhas.push(`${host}: retorno do OAuth devolveu ${r.status}, esperava 302`);
    } else if (!r.destino.includes('/settings/integrations/oauth/callback')) {
      falhas.push(`${host}: retorno do OAuth vai para ${r.destino}`);
    } else if (!r.destino.includes('code=teste') || !r.destino.includes('state=teste')) {
      falhas.push(`${host}: retorno do OAuth perdeu code ou state — a autorização falharia`);
    }
  }

  // ── 5. Rotas privadas não podem ser servidas como página pública ─────────
  for (const rota of ['/dashboard', '/dashboard/vendas', '/admin']) {
    const r = pedir(rota);
    if (r.status === '200' && !r.naoIndexavel) {
      falhas.push(`${rota}: responde 200 e é indexável`);
    }
    registrar(rota, r, { emSitemap: 'não', origem: 'privada' });
  }

  // ── 6. Rotas dinâmicas continuam entregando a aplicação ──────────────────
  // F1-B5: /precos virou página pré-renderizada (seção 2); /pricing segue
  // como rota de cliente que redireciona para ela.
  for (const rota of ['/checkout', '/pricing']) {
    const r = pedir(rota);
    if (r.status !== '200') falhas.push(`${rota}: rota dinâmica devolveu ${r.status}`);
    registrar(rota, r, { emSitemap: matriz.find((i) => i.url === rota)?.emSitemap ?? 'não', origem: 'dinâmica' });
  }

  // ── 7. Links internos das páginas rastreáveis ────────────────────────────
  // O login é um destino legítimo do site público. A consulta parte desta
  // constante confiável; links extraídos do HTML apenas consultam o resultado
  // já auditado e nunca se transformam em um novo destino de rede.
  pedir('/auth/login');
  const quebrados = new Set();
  for (const rota of paginasPreRenderizadas()) {
    const pagina = pedir(rota);
    const hrefs = [...pagina.corpo.matchAll(/href="(\/[^"#?]*)"/gu)].map((m) => m[1]);
    for (const href of new Set(hrefs)) {
      if (href.startsWith('/assets/')) continue;
      const r = respostasAuditadas.get(`www.dz23.com.br|${href}`);
      if (!r) {
        quebrados.add(`${href} (rota não auditada) — apontado por ${rota}`);
        continue;
      }
      if (r.status === '200') continue;
      // Um 3xx para o subdomínio da aplicação é o comportamento correto: o
      // site institucional entrega /auth e /dashboard para app.dz23.com.br.
      if (/^30[178]$/u.test(r.status) && analisarUrlDaOrigem(r.destino, ORIGEM_APLICACAO)) continue;
      quebrados.add(`${href} (${r.status}${r.destino ? ` → ${r.destino}` : ''}) — apontado por ${rota}`);
    }
  }
  for (const item of quebrados) falhas.push(`link interno quebrado: ${item}`);
} catch (erro) {
  if (falhas.length === 0) falhas.push(`verificação interrompida: ${erro instanceof Error ? erro.message : erro}`);
} finally {
  if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
}

if (matriz.length > 0) {
  console.log('\nMATRIZ DE STATUS\n');
  console.log('  URL                        STATUS  INDEXÁVEL  EM SITEMAP  ORIGEM');
  for (const l of matriz) {
    console.log(`  ${String(l.url).padEnd(26)} ${String(l.status).padEnd(7)} ${String(l.indexavel).padEnd(10)} ${String(l.emSitemap).padEnd(11)} ${l.origem}`);
  }
  console.log('');
}

if (falhas.length > 0) {
  console.error('Roteamento público com problema:\n' + falhas.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Roteamento público conferido ${alvo.externo ? `em ${alvo.base}` : 'no nginx real'}: arquivos de crawl servidos, páginas próprias, sitemap coerente, 404 real, rotas dinâmicas intactas, zero link interno quebrado.`);
}
