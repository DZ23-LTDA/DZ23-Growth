#!/usr/bin/env node
/**
 * Confere a superfície pública EM PRODUÇÃO, pela rede, como o Google a vê.
 *
 * Os portões locais (`verify:routing`, `verify:browser`) rodam contra o build
 * antes de publicar. Este roda contra o que está no ar. Existe porque a mesma
 * família de defeito já apareceu quatro vezes nesta missão: verificar num
 * contexto e publicar em outro. Um build aprovado não prova que o que está
 * servido hoje continua certo — configuração de proxy muda, deploy falha pela
 * metade, certificado expira.
 *
 * Sai com código 1 em qualquer divergência, para poder rodar em cron.
 *
 * Uso:  node scripts/verificar-producao-publica.mjs [--json]
 */
const PUBLICO = 'https://www.dz23.com.br';
const APLICACAO = 'https://app.dz23.com.br';
const APICE = 'https://dz23.com.br';
const API = 'https://api.dz23.com.br';

/** Dias mínimos de validade do certificado antes de virar problema. */
const DIAS_MINIMOS_DE_TLS = 14;

const falhas = [];
const anota = (mensagem) => falhas.push(mensagem);

/**
 * Lê a validade do certificado pela conexão TLS de verdade. Sem biblioteca
 * externa: o módulo `tls` do Node entrega o certificado apresentado.
 */
async function diasAteExpirarTls(dominio) {
  const { connect } = await import('node:tls');
  return new Promise((resolve) => {
    const socket = connect({ host: dominio, port: 443, servername: dominio, timeout: 10_000 }, () => {
      const certificado = socket.getPeerCertificate();
      socket.end();
      if (!certificado?.valid_to) { resolve(undefined); return; }
      resolve(Math.floor((Date.parse(certificado.valid_to) - Date.now()) / 86_400_000));
    });
    socket.on('error', () => resolve(undefined));
    socket.on('timeout', () => { socket.destroy(); resolve(undefined); });
  });
}

async function pedir(url, { host, seguirRedirect = false } = {}) {
  const resposta = await fetch(url, {
    redirect: seguirRedirect ? 'follow' : 'manual',
    headers: host ? { host } : {},
    signal: AbortSignal.timeout(20_000),
  });
  return {
    status: resposta.status,
    h: resposta.headers,
    tipo: resposta.headers.get('content-type') ?? '',
    cacheControl: resposta.headers.get('cache-control') ?? '',
    destino: resposta.headers.get('location') ?? '',
    corpo: await resposta.text(),
  };
}

/** Arquivos que o rastreador busca por nome fixo. Foram estes que caíram para 404. */
const ARQUIVOS = [
  ['/robots.txt', 'text/plain'],
  ['/sitemap.xml', 'xml'],
  ['/llms.txt', 'text/plain'],
  ['/favicon.ico', 'image/'],
];

const PAGINAS = ['/', '/termos', '/privacidade', '/excluir-conta'];

async function main() {
  for (const [caminho, tipoEsperado] of ARQUIVOS) {
    const r = await pedir(`${PUBLICO}${caminho}`);
    if (r.status !== 200) anota(`${caminho}: HTTP ${r.status}, esperava 200`);
    else if (!r.tipo.includes(tipoEsperado)) anota(`${caminho}: content-type ${r.tipo}`);
  }

  for (const rota of PAGINAS) {
    const r = await pedir(`${PUBLICO}${rota}`);
    if (r.status !== 200) { anota(`${rota}: HTTP ${r.status}, esperava 200`); continue; }

    const url = rota === '/' ? `${PUBLICO}/` : `${PUBLICO}${rota}`;
    const canonical = /<link[^>]*rel="canonical"[^>]*href="([^"]+)"/u.exec(r.corpo)?.[1];
    if (canonical !== url) anota(`${rota}: canonical é ${canonical ?? 'ausente'}, esperava ${url}`);

    const titulo = /<title>([^<]*)<\/title>/u.exec(r.corpo)?.[1] ?? '';
    if (!titulo) anota(`${rota}: sem <title>`);

    if (/127\.0\.0\.1:\d+/u.test(r.corpo)) anota(`${rota}: endereço interno no HTML público`);

    // `no-store` desliga o back/forward cache do navegador.
    if (/no-store/u.test(r.cacheControl)) anota(`${rota}: Cache-Control ${r.cacheControl} impede o bfcache`);
    if (r.h.get('x-robots-tag')) anota(`${rota}: página pública recebeu X-Robots-Tag indevido`);
  }

  // Títulos precisam ser distintos: quatro páginas com o mesmo título são
  // quatro páginas duplicadas para quem indexa.
  const titulos = await Promise.all(PAGINAS.map(async (rota) => {
    const r = await pedir(`${PUBLICO}${rota}`);
    return /<title>([^<]*)<\/title>/u.exec(r.corpo)?.[1] ?? rota;
  }));
  if (new Set(titulos).size !== titulos.length) anota(`títulos repetidos entre páginas: ${titulos.join(' | ')}`);

  // Toda URL anunciada no sitemap tem de existir.
  const sitemap = await pedir(`${PUBLICO}/sitemap.xml`);
  const urls = [...sitemap.corpo.matchAll(/<loc>([^<]+)<\/loc>/gu)].map((m) => m[1]);
  if (urls.length === 0) anota('sitemap.xml não declara nenhuma URL');
  for (const url of urls) {
    const r = await pedir(url);
    if (r.status !== 200) anota(`sitemap anuncia ${url}, que responde ${r.status}`);
  }

  // Endereço desconhecido tem de ser 404 de verdade, e a página de erro não
  // pode se declarar canônica da home.
  const erro = await pedir(`${PUBLICO}/rota-inexistente-verificacao-${Date.now()}`);
  if (erro.status !== 404) anota(`endereço desconhecido devolveu ${erro.status}, não 404`);
  if (/rel="canonical"/u.test(erro.corpo)) anota('a página 404 declara canonical');
  if (!/name="robots"[^>]*noindex/u.test(erro.corpo)) anota('a página 404 não está como noindex');

  // Dados estruturados no HTML servido, não só depois de hidratar.
  const home = await pedir(`${PUBLICO}/`);
  const bloco = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/u.exec(home.corpo);
  if (!bloco) anota('sem dados estruturados no HTML da home');
  else {
    try {
      const tipos = (JSON.parse(bloco[1])['@graph'] ?? []).map((no) => no['@type']);
      for (const esperado of ['Organization', 'WebSite', 'FAQPage']) {
        if (!tipos.includes(esperado)) anota(`dados estruturados sem ${esperado}`);
      }
    } catch (e) {
      anota(`dados estruturados inválidos: ${e instanceof Error ? e.message : e}`);
    }
  }

  // A aplicação autenticada não pode ser rastreável como o site público.
  const robotsApp = await pedir(`${APLICACAO}/robots.txt`);
  if (robotsApp.status !== 200) anota(`app.dz23.com.br/robots.txt: HTTP ${robotsApp.status}`);
  else if (!/Disallow:\s*\/\s*$/mu.test(robotsApp.corpo)) anota('app.dz23.com.br não bloqueia o rastreamento');

  // ── A API precisa estar de pé: o site público leva ao checkout e ao login,
  // e ambos falham em silêncio para o visitante se a API estiver fora.
  for (const [caminho, nome] of [['/api/health', 'saúde'], ['/api/live', 'vivacidade'], ['/api/ready', 'prontidão']]) {
    try {
      const r = await pedir(`${API}${caminho}`);
      if (r.status !== 200) anota(`API ${nome} (${caminho}): HTTP ${r.status}`);
    } catch (e) {
      anota(`API ${nome} (${caminho}): inacessível — ${e instanceof Error ? e.message : e}`);
    }
  }

  // Versão publicada: serve para saber, num alerta, qual build está no ar.
  try {
    const versao = await pedir(`${API}/api/version`);
    if (versao.status !== 200) anota(`API versão: HTTP ${versao.status}`);
  } catch (e) {
    anota(`API versão: inacessível — ${e instanceof Error ? e.message : e}`);
  }

  // ── TLS: um certificado vencido derruba o site inteiro sem aviso prévio, e
  // o alerta precisa chegar com folga para renovar, não no dia.
  for (const dominio of ['www.dz23.com.br', 'api.dz23.com.br', 'app.dz23.com.br']) {
    const dias = await diasAteExpirarTls(dominio);
    if (dias === undefined) anota(`TLS ${dominio}: não foi possível ler o certificado`);
    else if (dias < DIAS_MINIMOS_DE_TLS) anota(`TLS ${dominio}: expira em ${dias} dia(s)`);
  }

  // ── A aplicação autenticada precisa responder às rotas dela ────────────
  // Uma correção de SEO no site institucional já derrubou isto uma vez.
  for (const rota of ['/auth/login', '/dashboard', '/dashboard/planos', '/onboarding', '/planos']) {
    const r = await pedir(`${APLICACAO}${rota}`);
    if (r.status !== 200) anota(`app.dz23.com.br${rota}: HTTP ${r.status}, esperava 200`);
    if (r.h.get('x-robots-tag') !== 'noindex, nofollow') {
      anota(`app.dz23.com.br${rota}: X-Robots-Tag é "${r.h.get('x-robots-tag') ?? 'ausente'}"`);
    }
  }

  for (const rota of ['/auth/login', '/checkout', '/pricing/checkout', '/onboarding']) {
    const r = await pedir(`${PUBLICO}${rota}`);
    if (r.h.get('x-robots-tag') !== 'noindex, nofollow') {
      anota(`www.dz23.com.br${rota}: X-Robots-Tag é "${r.h.get('x-robots-tag') ?? 'ausente'}"`);
    }
  }

  // A casca da aplicação precisa dos mesmos cabeçalhos que o site.
  const OBRIGATORIOS = ['strict-transport-security', 'content-security-policy', 'x-frame-options',
    'x-content-type-options', 'referrer-policy', 'permissions-policy', 'cache-control'];
  for (const [base, rota, cacheEsperado] of [[APLICACAO, '/dashboard', 'no-store'], [PUBLICO, '/', 'no-cache']]) {
    const r = await pedir(`${base}${rota}`);
    const ausentes = OBRIGATORIOS.filter((h) => !r.h.get(h));
    if (ausentes.length > 0) anota(`${base}${rota}: sem os cabeçalhos ${ausentes.join(', ')}`);
    else if (!(r.h.get('cache-control') ?? '').includes(cacheEsperado)) {
      anota(`${base}${rota}: Cache-Control é "${r.h.get('cache-control')}", esperava ${cacheEsperado}`);
    }
  }

  // O ápice tem de levar ao www preservando o caminho.
  const apice = await pedir(`${APICE}/termos`);
  if (!/^30[18]$/u.test(String(apice.status))) anota(`ápice /termos devolveu ${apice.status}, esperava redirect permanente`);
  else if (apice.destino !== `${PUBLICO}/termos`) anota(`ápice /termos redireciona para ${apice.destino}`);
}

await main().catch((erro) => anota(`verificação interrompida: ${erro instanceof Error ? erro.message : erro}`));

const carimbo = new Date().toISOString();
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ carimbo, ok: falhas.length === 0, falhas }));
} else if (falhas.length > 0) {
  console.error(`[${carimbo}] superfície pública com problema:\n` + falhas.map((f) => `  - ${f}`).join('\n'));
} else {
  console.log(`[${carimbo}] superfície pública em produção conferida: arquivos de crawl, canonical por página, títulos distintos, sitemap coerente, 404 real, dados estruturados, aplicação bloqueada ao rastreador, ápice redirecionando, API de pé, aplicação respondendo e certificados com validade.`);
}
process.exitCode = falhas.length > 0 ? 1 : 0;
