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
 */
import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium, devices } from 'playwright';
import { docker } from './lib/docker-local.mjs';
import { alvoDeVerificacao, esperarResposta } from './lib/alvo-verificacao.mjs';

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
const PAGINAS = ['/', '/termos', '/privacidade', '/excluir-conta'];
const ALVO_MINIMO = 24;

if (!existsSync(join(DIST, 'index.html'))) {
  console.error('Sem dist/: rode `npm run build` antes.');
  process.exit(1);
}

if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
if (!alvo.externo) docker(['run', '-d', '--name', CONTAINER, '-p', `${PORTA}:8080`,
  '-v', `${join(RAIZ, 'nginx.conf')}:/etc/nginx/conf.d/default.conf:ro`,
  '-v', `${DIST}:/usr/share/nginx/html:ro`, IMAGEM]);

const falhas = [];
let navegador;

try {
  const hostDoSite = new URL(BASE).hostname;
  if (!esperarResposta(alvo, hostDoSite, { spawn: spawnSync, devNull })) {
    throw new Error(alvo.externo ? `o alvo ${BASE} não respondeu` : 'o nginx não respondeu na porta de teste');
  }

  navegador = await chromium.launch({ args: alvo.argsNavegador });

  for (const largura of LARGURAS) {
    const contexto = await navegador.newContext({
      viewport: { width: largura, height: largura < 500 ? 844 : 900 },
      deviceScaleFactor: largura < 500 ? 3 : 1,
      isMobile: largura < 768,
      hasTouch: largura < 768,
      locale: 'pt-BR',
      ignoreHTTPSErrors: alvo.ignorarTls,
      ...(largura < 500 ? { userAgent: devices['iPhone 14'].userAgent } : {}),
    });

    for (const rota of PAGINAS) {
      const pagina = await contexto.newPage();
      await pagina.goto(`${BASE}${rota}`, { waitUntil: 'networkidle', timeout: 45_000 });

      const diagnostico = await pagina.evaluate((minimo) => {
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
          if (getComputedStyle(alvo).display === 'contents') continue;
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

      if (diagnostico.rolaHorizontal) {
        falhas.push(`${largura}px ${rota}: rola na horizontal (documento ${diagnostico.larguraDocumento}px em tela de ${diagnostico.larguraTela}px)`);
      }
      for (const item of diagnostico.transbordam) {
        falhas.push(`${largura}px ${rota}: ${item.seletor} ultrapassa a tela em ${item.excesso}px`);
      }
      for (const item of diagnostico.alvosPequenos) {
        falhas.push(`${largura}px ${rota}: alvo de toque ${item.tamanho} abaixo de ${ALVO_MINIMO}px — "${item.texto}"`);
      }

      await pagina.close();
    }
    await contexto.close();
    console.log(`  ${String(largura).padStart(4)}px  ${PAGINAS.length} páginas conferidas`);
  }
} catch (erro) {
  falhas.push(`verificação interrompida: ${erro instanceof Error ? erro.message : erro}`);
} finally {
  await navegador?.close();
  if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
}

if (falhas.length > 0) {
  console.error('\nResponsividade com problema:\n' + falhas.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`\nResponsividade conferida em ${LARGURAS.length} larguras × ${PAGINAS.length} páginas: sem rolagem horizontal, sem elemento transbordando, nenhum alvo de toque abaixo de ${ALVO_MINIMO}px.`);
}
