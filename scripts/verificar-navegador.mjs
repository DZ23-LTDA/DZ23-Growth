#!/usr/bin/env node
/**
 * Abre o site num navegador real, servido pelo nginx de produção.
 *
 * O `verify:routing` confere status HTTP e metadados com curl, e por isso não
 * viu o defeito que motivou este arquivo: o Vite injeta
 * `<link rel="modulepreload">` a cada import dinâmico, e o navegador resolve o
 * href contra a origem da captura. O HTML ia para produção com
 * `http://127.0.0.1:4179/assets/...` — dezesseis violações de CSP no console de
 * todo visitante na home, cento e dezessete na página de termos, e o endereço
 * interno exposto. Nenhum status HTTP mudava; só um navegador de verdade via.
 *
 * O que este verificador cobra:
 *   - o React assume a página (pré-renderização sem hidratação é uma foto);
 *   - zero erro de console;
 *   - nenhum resíduo da origem de captura no HTML;
 *   - a página de erro continua sendo uma página de erro;
 *   - F1-FIX10: sem BASE_URL, nenhum pedido sai da máquina. O `dist/` aponta para a API de
 *     produção; a barreira (scripts/lib/barreira-rede.mjs) responde GET /api/billing/plans dentro
 *     do navegador com o contrato real do backend e corta qualquer outro host fora do loopback —
 *     e corte vira falha, porque é a página pedindo algo de fora.
 */
import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { chromium } from 'playwright';
import { docker } from './lib/docker-local.mjs';
import { alvoDeVerificacao, esperarResposta } from './lib/alvo-verificacao.mjs';
import { ARGS_SEM_REDE_EXTERNA, abrirContexto } from './lib/barreira-rede.mjs';
import { respostaDosPlanos, simulacaoDosPlanos } from './lib/contrato-planos.mjs';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'dist');
const CONTAINER = 'dz23-verifica-navegador';
const PORTA = 18098;
const IMAGEM = 'nginxinc/nginx-unprivileged:1.30.4-alpine3.24';
// F0-D9 (A10): com BASE_URL (e VERIFY_PROXY) confere uma pilha já no ar; sem, sobe o nginx próprio.
const alvo = alvoDeVerificacao(process.env, { porta: PORTA });
const BASE = alvo.base;

const PAGINAS_PUBLICAS = ['/', '/precos', '/termos', '/privacidade', '/excluir-conta'];

/**
 * Este servidor tem dezenas de redes Docker. Subir ou derrubar um contêiner
 * muda as interfaces, e o Chromium aborta o que estava em voo com
 * ERR_NETWORK_CHANGED. É ruído da máquina, não do site — mas não pode virar
 * desculpa para engolir erro de verdade, então só este texto é reconhecido, e
 * só até a terceira tentativa.
 */
const RUIDO_DE_REDE = /ERR_NETWORK_CHANGED|ERR_NETWORK_IO_SUSPENDED/u;
const TENTATIVAS = 3;
const ROTA_INEXISTENTE = '/rota-que-nao-existe-verificacao-navegador';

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
/** Uma por contexto aberto com alvo local: o que cada página tentou alcançar fora da máquina. */
const barreiras = [];

/** Página num contexto próprio; com alvo local, atrás da barreira. Fechar a página fecha o contexto. */
async function novaPagina() {
  const { contexto, barreira } = await abrirContexto(
    navegador,
    alvo,
    { locale: 'pt-BR', ignoreHTTPSErrors: alvo.ignorarTls },
    { simulacoes },
  );
  if (barreira) barreiras.push(barreira);
  const pagina = await contexto.newPage();
  pagina.on('close', () => { contexto.close().catch(() => undefined); });
  return pagina;
}

try {
  const hostDoSite = new URL(BASE).hostname;
  if (!esperarResposta(alvo, hostDoSite, { spawn: spawnSync, devNull })) {
    throw new Error(alvo.externo ? `o alvo ${BASE} não respondeu` : 'o nginx não respondeu na porta de teste');
  }

  // Alvo local: o Chromium também não resolve nenhum nome fora do loopback (segunda camada).
  navegador = await chromium.launch({ args: [...alvo.argsNavegador, ...(alvo.externo ? [] : ARGS_SEM_REDE_EXTERNA)] });

  for (const rota of PAGINAS_PUBLICAS) {
    let pagina;
    let erros = [];
    let resposta;
    let hidratou = false;

    for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa += 1) {
      await pagina?.close();
      pagina = await novaPagina();
      erros = [];
      pagina.on('console', (msg) => { if (msg.type() === 'error') erros.push(msg.text().slice(0, 160)); });
      pagina.on('pageerror', (erro) => erros.push(`exceção: ${String(erro).slice(0, 160)}`));

      resposta = await pagina.goto(`${BASE}${rota}`, { waitUntil: 'networkidle', timeout: 45_000 });
      hidratou = await pagina.evaluate(() => {
        const raiz = document.getElementById('root');
        return Boolean(raiz && Object.keys(raiz).some((chave) => chave.startsWith('__react')));
      });

      const soRuido = erros.length > 0 && erros.every((texto) => RUIDO_DE_REDE.test(texto));
      if (hidratou && !soRuido) break;
      if (!soRuido && !hidratou && tentativa === TENTATIVAS) break;
      if (tentativa < TENTATIVAS) {
        console.log(`  ${rota}: tentativa ${tentativa} atrapalhada pela rede da máquina, repetindo`);
      }
    }

    // Sem hidratação a página é uma foto: nenhum botão responde, nenhuma
    // navegação funciona, e o visitante não descobre isso até tentar clicar.
    if (!hidratou) falhas.push(`${rota}: o React não assumiu a página`);

    // O HTML SERVIDO, não o DOM depois de hidratar. O Vite reinjeta os
    // preloads em tempo de execução resolvidos contra a origem que serviu a
    // página — em produção isso é o próprio domínio, e é correto. O que não
    // pode existir é a origem da captura gravada no arquivo.
    const servido = (await resposta?.text()) ?? '';
    const origemDeCaptura = /http:\/\/127\.0\.0\.1:41\d\d/u.exec(servido);
    if (origemDeCaptura) {
      falhas.push(`${rota}: o arquivo servido contém ${origemDeCaptura[0]}, origem da pré-renderização`);
    }

    // O JSON-LD tem de estar no arquivo servido, não só no DOM depois de
    // hidratar: o rastreador que não executa script precisa enxergá-lo.
    if (rota === '/') {
      const bloco = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/u.exec(servido);
      if (!bloco) {
        falhas.push('/: sem dados estruturados no HTML servido');
      } else {
        try {
          const grafo = JSON.parse(bloco[1]);
          const tipos = (grafo['@graph'] ?? [grafo]).map((no) => no['@type']);
          if (!tipos.includes('Organization')) {
            falhas.push(`/: dados estruturados sem Organization (tem ${tipos.join(', ')})`);
          }
        } catch (erro) {
          falhas.push(`/: dados estruturados não são JSON válido — ${erro instanceof Error ? erro.message : erro}`);
        }
      }
    }

    // Página que não mostra a seção de dúvidas não pode declarar FAQPage.
    //
    // O pré-renderizador gravava cada página dentro do laço, e a home ia
    // primeiro: as seguintes ainda não tinham arquivo próprio, recebiam o
    // `index.html` já capturado e nasciam herdando o `head` da home — JSON-LD
    // de FAQ incluído, numa página de termos que não tem pergunta nenhuma.
    if (rota !== '/' && /"@type"\s*:\s*"FAQPage"/u.test(servido)) {
      falhas.push(`${rota}: declara FAQPage, mas não mostra a seção de dúvidas`);
    }

    for (const erro of erros.filter((texto) => !RUIDO_DE_REDE.test(texto))) {
      falhas.push(`${rota}: erro de console — ${erro}`);
    }
    await pagina?.close();
  }

  // A página de erro: só o próprio 404 pode aparecer no console.
  const paginaErro = await novaPagina();
  const errosDaPaginaDeErro = [];
  paginaErro.on('console', (msg) => { if (msg.type() === 'error') errosDaPaginaDeErro.push(msg.text()); });
  const respostaDoErro = await paginaErro.goto(`${BASE}${ROTA_INEXISTENTE}`, { waitUntil: 'networkidle', timeout: 45_000 });
  if (respostaDoErro?.status() !== 404) falhas.push(`${ROTA_INEXISTENTE}: status ${respostaDoErro?.status()}, esperava 404`);
  const inesperados = errosDaPaginaDeErro.filter((texto) => !/404|Not Found/iu.test(texto));
  for (const erro of inesperados) falhas.push(`404: erro de console além do próprio 404 — ${erro.slice(0, 160)}`);
  await paginaErro.close();
} catch (erro) {
  falhas.push(`verificação interrompida: ${erro instanceof Error ? erro.message : erro}`);
} finally {
  await navegador?.close();
  if (!alvo.externo) docker(['rm', '-f', CONTAINER]);
}

// Sem alvo explícito, pedido para fora do loopback é defeito: em produção ele iria a um host que o
// portão local não pode consultar. A barreira cortou (nada saiu), e o verificador reprova.
const cortados = [...new Set(barreiras.flatMap((barreira) => barreira.cortados))];
for (const pedido of cortados) falhas.push(`pedido para fora da máquina (cortado pela barreira) — ${pedido}`);
if (!alvo.externo) {
  const simulados = barreiras.reduce((total, barreira) => total + barreira.simulados.length, 0);
  console.log(`Barreira de rede: ${simulados} pedido(s) à API respondidos no navegador com o contrato real, ${cortados.length} cortado(s), nenhum enviado para fora da máquina.`);
}

if (falhas.length > 0) {
  console.error('Site com problema no navegador:\n' + falhas.map((f) => `  - ${f}`).join('\n'));
  process.exitCode = 1;
} else {
  console.log(`Site conferido em navegador real: ${PAGINAS_PUBLICAS.length} páginas hidratam, zero erro de console, nenhum resíduo de captura, dados estruturados válidos, 404 real.`);
}
