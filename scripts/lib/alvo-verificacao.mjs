// F0-D9 (A10, D9 passo 2): para onde os verificadores do site (verify:routing, verify:responsivo e
// verify:browser) apontam.
//
// Sem BASE_URL: sobem o nginx de produção num contêiner próprio (porta local) e mandam o host de
// produção no cabeçalho Host — o comportamento de sempre.
// Com BASE_URL: NÃO sobem nada; pedem ao host de verdade, com o protocolo e a porta de BASE_URL
// (ex.: https://www.dz23.com.br). Para uma pilha local na topologia de produção (compose da
// plataforma com DZ23_DOMAIN=dz23.com.br atrás do proxy em 127.0.0.1:<porta>), VERIFY_PROXY=127.0.0.1:porta
// (ou localhost/[::1]) manda todos os hosts do domínio para o proxy (curl --connect-to; Chromium
// --host-resolver-rules) e aceita o certificado local. Um domínio *.localhost também aceita o
// certificado local. Sem VERIFY_PROXY, os hosts de produção dos verificadores viram o domínio da
// BASE_URL (www.dz23.com.br -> www.dz23.localhost), para nunca consultar produção sem querer.

// F0-D9b: o proxy é sempre local (127.0.0.1, localhost ou [::1]) e a porta fica entre 1 e 65535.
const PROXY_VALIDO = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/iu;
// Subdomínios do DZ23 que a BASE_URL pode trazer; o domínio é o que sobra.
const PREFIXOS_CONHECIDOS = /^(?:www|app|api|adm|admin)\./u;
// Os verificadores falam os hosts de produção (www/app/apex de dz23.com.br). Com BASE_URL eles são
// trocados para o domínio da BASE_URL, e host fora desse domínio é recusado.
const DOMINIO_PRODUCAO = 'dz23.com.br';

function proxyValido(proxy) {
  const casou = PROXY_VALIDO.exec(proxy);
  if (!casou) return false;
  const porta = Number(casou[1]);
  return porta >= 1 && porta <= 65535;
}

export function alvoDeVerificacao(env = process.env, { porta }) {
  const bruto = (env.BASE_URL ?? '').trim();
  const proxy = (env.VERIFY_PROXY ?? '').trim();

  if (!bruto) {
    if (proxy) throw new Error('VERIFY_PROXY só vale junto com BASE_URL.');
    const base = `http://127.0.0.1:${porta}`;
    return {
      externo: false,
      base,
      url: (_host, caminho) => `${base}${caminho}`,
      curl: (host) => ['-H', `Host: ${host}`],
      argsNavegador: [],
      ignorarTls: false,
    };
  }

  let alvo;
  try {
    alvo = new URL(bruto);
  } catch {
    throw new Error(`BASE_URL inválida: ${bruto}`);
  }
  if (!['http:', 'https:'].includes(alvo.protocol)) throw new Error('BASE_URL precisa ser http ou https.');
  if (alvo.username || alvo.password) throw new Error('BASE_URL não pode levar credencial.');
  if (alvo.pathname !== '/' || alvo.search || alvo.hash) throw new Error('BASE_URL é só a origem (sem caminho, consulta ou âncora).');
  if (proxy && !proxyValido(proxy)) {
    throw new Error('VERIFY_PROXY precisa ser 127.0.0.1:porta, localhost:porta ou [::1]:porta (porta 1-65535).');
  }

  const host = alvo.hostname.toLowerCase();
  const dominio = host.replace(PREFIXOS_CONHECIDOS, '');
  const hostDoAlvo = (hostDoTeste) => {
    const pedido = hostDoTeste.toLowerCase();
    const traduzido = pedido === DOMINIO_PRODUCAO || pedido.endsWith(`.${DOMINIO_PRODUCAO}`)
      ? `${pedido.slice(0, pedido.length - DOMINIO_PRODUCAO.length)}${dominio}`
      : pedido;
    if (traduzido !== dominio && !traduzido.endsWith(`.${dominio}`)) {
      throw new Error(`host ${hostDoTeste} fora do domínio da BASE_URL (${dominio}): recusado para não consultar outro servidor.`);
    }
    return traduzido;
  };
  const local = host === 'localhost' || host.endsWith('.localhost');
  const ignorarTls = Boolean(proxy) || local;
  const porta_ = alvo.port ? `:${alvo.port}` : '';
  const regras = proxy
    ? [`--host-resolver-rules=${[...new Set([host, dominio, `*.${dominio}`])].map((nome) => `MAP ${nome} ${proxy}`).join(', ')}`]
    : [];

  return {
    externo: true,
    base: alvo.origin,
    url: (hostDoTeste, caminho) => `${alvo.protocol}//${hostDoAlvo(hostDoTeste)}${porta_}${caminho}`,
    curl: () => [...(ignorarTls ? ['-k'] : []), ...(proxy ? ['--connect-to', `::${proxy}`] : [])],
    argsNavegador: regras,
    ignorarTls,
  };
}

/** Espera o alvo responder (até `tentativas` segundos). Devolve true quando respondeu. */
export function esperarResposta(alvo, host, { tentativas = 30, spawn, devNull } = {}) {
  for (let i = 0; i < tentativas; i += 1) {
    const r = spawn('curl', ['-s', '-o', devNull, '--max-time', '5', ...alvo.curl(host), alvo.url(host, '/')], { encoding: 'utf8' });
    if (r.status === 0) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  }
  return false;
}
