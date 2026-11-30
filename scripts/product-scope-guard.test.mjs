// Guarda de escopo do produto DZ23: falha enquanto existir no código ativo qualquer coisa que a
// v1 removeu (Barber/Beleza, segmentos, módulos fora da v1, provedores descartados).
// Rodar: npm run test:product-scope
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FORBIDDEN_PATHS, FORBIDDEN_PATTERNS, IGNORED, IGNORED_PATTERNS_BY_FILE, LEGACY_ENVIRONMENT_PATTERNS,
  SCANNED_ROOTS, TEXT_EXTENSIONS, legacyEnvironmentAllowed,
} from './product-scope.config.mjs';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASTAS_FORA = new Set(['node_modules', 'dist', '.git', 'coverage', '.superpowers']);
const ignorado = (rel) => IGNORED.some((i) => rel === i || rel.startsWith(`${i}/`));

function listar(rel) {
  const abs = path.join(RAIZ, rel);
  if (!existsSync(abs) || ignorado(rel)) return [];
  if (statSync(abs).isFile()) return [rel];
  const saida = [];
  for (const entrada of readdirSync(abs, { withFileTypes: true })) {
    if (PASTAS_FORA.has(entrada.name)) continue;
    const filho = `${rel}/${entrada.name}`;
    if (entrada.isDirectory()) saida.push(...listar(filho));
    else if (TEXT_EXTENSIONS.includes(path.extname(entrada.name)) && !ignorado(filho)) saida.push(filho);
  }
  return saida;
}

const ARQUIVOS = [...new Set(SCANNED_ROOTS.flatMap(listar))].map((rel) => ({
  rel,
  linhas: readFileSync(path.join(RAIZ, rel), 'utf8').split(/\r?\n/),
}));

test('escopo: sanidade da varredura (raízes existem e há arquivos lidos)', () => {
  const faltando = SCANNED_ROOTS.filter((raiz) => !existsSync(path.join(RAIZ, raiz)));
  assert.deepEqual(faltando, [], `raízes inexistentes: ${faltando.join(', ')}`);
  assert.ok(ARQUIVOS.length >= 500, `só ${ARQUIVOS.length} arquivos lidos: a varredura não está olhando o código`);
});

for (const { id, regex, motivo } of FORBIDDEN_PATTERNS) {
  test(`escopo: ${id}`, () => {
    const achados = [];
    for (const { rel, linhas } of ARQUIVOS) {
      if (IGNORED_PATTERNS_BY_FILE[rel]?.includes(id)) continue;
      if (regex.test(rel)) achados.push(`${rel} (nome do arquivo)`);
      linhas.forEach((linha, i) => {
        if (regex.test(linha)) achados.push(`${rel}:${i + 1}`);
      });
    }
    assert.equal(achados.length, 0, `${motivo}\n${achados.length} ocorrência(s):\n  ${achados.slice(0, 20).join('\n  ')}`);
  });
}

for (const { id, caminho, motivo } of FORBIDDEN_PATHS) {
  test(`escopo: ${id}`, () => {
    assert.equal(existsSync(path.join(RAIZ, caminho)), false, `${motivo} (${caminho} ainda existe)`);
  });
}

// F0-E1: o guarda de escopo roda dentro do build (não depende de alguém lembrar de rodá-lo).
// A imagem do site não recebe backend/ (.dockerignore), e o guarda lê backend/: por isso o
// Dockerfile roda build:imagem (o mesmo build sem o guarda) e o build local/CI roda o guarda antes.
test('escopo: o script build roda test:product-scope antes de compilar', () => {
  const pacote = JSON.parse(readFileSync(path.join(RAIZ, 'package.json'), 'utf8'));
  const passos = pacote.scripts.build.split('&&').map((passo) => passo.trim());
  assert.deepEqual(passos, ['npm run test:product-scope', 'npm run build:imagem']);
  const imagem = pacote.scripts['build:imagem'] ?? '';
  assert.match(imagem, /tsc -p tsconfig\.build\.json && vite build/u);
  assert.doesNotMatch(imagem, /test:product-scope/u);
  const dockerfile = readFileSync(path.join(RAIZ, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^RUN npm run build:imagem$/mu, 'Dockerfile deve rodar build:imagem');
  assert.doesNotMatch(dockerfile, /^RUN npm run build$/mu);
});

// F0-D9 (A25): o ambiente antigo (Supabase Cloud e servidor antigo) não volta a lugar nenhum do
// repositório fora da documentação histórica. Lista o que o git versiona MAIS os arquivos novos
// ainda não versionados (o guarda pega a volta antes do commit), respeitando o .gitignore.
const permitidoNoLegado = legacyEnvironmentAllowed;
// F0-D9b: sem lista de extensões. Todo arquivo listado é lido; binário (byte nulo no conteúdo,
// como PNG, WebP, MP4, ZIP) fica fora por detecção, não pelo nome. Arquivo temporário que sumiu
// entre a listagem e a leitura (ex.: vite.config.ts.timestamp-* de um vitest ao lado) é pulado.
function lerTextoOuNada(rel) {
  let bruto;
  try {
    bruto = readFileSync(path.join(RAIZ, rel));
  } catch (erro) {
    if (erro?.code === 'ENOENT' || erro?.code === 'EISDIR') return null;
    throw erro;
  }
  return bruto.includes(0) ? null : bruto.toString('utf8');
}
const CONTEUDO_REPO = new Map(execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: RAIZ, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean)
  .filter((rel) => !permitidoNoLegado(rel))
  .map((rel) => [rel, lerTextoOuNada(rel)])
  .filter(([, conteudo]) => conteudo !== null));
const ARQUIVOS_REPO = [...CONTEUDO_REPO.keys()];

test('legado: a varredura do repositório inteiro lê arquivos de fora das raízes de código', () => {
  assert.ok(ARQUIVOS_REPO.length >= 1000, `só ${ARQUIVOS_REPO.length} arquivos na varredura do repositório`);
  for (const fora of ['BACKLOG.md', 'README.md', 'backend/docs/go-live-final-readiness.md']) {
    if (existsSync(path.join(RAIZ, fora))) assert.ok(ARQUIVOS_REPO.includes(fora), `${fora} fora da varredura`);
  }
  assert.equal(ARQUIVOS_REPO.some((rel) => rel.startsWith('docs/') && rel.endsWith('.md')), false, 'docs/**/*.md é histórico e fica fora');
  assert.equal(ARQUIVOS_REPO.some((rel) => rel.startsWith('docs/arquivo/')), false, 'docs/arquivo/ é histórico e fica fora');
  if (existsSync(path.join(RAIZ, 'docs/audit/core-inventory.json'))) {
    assert.ok(ARQUIVOS_REPO.includes('docs/audit/core-inventory.json'), 'JSON gerado em docs/ precisa ser varrido');
  }
});

// F0-D9b: a varredura do legado não tem lista fechada de extensões. Unidades systemd, Python,
// TypeScript .mts/.cts, Dockerfile.* e arquivos sem extensão entram; binário fica fora por conteúdo.
test('legado: a varredura cobre todo arquivo de texto (sem lista de extensões) e pula binário por conteúdo', () => {
  const versionados = execFileSync('git', ['ls-files', '-z'], { cwd: RAIZ, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  const exigidos = versionados.filter((rel) => !permitidoNoLegado(rel) && (
    /\.(service|timer|py|mts|cts)$/u.test(rel) || /(^|\/)Dockerfile\.[^/]+$/u.test(rel) || !path.basename(rel).includes('.')
  ));
  assert.ok(exigidos.some((rel) => rel.endsWith('.service')), 'o repositório deveria ter unidades .service versionadas');
  const fora = exigidos.filter((rel) => existsSync(path.join(RAIZ, rel)) && !ARQUIVOS_REPO.includes(rel));
  assert.deepEqual(fora, [], `arquivos de texto fora da varredura do legado: ${fora.join(', ')}`);
  const binarios = ARQUIVOS_REPO.filter((rel) => /\.(png|webp|mp4|zip|tgz|ico)$/u.test(rel));
  assert.deepEqual(binarios, [], 'binário entrou na varredura do legado');
});

for (const { id, regex, motivo } of LEGACY_ENVIRONMENT_PATTERNS) {
  test(`legado: ${id}`, () => {
    const achados = [];
    for (const [rel, conteudo] of CONTEUDO_REPO) {
      if (regex.test(rel)) achados.push(`${rel} (nome do arquivo)`);
      const linhas = conteudo.split(/\r?\n/);
      linhas.forEach((linha, i) => { if (regex.test(linha)) achados.push(`${rel}:${i + 1}`); });
    }
    assert.equal(achados.length, 0, `${motivo}\n${achados.length} ocorrência(s):\n  ${achados.slice(0, 30).join('\n  ')}`);
  });
}
