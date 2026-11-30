// F0-D9 (A10, D9 passo 2): verify:routing, verify:responsivo e verify:browser aceitam BASE_URL e
// rodam contra uma pilha já no ar (a do compose da plataforma), sem subir o nginx próprio.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { alvoDeVerificacao } from './lib/alvo-verificacao.mjs';

test('sem BASE_URL: nginx próprio na porta local, Host de produção no cabeçalho', () => {
  const alvo = alvoDeVerificacao({}, { porta: 18099 });
  assert.equal(alvo.externo, false);
  assert.equal(alvo.base, 'http://127.0.0.1:18099');
  assert.equal(alvo.url('www.dz23.com.br', '/termos'), 'http://127.0.0.1:18099/termos');
  assert.deepEqual(alvo.curl('www.dz23.com.br'), ['-H', 'Host: www.dz23.com.br']);
  assert.deepEqual(alvo.argsNavegador, []);
  assert.equal(alvo.ignorarTls, false);
});

test('com BASE_URL: pede ao host de verdade, sem nginx próprio', () => {
  const alvo = alvoDeVerificacao({ BASE_URL: 'https://www.dz23.com.br/' }, { porta: 18099 });
  assert.equal(alvo.externo, true);
  assert.equal(alvo.base, 'https://www.dz23.com.br');
  assert.equal(alvo.url('app.dz23.com.br', '/dashboard'), 'https://app.dz23.com.br/dashboard');
  assert.deepEqual(alvo.curl('app.dz23.com.br'), []);
  assert.deepEqual(alvo.argsNavegador, []);
  assert.equal(alvo.ignorarTls, false);
});

test('BASE_URL + VERIFY_PROXY: todos os hosts do domínio vão para o proxy local (TLS local aceito)', () => {
  const alvo = alvoDeVerificacao({ BASE_URL: 'https://www.dz23.com.br', VERIFY_PROXY: '127.0.0.1:18443' }, { porta: 1 });
  assert.equal(alvo.url('dz23.com.br', '/'), 'https://dz23.com.br/');
  assert.deepEqual(alvo.curl('dz23.com.br'), ['-k', '--connect-to', '::127.0.0.1:18443']);
  assert.equal(alvo.ignorarTls, true);
  assert.deepEqual(alvo.argsNavegador, [
    '--host-resolver-rules=MAP www.dz23.com.br 127.0.0.1:18443, MAP dz23.com.br 127.0.0.1:18443, MAP *.dz23.com.br 127.0.0.1:18443',
  ]);
});

test('domínio .localhost (compose no PC): certificado local aceito, porta preservada', () => {
  const alvo = alvoDeVerificacao({ BASE_URL: 'https://dz23.localhost:8443' }, { porta: 1 });
  assert.equal(alvo.ignorarTls, true);
  assert.equal(alvo.url('app.dz23.localhost', '/'), 'https://app.dz23.localhost:8443/');
  assert.deepEqual(alvo.curl('dz23.localhost'), ['-k']);
});

test('recusa BASE_URL com credencial, caminho, consulta ou protocolo estranho, e VERIFY_PROXY malformado', () => {
  for (const ruim of ['ftp://dz23.com.br', 'https://u:p@dz23.com.br', 'https://dz23.com.br/painel', 'https://dz23.com.br/?x=1', 'nada']) {
    assert.throws(() => alvoDeVerificacao({ BASE_URL: ruim }, { porta: 1 }), /BASE_URL/u, ruim);
  }
  for (const ruim of ['127.0.0.1', 'http://127.0.0.1:1', '127.0.0.1:1; rm -rf /']) {
    assert.throws(() => alvoDeVerificacao({ BASE_URL: 'https://www.dz23.com.br', VERIFY_PROXY: ruim }, { porta: 1 }), /VERIFY_PROXY/u, ruim);
  }
  assert.throws(() => alvoDeVerificacao({ VERIFY_PROXY: '127.0.0.1:18443' }, { porta: 1 }), /VERIFY_PROXY.*BASE_URL/u);
});

// F0-D9b (auditoria Qwen/Codex): o proxy é sempre local e com porta válida; o domínio sai também
// de api./admin.; e, sem proxy, os hosts de produção que os verificadores usam (www/app/apex) são
// trocados para o domínio da BASE_URL — nunca consultam produção sem querer.
test('VERIFY_PROXY só aceita 127.0.0.1, localhost ou ::1 com porta 1-65535', () => {
  for (const bom of ['127.0.0.1:18443', 'localhost:1', '[::1]:65535', 'LOCALHOST:8443']) {
    assert.doesNotThrow(() => alvoDeVerificacao({ BASE_URL: 'https://www.dz23.com.br', VERIFY_PROXY: bom }, { porta: 1 }), bom);
  }
  for (const ruim of ['10.0.0.5:443', 'proxy.exemplo.com:443', '127.0.0.2:443', '[2001:db8::1]:443', '127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:99999', 'localhost:']) {
    assert.throws(() => alvoDeVerificacao({ BASE_URL: 'https://www.dz23.com.br', VERIFY_PROXY: ruim }, { porta: 1 }), /VERIFY_PROXY/u, ruim);
  }
});

test('o domínio sai de www., app., api. e admin. da BASE_URL', () => {
  for (const prefixo of ['www', 'app', 'api', 'admin']) {
    const alvo = alvoDeVerificacao({ BASE_URL: `https://${prefixo}.dz23.com.br`, VERIFY_PROXY: '127.0.0.1:18443' }, { porta: 1 });
    assert.deepEqual(alvo.argsNavegador, [
      `--host-resolver-rules=MAP ${prefixo}.dz23.com.br 127.0.0.1:18443, MAP dz23.com.br 127.0.0.1:18443, MAP *.dz23.com.br 127.0.0.1:18443`,
    ], prefixo);
  }
});

test('BASE_URL sem VERIFY_PROXY: hosts de produção viram o domínio da BASE_URL, nunca produção', () => {
  const alvo = alvoDeVerificacao({ BASE_URL: 'https://dz23.localhost:8443' }, { porta: 1 });
  assert.equal(alvo.url('www.dz23.com.br', '/termos'), 'https://www.dz23.localhost:8443/termos');
  assert.equal(alvo.url('app.dz23.com.br', '/'), 'https://app.dz23.localhost:8443/');
  assert.equal(alvo.url('dz23.com.br', '/'), 'https://dz23.localhost:8443/');
  assert.throws(() => alvo.url('exemplo.com', '/'), /fora do domínio/u);
  const homolog = alvoDeVerificacao({ BASE_URL: 'https://www.homolog.dz23.com.br' }, { porta: 1 });
  assert.equal(homolog.url('app.dz23.com.br', '/dashboard'), 'https://app.homolog.dz23.com.br/dashboard');
});

test('os três verificadores usam o alvo e só sobem/derrubam o nginx próprio sem BASE_URL', () => {
  for (const arquivo of ['verificar-roteamento-publico.mjs', 'verificar-responsividade.mjs', 'verificar-navegador.mjs']) {
    const fonte = readFileSync(new URL(`./${arquivo}`, import.meta.url), 'utf8');
    assert.match(fonte, /alvoDeVerificacao\(process\.env/u, arquivo);
    assert.doesNotMatch(fonte, /127\.0\.0\.1:\$\{PORTA\}/u, `${arquivo} ainda monta a URL local à mão`);
    for (const chamada of fonte.matchAll(/^.*docker\(\[.*$/gmu)) {
      assert.match(chamada[0], /alvo\.externo/u, `${arquivo}: docker sem checar BASE_URL -> ${chamada[0].trim()}`);
    }
  }
});

// F0-D9b (auditoria Qwen): o host do Admin Master é adm.<domínio>; o domínio deriva certo dele.
test('BASE_URL no host adm.: o domínio é o mesmo dos demais hosts', () => {
  const alvo = alvoDeVerificacao({ BASE_URL: 'https://adm.dz23.com.br' }, { porta: 1 });
  assert.equal(alvo.url('www.dz23.com.br', '/'), 'https://www.dz23.com.br/');
});
