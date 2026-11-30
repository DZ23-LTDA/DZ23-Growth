#!/usr/bin/env node
/**
 * Gera HTML real para cada página pública, depois do build.
 *
 * O site é uma SPA: o nginx servia o mesmo `index.html` para toda rota, com 28
 * caracteres de texto e nada mais. Medido em produção — `/`, `/pricing`,
 * `/termos` e uma URL inexistente devolviam bytes idênticos. O Google executa
 * JavaScript, com atraso e orçamento limitado; Bing, LinkedIn, WhatsApp e os
 * rastreadores de IA não executam. Para todos eles o DZ23 era uma página em
 * branco com um título.
 *
 * Sem isto, `canonical`, metadados por página e dados estruturados não têm onde
 * existir: só há um documento.
 *
 * O `try_files $uri $uri/ /index.html` do nginx já serve `dist/pricing/index.html`
 * para `/pricing`, então nada muda na infraestrutura. O JavaScript continua
 * assumindo a página depois de carregar — isto é conteúdo inicial, não
 * substituição da aplicação.
 */
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { assertDeterministicHomeBillingHtml } from './prerender-billing-contract.mjs';

const RAIZ = resolve(import.meta.dirname, '..');
const DIST = join(RAIZ, 'dist');
const PORTA = 4179;

/** As páginas públicas e indexáveis. Nada atrás de autenticação, nada transacional. */
const ORIGEM = 'https://www.dz23.com.br';

/** Abaixo disso a captura pegou a casca da SPA, não a página. */
const MINIMO_DE_CARACTERES = 400;

/*
 * Cada página precisa do seu próprio título, descrição e canonical.
 *
 * O `index.html` traz um canonical fixo apontando para a home, e a captura o
 * copiava para todas as páginas. O resultado: /termos, /privacidade e
 * /excluir-conta declaravam ao Google que a versão canônica delas era a home,
 * com o mesmo <title> nas quatro. Quatro URLs duplicadas que se anulam — e
 * páginas que o Google descarta em vez de indexar.
 */
const PAGINAS = [
  {
    rota: '/',
    arquivo: 'index.html',
    titulo: 'DZ23 — CRM, atendimento e automação com IA',
    descricao: 'DZ23 — CRM, atendimento, WhatsApp, PDV, financeiro, automações e IA Sofia em uma plataforma empresarial completa.',
  },
  {
    rota: '/termos',
    arquivo: 'termos/index.html',
    titulo: 'Termos de Uso — DZ23',
    descricao: 'Condições de uso da plataforma DZ23: contratação, responsabilidades, pagamento e encerramento.',
  },
  {
    rota: '/privacidade',
    arquivo: 'privacidade/index.html',
    titulo: 'Política de Privacidade — DZ23',
    descricao: 'Como o DZ23 trata dados pessoais: bases legais, retenção, segurança e direitos do titular pela LGPD.',
  },
  {
    rota: '/excluir-conta',
    arquivo: 'excluir-conta/index.html',
    titulo: 'Excluir conta — DZ23',
    descricao: 'Como solicitar a exclusão da sua conta DZ23 e o que acontece com os dados depois do pedido.',
  },
];

/**
 * Remove o que só existe por causa da captura.
 *
 * O Vite injeta <link rel="modulepreload"> em tempo de execução, a cada import
 * dinâmico, e o navegador resolve o href contra a origem da captura. O
 * resultado ia para produção como href="http://127.0.0.1:4179/assets/...":
 * dezesseis violações de CSP no console de todo visitante na home, cento e
 * dezessete na página de termos, e o endereço interno exposto no HTML público.
 *
 * Reescrever para caminho relativo seria pior que remover: a página de termos
 * passaria a pré-carregar o aplicativo inteiro. Estes preloads pertencem à
 * navegação que gerou a captura, não à página. Os do build, que já são
 * relativos, ficam.
 */
function semResiduoDaCaptura(html, rota) {
  const origem = `http://127.0.0.1:${PORTA}`;
  const origemEscapada = origem.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const limpo = html.replace(
    new RegExp(`<link\\b[^>]*href="${origemEscapada}/[^"]*"[^>]*>`, 'gu'),
    '',
  );
  if (limpo.includes(origem)) {
    throw new Error(`${rota}: a origem da captura sobrou no HTML — ela iria para produção.`);
  }
  return limpo;
}

/** Grava título, descrição, canonical e og:url próprios da página. */
function comMetadadosProprios(html, { rota, titulo, descricao }) {
  const url = rota === '/' ? `${ORIGEM}/` : `${ORIGEM}${rota}`;
  const trocar = (texto, padrao, substituto) => {
    if (!padrao.test(texto)) {
      throw new Error(`${rota}: não encontrei ${padrao} no HTML — o metadado ficaria errado em silêncio.`);
    }
    return texto.replace(padrao, substituto);
  };

  let saida = trocar(html, /<title>[\s\S]*?<\/title>/u, `<title>${titulo}</title>`);
  saida = trocar(saida, /<link[^>]*rel="canonical"[^>]*>/u, `<link rel="canonical" href="${url}">`);
  saida = trocar(saida, /<meta[^>]*property="og:url"[^>]*>/u, `<meta property="og:url" content="${url}">`);
  saida = trocar(saida, /<meta[^>]*name="description"[^>]*>/u, `<meta name="description" content="${descricao}">`);
  saida = trocar(saida, /<meta[^>]*property="og:title"[^>]*>/u, `<meta property="og:title" content="${titulo}">`);
  saida = trocar(saida, /<meta[^>]*property="og:description"[^>]*>/u, `<meta property="og:description" content="${descricao}">`);
  return saida;
}

/*
 * Fora desta lista, e por quê:
 *
 * /pricing e /precos  redirecionam para a âncora /#precos: os preços são uma
 *                     seção da página inicial, não uma página própria.
 * /checkout*          é transacional.
 */

const TIPOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
};

/** Serve o `dist` como o nginx serve: arquivo, diretório, e index.html no fim. */
function servidor() {
  return createServer((req, res) => {
    const caminho = decodeURIComponent((req.url ?? '/').split('?')[0]);
    const candidatos = [
      join(DIST, caminho),
      join(DIST, caminho, 'index.html'),
      join(DIST, 'index.html'),
    ];
    for (const candidato of candidatos) {
      if (!candidato.startsWith(DIST) || !existsSync(candidato)) continue;
      try {
        const conteudo = readFileSync(candidato);
        res.writeHead(200, { 'content-type': TIPOS[extname(candidato)] ?? 'application/octet-stream' });
        res.end(conteudo);
        return;
      } catch { /* diretório sem index: tenta o próximo */ }
    }
    res.writeHead(404).end();
  });
}

const { chromium } = await import('playwright');
const http = servidor();
await new Promise((ok) => http.listen(PORTA, ok));
// Usa o Chromium do sistema quando existir (é o caso da imagem de build, onde
// o Playwright não baixa binário próprio). Fora dela, o navegador que o
// Playwright já instalou.
const executavel = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const argumentos = [
  ...(typeof process.getuid === 'function' && process.getuid() === 0
    ? ['--no-sandbox', '--disable-setuid-sandbox']
    : []),
  // ARM64 builds may run Chromium through QEMU without a usable GPU process.
  // The prerender only needs DOM/layout, so force the software path explicitly.
  '--disable-gpu',
  '--disable-gpu-compositing',
  '--disable-software-rasterizer',
  '--disable-dev-shm-usage',
];
const navegador = await chromium.launch(
  executavel ? { executablePath: executavel, args: argumentos } : { args: argumentos },
);

try {
  const pagina = await navegador.newPage({ locale: 'pt-BR' });
  await pagina.addInitScript(() => {
    Object.defineProperty(window, '__DZ23_PRERENDER_CAPTURE__', {
      configurable: false,
      enumerable: false,
      value: true,
      writable: false,
    });
  });
  let gerados = 0;

  /*
   * Captura TODAS as páginas antes de gravar QUALQUER uma.
   *
   * Gravar dentro do laço corrompia o resto: a home é capturada primeiro e
   * sobrescreve `dist/index.html`. As páginas seguintes ainda não têm arquivo
   * próprio, então o servidor devolve `index.html` — que a essa altura já
   * carrega o `head` capturado da home. Elas nasciam herdando o JSON-LD, o
   * canonical e o título da página inicial.
   *
   * Isso explicava um sintoma que eu tinha tratado pela metade: carimbar
   * metadado por página consertava título e canonical, mas o JSON-LD de FAQ
   * continuava viajando para /termos, onde não existe seção de dúvidas.
   */
  const capturas = [];

  for (const pagina_ of PAGINAS) {
    const { rota, arquivo } = pagina_;
    await pagina.goto(`http://127.0.0.1:${PORTA}${rota}`, { waitUntil: 'networkidle', timeout: 45_000 });

    // Espera o conteúdo aparecer, não o relógio correr. Um `waitForTimeout`
    // fixo funciona nesta máquina e falha num contêiner mais lento — foi assim
    // que a captura da página de erro saiu vazia e derrubou o build depois de
    // todos os portões locais terem passado.
    await pagina.waitForFunction(
      (minimo) => (document.body?.innerText ?? '').replace(/\s+/gu, ' ').trim().length >= minimo,
      MINIMO_DE_CARACTERES,
      { timeout: 30_000 },
    ).catch(() => undefined);

    const html = await pagina.content();
    const texto = await pagina.evaluate(() => document.body.innerText.replace(/\s+/gu, ' ').trim());

    // Uma página que rendeu 28 caracteres é a casca da SPA, não conteúdo.
    if (texto.length < MINIMO_DE_CARACTERES) {
      throw new Error(`${rota} rendeu apenas ${texto.length} caracteres — pré-renderização não funcionou.`);
    }

    capturas.push({ pagina: pagina_, html, texto });
  }

  for (const { pagina: pagina_, html, texto } of capturas) {
    const { rota, arquivo } = pagina_;
    const destino = join(DIST, arquivo);
    const htmlFinal = comMetadadosProprios(semResiduoDaCaptura(html, rota), pagina_);
    if (rota === '/') {
      assertDeterministicHomeBillingHtml(htmlFinal);
    }
    mkdirSync(join(destino, '..'), { recursive: true });
    writeFileSync(destino, htmlFinal, 'utf8');
    console.log(`  ${rota.padEnd(16)} -> ${arquivo.padEnd(28)} ${texto.length} caracteres`);
    gerados += 1;
  }

  // A página de erro que o nginx serve para endereço desconhecido. Sem este
  // arquivo o visitante veria a tela padrão do nginx, sem a identidade do DZ23
  // e sem caminho de volta.
  await pagina.goto(`http://127.0.0.1:${PORTA}/rota-inexistente-para-gerar-404`, {
    waitUntil: 'networkidle', timeout: 45_000,
  });

  // Espera pela mensagem, não pelo relógio.
  //
  // Antes havia um `waitForTimeout(1000)` aqui. Bastou o build rodar num
  // contêiner mais lento que esta máquina para o segundo não ser suficiente: a
  // captura saía com o corpo vazio e o build falhava no próprio guard, depois
  // de todos os portões locais terem passado. É a mesma família de defeito que
  // já apareceu quatro vezes nesta missão — verificar num contexto e publicar
  // em outro. Esperar pela condição remove a corrida.
  await pagina.getByText(/não existe|nao existe/iu).first()
    .waitFor({ state: 'visible', timeout: 30_000 })
    .catch(() => undefined);

  const html404 = await pagina.content();
  const texto404 = await pagina.evaluate(() => document.body.innerText.replace(/\s+/gu, ' ').trim());
  if (!/não existe|nao existe/iu.test(texto404)) {
    throw new Error(`A página 404 não renderizou a mensagem esperada: ${texto404.slice(0, 120)}`);
  }
  // Título próprio no HTML servido: o do `index.html` fala do produto, e uma
  // página de erro que se anuncia como a home confunde quem rastreia.
  // O `useEffect` da página já rodou quando chegamos aqui, então o caminho de
  // exemplo está no HTML. Trocado pelo texto neutro que a própria página usa
  // antes de hidratar — quem lê o HTML servido não vê uma URL inventada, e o
  // navegador substitui pelo endereço real assim que assume.
  const semCaminhoFalso = html404
    .replace(
      /O endereço <code[^>]*>\/rota-inexistente-para-gerar-404<\/code> não\s*corresponde a nenhuma página do DZ23\./u,
      'Este endereço não corresponde a nenhuma página do DZ23.',
    )
    .replace('/rota-inexistente-para-gerar-404', '')
    .replace(/<title>[^<]*<\/title>/u, '<title>Página não encontrada — DZ23</title>')
    // Uma página de erro não pode declarar a home como sua versão canônica. A
    // política runtime já remove canonical/og:url e cria noindex; as remoções
    // abaixo também mantêm a captura segura se o JavaScript ainda não rodou.
    .replace(/<link[^>]*rel="canonical"[^>]*>/u, '')
    .replace(/<meta[^>]*property="og:url"[^>]*>/u, '');

  const pagina404Segura = /<meta[^>]*name="robots"[^>]*content="noindex/iu.test(semCaminhoFalso)
    ? semCaminhoFalso
    : semCaminhoFalso.replace('</head>', '<meta name="robots" content="noindex, nofollow"></head>');

  if (/rel="canonical"/u.test(pagina404Segura)) {
    throw new Error('A página 404 continua declarando canonical.');
  }
  if (!/<meta[^>]*name="robots"[^>]*content="noindex/iu.test(pagina404Segura)) {
    throw new Error('A página 404 saiu sem noindex.');
  }

  if (pagina404Segura.includes('rota-inexistente-para-gerar-404')) {
    throw new Error('O caminho usado para gerar a 404 vazou para o HTML servido.');
  }
  writeFileSync(join(DIST, '404.html'), semResiduoDaCaptura(pagina404Segura, '404'), 'utf8');
  console.log(`  404 ${' '.repeat(12)} -> 404.html${' '.repeat(21)} ${texto404.length} caracteres`);

  console.log(`\n${gerados} páginas pré-renderizadas, mais a página de erro.`);
} finally {
  await navegador.close();
  http.close();
}
