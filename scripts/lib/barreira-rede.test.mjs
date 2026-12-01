// F1-FIX10: nenhum portão local pede nada a produção (*.dz23.com.br), nem um GET de leitura.
//
// Na J3, `verify:browser` deixou a página /precos buscar os planos em https://api.dz23.com.br,
// porque o build usa a API de produção por padrão. Estes testes provam a barreira com uma
// "armadilha": um servidor local que finge ser produção (o Chromium resolve *.dz23.com.br para ele).
// Sem barreira a armadilha recebe pedidos — o teste sabe enxergar um vazamento. Com barreira ela
// recebe zero: nenhum pedido sai do navegador.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import test from 'node:test';

import { chromium } from 'playwright';

import {
  ARGS_SEM_REDE_EXTERNA,
  argsSemRedeExterna,
  abrirContexto,
  ehLoopback,
  instalarBarreira,
} from './barreira-rede.mjs';
import { respostaDosPlanos, simulacaoDosPlanos } from './contrato-planos.mjs';

const RAIZ = resolve(import.meta.dirname, '..', '..');

function ouvir(tratador) {
  const servidor = createServer(tratador);
  return new Promise((pronto) => servidor.listen(0, '127.0.0.1', () => pronto(servidor)));
}

/** Servidor "de produção" falso: só conta quem chegou até ele. */
async function armadilha() {
  const pedidos = [];
  const servidor = await ouvir((req, res) => {
    pedidos.push(`${req.method} ${req.headers.host}${req.url}`);
    res.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/plain' }).end('vazou');
  });
  servidor.on('upgrade', (req, socket) => {
    pedidos.push(`WS ${req.headers.host}${req.url}`);
    socket.destroy();
  });
  return { servidor, pedidos, porta: servidor.address().port };
}

/** A página local tenta alcançar produção de todos os jeitos comuns. */
async function siteLocal(portaArmadilha) {
  const html = `<!doctype html><meta charset="utf-8"><title>t</title>
<img src="http://www.dz23.com.br:${portaArmadilha}/logo.png">
<script>
window.resultado = (async () => {
  const saida = {};
  try { saida.vazamento = await (await fetch('http://app.dz23.com.br:${portaArmadilha}/api/qualquer')).text(); }
  catch (e) { saida.vazamento = 'bloqueado'; }
  try {
    const r = await fetch('http://api.dz23.com.br:${portaArmadilha}/api/billing/plans', { credentials: 'include' });
    saida.planos = await r.json();
  } catch (e) { saida.planos = 'falhou: ' + e; }
  await new Promise((ok) => {
    const ws = new WebSocket('ws://api.dz23.com.br:${portaArmadilha}/socket');
    ws.onerror = ws.onclose = () => ok();
    setTimeout(ok, 2000);
  });
  saida.local = await (await fetch('/local')).text();
  return saida;
})();
</script>`;
  return ouvir((req, res) => {
    if (req.url === '/local') return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok-local');
    return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
  });
}

async function cenario({ comBarreira }) {
  const fora = await armadilha();
  const site = await siteLocal(fora.porta);
  // A armadilha faz o papel de produção: todo *.dz23.com.br cai nela.
  const navegador = await chromium.launch({ args: ['--host-resolver-rules=MAP *.dz23.com.br 127.0.0.1'] });
  try {
    const contexto = await navegador.newContext({ serviceWorkers: 'block' });
    const barreira = comBarreira
      ? await instalarBarreira(contexto, { simulacoes: [simulacaoDosPlanos(await respostaDosPlanos())] })
      : null;
    const pagina = await contexto.newPage();
    await pagina.goto(`http://127.0.0.1:${site.address().port}/`);
    const saida = await pagina.evaluate(() => window.resultado);
    await contexto.close();
    return { saida, pedidosNaArmadilha: fora.pedidos, barreira };
  } finally {
    await navegador.close();
    fora.servidor.close();
    site.close();
  }
}

test('loopback é só localhost, *.localhost, 127.0.0.0/8 e ::1', () => {
  for (const host of ['localhost', 'LOCALHOST', 'app.dz23.localhost', '127.0.0.1', '127.9.8.7', '::1', '[::1]']) {
    assert.equal(ehLoopback(host), true, host);
  }
  for (const host of ['api.dz23.com.br', 'dz23.com.br', '8.8.8.8', '128.0.0.1', '10.0.0.1', 'localhost.dz23.com.br', '0.0.0.0', '']) {
    assert.equal(ehLoopback(host), false, host);
  }
});

test('controle: sem barreira o pedido chega à "produção" (o teste enxerga vazamento)', async () => {
  const { saida, pedidosNaArmadilha } = await cenario({ comBarreira: false });
  assert.equal(saida.vazamento, 'vazou');
  assert.ok(pedidosNaArmadilha.length >= 3, `esperava pedidos na armadilha, chegaram: ${pedidosNaArmadilha}`);
});

test('com a barreira nenhum pedido sai: a armadilha recebe zero, e os cortes ficam registrados', async () => {
  const { saida, pedidosNaArmadilha, barreira } = await cenario({ comBarreira: true });
  assert.deepEqual(pedidosNaArmadilha, [], 'nenhum pedido pode chegar ao host de produção');
  assert.equal(saida.vazamento, 'bloqueado');
  assert.equal(saida.local, 'ok-local', 'o loopback continua funcionando');
  // Os planos são respondidos dentro do navegador com o contrato real do backend.
  assert.equal(saida.planos.success, true);
  assert.deepEqual(saida.planos.data.plans.map((plano) => plano.code), ['starter', 'professional', 'business', 'enterprise']);
  assert.ok(barreira.simulados.some((pedido) => pedido.includes('/api/billing/plans')));
  assert.ok(barreira.cortados.some((pedido) => pedido.includes('app.dz23.com.br')), barreira.cortados.join(', '));
  assert.ok(barreira.cortados.some((pedido) => pedido.includes('www.dz23.com.br')), barreira.cortados.join(', '));
  assert.ok(barreira.cortados.some((pedido) => pedido.startsWith('WS ')), barreira.cortados.join(', '));
});

test('segunda camada: com os argumentos da barreira, nenhum nome fora do loopback resolve', async () => {
  const site = await siteLocal(9);
  const navegador = await chromium.launch({ args: ARGS_SEM_REDE_EXTERNA });
  try {
    const pagina = await navegador.newPage();
    await pagina.goto(`http://127.0.0.1:${site.address().port}/`);
    const erro = await pagina.evaluate(() => fetch('http://www.dz23.com.br/').then(() => 'resolveu', (e) => String(e)));
    assert.notEqual(erro, 'resolveu');
    assert.equal(await pagina.evaluate(() => fetch('/local').then((r) => r.text())), 'ok-local');
  } finally {
    await navegador.close();
    site.close();
  }
});

test('abrirContexto: alvo local liga a barreira; alvo explícito (BASE_URL) não', async () => {
  const navegador = await chromium.launch();
  try {
    const local = await abrirContexto(navegador, { externo: false }, {});
    assert.ok(local.barreira, 'alvo local precisa da barreira');
    await local.contexto.close();
    const externo = await abrirContexto(navegador, { externo: true }, {});
    assert.equal(externo.barreira, null, 'com BASE_URL explícita o usuário escolheu o alvo');
    await externo.contexto.close();
  } finally {
    await navegador.close();
  }
});

test('o contrato dos planos vem do handler real do backend, com os preços da matriz', async () => {
  const corpo = JSON.parse(await respostaDosPlanos());
  const matriz = readFileSync(resolve(RAIZ, 'backend/shared/src/plan-matrix.ts'), 'utf8');
  for (const plano of corpo.data.plans) {
    assert.ok(matriz.includes(`${plano.code}: { monthly: ${plano.prices.monthly},`), plano.code);
    assert.ok(plano.checkout, `${plano.code} sem checkout`);
  }
});

test('verify:browser e verify:responsivo abrem as páginas pela barreira e usam a segunda camada', () => {
  for (const arquivo of ['verificar-navegador.mjs', 'verificar-responsividade.mjs']) {
    const fonte = readFileSync(resolve(RAIZ, 'scripts', arquivo), 'utf8');
    assert.match(fonte, /from '\.\/lib\/barreira-rede\.mjs'/u, `${arquivo}: importa a barreira`);
    assert.match(fonte, /ARGS_SEM_REDE_EXTERNA/u, `${arquivo}: Chromium sem resolver nome externo`);
    assert.doesNotMatch(fonte, /navegador\.newPage\(/u, `${arquivo}: página aberta fora da barreira`);
    assert.match(fonte, /abrirContexto\(/u, `${arquivo}: contexto aberto pela barreira`);
    assert.match(fonte, /cortados/u, `${arquivo}: corte vira falha`);
  }
});

test('FIX10b: o host do app escolhido em E2E_BASE_URL fica fora da regra de DNS; o resto continua sem resolver', () => {
  assert.deepEqual(argsSemRedeExterna(), [...ARGS_SEM_REDE_EXTERNA]);
  const [regra] = argsSemRedeExterna(['app.exemplo.test']);
  assert.match(regra, /^--host-resolver-rules=MAP \* ~NOTFOUND, /u);
  assert.match(regra, /, EXCLUDE app\.exemplo\.test(,|$)/u);
  assert.match(regra, /EXCLUDE localhost/u);
  assert.throws(() => argsSemRedeExterna(['a,b']), /host/u, 'vírgula quebraria a regra');
});

test('FIX10b: o comentário da segunda camada não promete cobrir IP literal (quem cobre é a rota)', () => {
  const fonte = readFileSync(resolve(RAIZ, 'scripts/lib/barreira-rede.mjs'), 'utf8');
  const comentario = fonte.slice(0, fonte.indexOf('export const ARGS_SEM_REDE_EXTERNA'));
  assert.doesNotMatch(comentario, /\(nome ou IP literal\)/u);
  assert.match(comentario, /IP literal/u, 'diz quem cobre o IP literal');
});

test('FIX10b: os planos são lidos antes do docker run (contêiner nunca fica de pé se a leitura falhar)', () => {
  for (const arquivo of ['verificar-navegador.mjs', 'verificar-responsividade.mjs']) {
    const fonte = readFileSync(resolve(RAIZ, 'scripts', arquivo), 'utf8');
    const planos = fonte.indexOf('await respostaDosPlanos()');
    const subir = fonte.indexOf("docker(['run'");
    assert.ok(planos > 0 && subir > 0, `${arquivo}: achei as duas chamadas`);
    assert.ok(planos < subir, `${arquivo}: respostaDosPlanos depois do docker run`);
  }
});

test('FIX10b: verify:responsivo reprova cortes das rotas do app (sessão simulada e barreira do contexto)', () => {
  const fonte = readFileSync(resolve(RAIZ, 'scripts', 'verificar-responsividade.mjs'), 'utf8');
  assert.doesNotMatch(fonte, /console\.log\([^\n]*cortado/u, 'corte só no console');
  assert.doesNotMatch(fonte, /const \{ contexto \} = await abrirContexto/u, 'barreira do contexto descartada');
  const rotasDoApp = fonte.slice(fonte.indexOf('async function conferirRotasDoApp'), fonte.indexOf('\ntry {'));
  assert.match(rotasDoApp, /barreiras\.push\(barreira\)/u, 'barreira das rotas do app entra no balanço');
  assert.match(rotasDoApp, /falhas\.push\([^\n]*cortad/u, 'corte da sessão simulada vira falha');
});
