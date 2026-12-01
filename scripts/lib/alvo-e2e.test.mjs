// F1-FIX10: `npm run e2e` (config padrão) sem alvo explícito não fala com produção.
// Specs como cross-tenant-production, smoke e onboarding usavam `VITE_API_URL ?? https://api.dz23.com.br`
// e o servidor local (Vite) também apontava para a API de produção por padrão.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import { API_LOCAL_E2E, alvoDoE2E } from './alvo-e2e.mjs';

const RAIZ = resolve(import.meta.dirname, '..', '..');
const ler = (caminho) => readFileSync(resolve(RAIZ, caminho), 'utf8');

test('sem E2E_BASE_URL nem VITE_API_URL: alvo local, API no loopback e barreira ligada', () => {
  const alvo = alvoDoE2E({});
  assert.equal(alvo.explicito, false);
  assert.equal(alvo.apiUrl, API_LOCAL_E2E);
  assert.equal(new URL(API_LOCAL_E2E).hostname, '127.0.0.1');
  assert.match(alvo.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/u, 'o "proxy" é o ralo local da barreira');
  for (const local of ['localhost', '127.0.0.1', '[::1]', '*.localhost']) {
    assert.ok(alvo.proxy.bypass.split(',').includes(local), `${local} passa direto`);
  }
});

test('VITE_API_URL explícito: o usuário escolheu a API, sem barreira', () => {
  for (const env of [{ VITE_API_URL: 'https://api.dz23.com.br' }, { VITE_API_URL: 'https://api.dz23.com.br', E2E_BASE_URL: 'https://app.dz23.com.br' }]) {
    const alvo = alvoDoE2E(env);
    assert.equal(alvo.explicito, true, JSON.stringify(env));
    assert.equal(alvo.proxy, undefined);
    assert.equal(alvo.apiUrl, 'https://api.dz23.com.br');
  }
  assert.equal(alvoDoE2E({ VITE_API_URL: ' http://localhost:3333 ' }).apiUrl, 'http://localhost:3333');
  assert.equal(alvoDoE2E({ E2E_BASE_URL: '  ' }).explicito, false, 'valor em branco não é alvo');
  assert.equal(alvoDoE2E({ VITE_API_URL: '  ' }).explicito, false, 'valor em branco não é alvo');
});

test('FIX10b: só E2E_BASE_URL não libera a API de produção — API no loopback e ralo ligado', () => {
  for (const base of ['http://127.0.0.1:4173', 'https://app.dz23.com.br']) {
    const alvo = alvoDoE2E({ E2E_BASE_URL: base });
    assert.equal(alvo.explicito, false, `${base}: a API não foi escolhida`);
    assert.equal(alvo.apiUrl, API_LOCAL_E2E, `${base}: API no loopback que ninguém atende`);
    assert.match(alvo.proxy?.server ?? '', /^http:\/\/127\.0\.0\.1:\d+$/u, `${base}: ralo ligado`);
  }
  // O host do app escolhido passa direto (o usuário o escolheu); a API de produção continua no ralo.
  const remoto = alvoDoE2E({ E2E_BASE_URL: 'https://app.dz23.com.br' });
  const liberados = remoto.proxy.bypass.split(',');
  assert.ok(liberados.includes('app.dz23.com.br'), 'o app escolhido passa direto');
  assert.ok(!liberados.includes('api.dz23.com.br'), 'a API de produção não passa');
  assert.deepEqual(remoto.hostsLiberados, ['app.dz23.com.br']);
  assert.deepEqual(alvoDoE2E({ E2E_BASE_URL: 'http://127.0.0.1:4173' }).hostsLiberados, [], 'loopback já passa');
  assert.deepEqual(alvoDoE2E({}).hostsLiberados, []);
});

test('FIX10b: E2E_ALVO_EXPLICITO herdado do ambiente não desliga a barreira', () => {
  for (const marcado of ['1', '0', 'sim']) {
    const alvo = alvoDoE2E({ E2E_ALVO_EXPLICITO: marcado });
    assert.equal(alvo.explicito, false, `E2E_ALVO_EXPLICITO=${marcado}`);
    assert.ok(alvo.proxy, `E2E_ALVO_EXPLICITO=${marcado}: ralo ligado`);
  }
  // Recalculado sempre do ambiente: o mesmo ambiente dá o mesmo alvo no runner e nos workers.
  assert.deepEqual(
    alvoDoE2E({ VITE_API_URL: 'https://api.dz23.com.br', E2E_ALVO_EXPLICITO: '0' }),
    alvoDoE2E({ VITE_API_URL: 'https://api.dz23.com.br' }),
  );
});

test('FIX10b: a config não grava marcador nem troca VITE_API_URL no ambiente (runner e workers recalculam igual)', () => {
  const config = ler('playwright.config.ts');
  assert.doesNotMatch(config, /E2E_ALVO_EXPLICITO/u);
  assert.doesNotMatch(config, /process\.env\.VITE_API_URL\s*=/u);
  assert.doesNotMatch(ler('scripts/lib/alvo-e2e.mjs'), /E2E_ALVO_EXPLICITO/u);
});

test('FIX10b: nenhum spec cai na API de produção por padrão; a URL da API vem do helper', () => {
  const pasta = resolve(RAIZ, 'e2e');
  const arquivos = readdirSync(pasta, { recursive: true })
    .map(String)
    .filter((nome) => nome.endsWith('.ts'));
  for (const arquivo of arquivos) {
    const fonte = ler(`e2e/${arquivo.replaceAll('\\', '/')}`);
    assert.ok(!/\?\?\s*["'`]https:\/\/api\.dz23\.com\.br/u.test(fonte), `${arquivo}: fallback para produção`);
  }
  for (const spec of ['authenticated-users', 'company-switch', 'cross-tenant-production', 'dashboard-responsive', 'onboarding', 'pwa-production', 'service-worker-block', 'smoke']) {
    assert.match(ler(`e2e/${spec}.spec.ts`), /urlDaApiDoE2E\(\)/u, `${spec}: usa o helper`);
  }
  assert.match(ler('e2e/helpers/alvo-explicito.ts'), /export function urlDaApiDoE2E\(\)/u);
});

test('FIX10b: contextos criados à mão herdam o proxy do ralo', () => {
  for (const spec of ['a11y', 'keyboard', 'performance-shell']) {
    const fonte = ler(`e2e/${spec}.spec.ts`);
    for (const chamada of fonte.match(/browser\.newContext\([^)]*\)/gu) ?? []) {
      assert.match(chamada, /opcoesDeContextoDaBarreira\(\)/u, `${spec}: ${chamada}`);
    }
    assert.match(fonte, /browser\.newContext\(/u, `${spec}: ainda cria o contexto`);
  }
  assert.match(ler('e2e/helpers/alvo-explicito.ts'), /export function opcoesDeContextoDaBarreira\(\)/u);
});

test('a porta do ralo aceita E2E_BARREIRA_PORTA válida e recusa lixo', () => {
  assert.equal(alvoDoE2E({ E2E_BARREIRA_PORTA: '48000' }).proxy.server, 'http://127.0.0.1:48000');
  assert.throws(() => alvoDoE2E({ E2E_BARREIRA_PORTA: '80' }), /E2E_BARREIRA_PORTA/u);
});

test('playwright.config.ts usa o alvo: API local no build, barreira (proxy + ralo) e preview local', () => {
  const config = ler('playwright.config.ts');
  assert.match(config, /alvoDoE2E\(/u);
  assert.match(config, /proxy: alvo\.proxy/u);
  assert.match(config, /globalSetup/u);
  assert.match(config, /vite preview/u);
  assert.match(config, /VITE_API_URL: alvo\.apiUrl/u);
});

test('specs que dependem de produção são pulados sem alvo explícito', () => {
  for (const spec of [
    'cross-tenant-production',
    'authenticated-users',
    'company-switch',
    'dashboard-responsive',
    'pwa-production',
    'service-worker-block',
  ]) {
    assert.match(ler(`e2e/${spec}.spec.ts`), /^exigeAlvoExplicito\(\);$/mu, `${spec}: pula no topo do arquivo`);
  }
  // smoke: só o teste da tela de login é local; os demais falam com a API real.
  const smoke = ler('e2e/smoke.spec.ts');
  assert.equal(smoke.match(/^ {4}exigeAlvoExplicito\(\);$/gmu)?.length, 6, 'smoke: os seis testes de API real pulam');
});
