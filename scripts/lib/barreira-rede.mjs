// F1-FIX10: barreira de rede dos portões locais.
//
// Regra do projeto: nenhum portão local pede nada a produção (*.dz23.com.br), nem um GET de
// leitura. Só com alvo explícito do usuário (BASE_URL/VERIFY_PROXY, ver alvo-verificacao.mjs).
//
// Na J3 o `verify:browser` deixou /precos buscar os planos em https://api.dz23.com.br: o `dist/`
// conferido é o build de produção, que aponta para a API de produção por padrão. Reconstruir com
// outra API conferiria outro artefato (e a CSP do nginx de produção só libera a API de produção),
// então o artefato continua o mesmo e o NAVEGADOR é que não deixa nada sair:
//   1. rota do contexto: todo pedido a host fora do loopback é respondido ali mesmo (quando há uma
//      simulação com o contrato real, ex.: GET /api/billing/plans) ou cortado e registrado;
//   2. segunda camada, para o que a rota não pega: o Chromium não resolve nenhum nome fora do
//      loopback (`ARGS_SEM_REDE_EXTERNA`).

/** Loopback: localhost, *.localhost (RFC 6761: sempre a própria máquina), 127.0.0.0/8 e ::1. */
export function ehLoopback(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/^\[(.*)\]$/u, '$1');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  const ipv4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  return Boolean(ipv4) && ipv4.slice(1).every((parte) => Number(parte) <= 255);
}

/**
 * Chromium sem DNS para fora: qualquer NOME que não seja loopback dá "não encontrado" na própria
 * máquina, antes de qualquer pacote sair. A regra só age na resolução de nomes: um IP literal (ex.:
 * http://8.8.8.8) não passa pelo DNS e não é coberto aqui — quem o corta é a rota da barreira
 * (`instalarBarreira`, camada 1) ou, no `npm run e2e`, o ralo do proxy.
 * `hostsLiberados`: nomes escolhidos explicitamente pelo usuário (ex.: o host de E2E_BASE_URL).
 */
export function argsSemRedeExterna(hostsLiberados = []) {
  for (const host of hostsLiberados) {
    if (!/^[a-z0-9.-]+$/iu.test(host)) throw new Error(`host inválido para a regra de DNS: ${host}`);
  }
  const excecoes = ['localhost', '*.localhost', '127.*', '[::1]', ...hostsLiberados];
  return [`--host-resolver-rules=MAP * ~NOTFOUND, ${excecoes.map((host) => `EXCLUDE ${host}`).join(', ')}`];
}

export const ARGS_SEM_REDE_EXTERNA = Object.freeze(argsSemRedeExterna());

function descrever(pedido) {
  const url = new URL(pedido.url());
  return `${pedido.method()} ${url.origin}${url.pathname}`;
}

/**
 * Instala a barreira num contexto do Playwright. `simulacoes`: [{ atende(pedido), responder(rota) }]
 * — respostas com o contrato real para pedidos que a página faz e que não podem sair.
 * Devolve as listas vivas `cortados` e `simulados`.
 */
export async function instalarBarreira(contexto, { simulacoes = [] } = {}) {
  const cortados = [];
  const simulados = [];
  await contexto.route((url) => !ehLoopback(url.hostname), async (rota) => {
    const pedido = rota.request();
    const simulacao = simulacoes.find((candidata) => candidata.atende(pedido));
    if (simulacao) {
      simulados.push(descrever(pedido));
      return simulacao.responder(rota);
    }
    cortados.push(descrever(pedido));
    return rota.abort('blockedbyclient');
  });
  await contexto.routeWebSocket((url) => !ehLoopback(url.hostname), (socket) => {
    cortados.push(`WS ${socket.url()}`);
    return socket.close({ code: 1008, reason: 'barreira de rede: host fora do loopback' });
  });
  return { cortados, simulados };
}

/**
 * Abre um contexto para um verificador. Alvo local (sem BASE_URL): barreira ligada e service worker
 * bloqueado (ele faria pedidos por fora da rota). Alvo explícito: o usuário escolheu para onde
 * apontar, então nada é interceptado (`barreira: null`).
 */
export async function abrirContexto(navegador, alvo, opcoes = {}, { simulacoes = [] } = {}) {
  if (alvo.externo) return { contexto: await navegador.newContext(opcoes), barreira: null };
  const contexto = await navegador.newContext({ ...opcoes, serviceWorkers: 'block' });
  return { contexto, barreira: await instalarBarreira(contexto, { simulacoes }) };
}
