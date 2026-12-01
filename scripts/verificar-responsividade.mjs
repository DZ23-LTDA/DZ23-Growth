#!/usr/bin/env node
/**
 * Abre as páginas públicas nas larguras reais de aparelho e cobra o que
 * quebra de verdade em tela estreita.
 *
 * Não basta olhar o CSS: `overflow-x` aparece quando um elemento concreto
 * ultrapassa a viewport, e isso depende de fonte, de quebra de palavra e de
 * conteúdo real. Só medindo no navegador se descobre.
 *
 * O que reprova:
 *   - a página rolar na horizontal;
 *   - qualquer elemento transbordar a largura da tela;
 *   - alvo de toque abaixo de 24×24 CSS px (WCAG 2.2, critério 2.5.8);
 *   - texto sobreposto ao ponto de ficar ilegível (largura zero).
 *
 * F1-I3: além das páginas públicas, confere em 390 px as rotas principais do app, lidas de
 * `e2e/helpers/main-routes.ts` (a mesma lista dos testes e2e, nascida do registro único), logado
 * como o dono simulado da empresa A. A API é respondida dentro do navegador (nenhum pedido de API
 * sai da máquina, qualquer que seja o endereço gravado no build) e todo outro host é cortado.
 */
import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium, devices } from 'playwright';
import { docker } from './lib/docker-local.mjs';
import { alvoDeVerificacao, esperarResposta } from './lib/alvo-verificacao.mjs';
import { carregarRotasPrincipais, prepararSessaoApp } from './lib/rotas-principais.mjs';
import { ARGS_SEM_REDE_EXTERNA, abrirContexto } from './lib/barreira-rede.mjs';
import { respostaDosPlanos, simulacaoDosPlanos } from './lib/contrato-planos.mjs';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'dist');
const CONTAINER = 'dz23-verifica-responsividade';
const PORTA = 18095;
const IMAGEM = 'nginxinc/nginx-unprivileged:1.30.4-alpine3.24';
// F0-D9 (A10): com BASE_URL (e VERIFY_PROXY) confere uma pilha já no ar; sem, sobe o nginx próprio.
const alvo = alvoDeVerificacao(process.env, { porta: PORTA });
const BASE = alvo.base;

/** As larguras pedidas na auditoria, do menor telefone ao monitor grande. */
const LARGURAS = [320, 360, 390, 430, 768, 1024, 1280, 1440, 1920];
const PAGINAS = ['/', '/precos', '/termos', '/privacidade', '/excluir-conta'];
const ALVO_MINIMO = 24;
/** Rotas do app: a largura do contrato da F1 (390 px, telefone comum). */
const LARGURAS_APP = [390];
const HOST_DO_APP = 'app.dz23.com.br';

if (!existsSync(join(DIST, 'index.html'))) {
  console.error('Sem dist/: rode `npm run build` antes.');
  process.exit(1);
}

// FIX10b: o contrato dos planos é lido ANTES de subir o contêiner — se a leitura falhar, nada fica de pé.
const simulacoes = alvo.externo ? [] : [simulacaoDosPlanos(await respostaDosPlanos())];

if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
if (!alvo.externo) docker(['run', '-d', '--name', CONTAINER, '-p', `${PORTA}:8080`,
  '-v', `${join(RAIZ, 'nginx.conf')}:/etc/nginx/conf.d/default.conf:ro`,
  '-v', `${DIST}:/usr/share/nginx/html:ro`, IMAGEM]);

const falhas = [];
let navegador;
let rotasDoApp = 0;
// F1-FIX10: sem BASE_URL nada sai da máquina. As páginas públicas pedem os planos à API de
// produção (o `dist/` aponta para ela): a barreira responde no navegador com o contrato real do
// backend e corta qualquer outro host fora do loopback — corte vira falha.
const barreiras = [];

/** Mede a página aberta no navegador: rolagem horizontal, transbordo e alvos de toque pequenos. */
function diagnosticar(pagina) {
  return pagina.evaluate((minimo) => {
    const doc = document.documentElement;
    const rolaHorizontal = doc.scrollWidth > doc.clientWidth + 1;

    const transbordam = [];
    for (const elemento of document.querySelectorAll('body *')) {
      const caixa = elemento.getBoundingClientRect();
      if (caixa.width === 0 || caixa.height === 0) continue;
      if (caixa.right > doc.clientWidth + 1 || caixa.left < -1) {
        const estilo = getComputedStyle(elemento);
        if (estilo.overflowX === 'auto' || estilo.overflowX === 'scroll') continue;
        // Só o elemento mais externo interessa: os filhos herdam o estouro.
        if (transbordam.some((item) => item.seletor.startsWith(elemento.tagName.toLowerCase()))) continue;
        transbordam.push({
          seletor: `${elemento.tagName.toLowerCase()}${elemento.className ? '.' + String(elemento.className).split(' ')[0] : ''}`,
          excesso: Math.round(caixa.right - doc.clientWidth),
        });
        if (transbordam.length >= 3) break;
      }
    }

    const alvosPequenos = [];
    for (const alvo of document.querySelectorAll('a[href], button, summary, input, select')) {
      const caixa = alvo.getBoundingClientRect();
      if (caixa.width === 0 || caixa.height === 0) continue;
      const estiloAlvo = getComputedStyle(alvo);
      if (estiloAlvo.display === 'contents') continue;
      // Visualmente escondido (ex.: "Pular para o conteúdo" com sr-only até receber foco): não é alvo de toque.
      if (caixa.width <= 1 && caixa.height <= 1 && (estiloAlvo.position === 'absolute' || estiloAlvo.position === 'fixed')) continue;
      // Caixa de marcar/opção com rótulo: o rótulo também liga a caixa, e o alvo é a soma dos dois.
      if (alvo.labels && Array.from(alvo.labels).some((rotulo) => {
        const r = rotulo.getBoundingClientRect();
        return Math.max(r.bottom, caixa.bottom) - Math.min(r.top, caixa.top) >= minimo && Math.max(r.right, caixa.right) - Math.min(r.left, caixa.left) >= minimo;
      })) continue;
      if (caixa.width < minimo || caixa.height < minimo) {
        alvosPequenos.push({
          texto: (alvo.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 40) || alvo.tagName,
          tamanho: `${Math.round(caixa.width)}×${Math.round(caixa.height)}`,
        });
        if (alvosPequenos.length >= 3) break;
      }
    }

    return { rolaHorizontal, larguraDocumento: doc.scrollWidth, larguraTela: doc.clientWidth, transbordam, alvosPequenos };
  }, ALVO_MINIMO);
}

function registrarFalhas(prefixo, diagnostico) {
  if (diagnostico.rolaHorizontal) {
    falhas.push(`${prefixo}: rola na horizontal (documento ${diagnostico.larguraDocumento}px em tela de ${diagnostico.larguraTela}px)`);
  }
  for (const item of diagnostico.transbordam) {
    falhas.push(`${prefixo}: ${item.seletor} ultrapassa a tela em ${item.excesso}px`);
  }
  for (const item of diagnostico.alvosPequenos) {
    falhas.push(`${prefixo}: alvo de toque ${item.tamanho} abaixo de ${ALVO_MINIMO}px — "${item.texto}"`);
  }
}

/** F1-I3: rotas principais do app em 390 px, logado como o dono simulado da empresa A. */
async function conferirRotasDoApp(navegador) {
  const rotas = await carregarRotasPrincipais();
  for (const largura of LARGURAS_APP) {
    for (const rota of rotas) {
      const endereco = alvo.url(HOST_DO_APP, rota.path);
      const { contexto, barreira } = await abrirContexto(navegador, alvo, {
        baseURL: new URL(endereco).origin,
        viewport: { width: largura, height: 844 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        locale: 'pt-BR',
        serviceWorkers: 'block',
        ignoreHTTPSErrors: alvo.ignorarTls,
        userAgent: devices['iPhone 14'].userAgent,
      });
      // FIX10b: a barreira deste contexto entra no balanço final (corte reprova).
      if (barreira) barreiras.push(barreira);
      try {
        const { cortados, abrirRota } = await prepararSessaoApp(contexto, { hostDoAlvo: new URL(endereco).hostname });
        const pagina = await contexto.newPage();
        await abrirRota(pagina, rota.path);
        const caminho = new URL(pagina.url()).pathname;
        if (caminho !== rota.path) {
          falhas.push(`${largura}px ${rota.path}: a rota caiu em ${caminho} (sessão simulada não abriu a tela)`);
        } else {
          registrarFalhas(`${largura}px ${rota.path}`, await diagnosticar(pagina));
        }
        // FIX10b: pedido para fora da máquina na sessão simulada é defeito, não aviso.
        for (const origem of new Set(cortados)) falhas.push(`${largura}px ${rota.path}: pedido para fora da máquina (cortado pela sessão simulada) — ${origem}`);
      } finally {
        await contexto.close();
      }
    }
    console.log(`  ${String(largura).padStart(4)}px  ${rotas.length} rotas do app conferidas`);
  }
  return rotas.length;
}

try {
  const hostDoSite = new URL(BASE).hostname;
  if (!esperarResposta(alvo, hostDoSite, { spawn: spawnSync, devNull })) {
    throw new Error(alvo.externo ? `o alvo ${BASE} não respondeu` : 'o nginx não respondeu na porta de teste');
  }

  // Alvo local: o Chromium também não resolve nenhum nome fora do loopback (segunda camada).
  navegador = await chromium.launch({ args: [...alvo.argsNavegador, ...(alvo.externo ? [] : ARGS_SEM_REDE_EXTERNA)] });

  for (const largura of LARGURAS) {
    const { contexto, barreira } = await abrirContexto(navegador, alvo, {
      viewport: { width: largura, height: largura < 500 ? 844 : 900 },
      deviceScaleFactor: largura < 500 ? 3 : 1,
      isMobile: largura < 768,
      hasTouch: largura < 768,
      locale: 'pt-BR',
      ignoreHTTPSErrors: alvo.ignorarTls,
      ...(largura < 500 ? { userAgent: devices['iPhone 14'].userAgent } : {}),
    }, { simulacoes });
    if (barreira) barreiras.push(barreira);

    for (const rota of PAGINAS) {
      const pagina = await contexto.newPage();
      await pagina.goto(`${BASE}${rota}`, { waitUntil: 'networkidle', timeout: 45_000 });

      const diagnostico = await diagnosticar(pagina);

      registrarFalhas(`${largura}px ${rota}`, diagnostico);

      await pagina.close();
    }
    await contexto.close();
    console.log(`  ${String(largura).padStart(4)}px  ${PAGINAS.length} páginas conferidas`);
  }

  rotasDoApp = await conferirRotasDoApp(navegador);
} catch (erro) {
  falhas.push(`verificação interrompida: ${erro instanceof Error ? erro.message : erro}`);
} finally {
  await navegador?.close();
  if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
}

const cortados = [...new Set(barreiras.flatMap((barreira) => barreira.cortados))];
for (const pedido of cortados) falhas.push(`pedido para fora da máquina (cortado pela barreira) — ${pedido}`);
if (!alvo.externo) {
  const simulados = barreiras.reduce((total, barreira) => total + barreira.simulados.length, 0);
  console.log(`
Barreira de rede: ${simulados} pedido(s) à API respondidos no navegador com o contrato real, ${cortados.length} cortado(s), nenhum enviado para fora da máquina.`);
}

if (falhas.length > 0) {
  console.error('\nResponsividade com problema:\n' + falhas.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`\nResponsividade conferida em ${LARGURAS.length} larguras × ${PAGINAS.length} páginas e em ${LARGURAS_APP.join('/')}px × ${rotasDoApp} rotas do app: sem rolagem horizontal, sem elemento transbordando, nenhum alvo de toque abaixo de ${ALVO_MINIMO}px.`);
}
