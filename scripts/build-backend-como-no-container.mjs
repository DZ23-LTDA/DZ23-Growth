#!/usr/bin/env node
/**
 * Constrói o backend no mesmo contexto que a imagem de produção recebe.
 *
 * Simétrico ao portão do frontend, e pela mesma razão: o build do site passou
 * localmente e falhou na imagem porque o contexto era outro. O backend publica
 * a partir de `backend/` com o seu próprio `.dockerignore`, e o Deploy 2
 * introduz `backend/shared/` no caminho de compilação — se algo excluir esse
 * diretório da imagem, o build quebra no deploy e não aqui.
 */
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const backend = resolve(import.meta.dirname, '..', 'backend');
const destino = mkdtempSync(join(tmpdir(), 'dz23-backend-build-'));

function padroesIgnorados() {
  const arquivo = join(backend, '.dockerignore');
  if (!existsSync(arquivo)) return [];
  return readFileSync(arquivo, 'utf8')
    .split('\n')
    .map((linha) => linha.trim())
    .filter((linha) => linha && !linha.startsWith('#'))
    .map((linha) =>
      linha.startsWith('!')
        ? { negado: true, alvo: linha.slice(1).replace(/^\/+|\/+$/gu, '') }
        : { negado: false, alvo: linha.replace(/^\/+|\/+$/gu, '') },
    );
}

function globSegmento(padrao, valor) {
  const fonte = padrao
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*')
    .replace(/\?/gu, '.');
  return new RegExp(`^${fonte}$`, 'u').test(valor);
}

function casa(alvo, caminho) {
  if (!alvo.includes('/')) return caminho.split('/').some((parte) => globSegmento(alvo, parte));
  const partesAlvo = alvo.split('/');
  const partesCaminho = caminho.split('/');
  if (partesCaminho.length < partesAlvo.length) return false;
  return partesAlvo.every((parte, indice) => globSegmento(parte, partesCaminho[indice]));
}

function entraNaImagem(caminho, padroes) {
  let dentro = true;
  for (const { negado, alvo } of padroes) {
    if (casa(alvo, caminho)) dentro = negado;
  }
  return dentro;
}

function copiarContexto(padroes) {
  const pilha = [''];
  while (pilha.length > 0) {
    const relativo = pilha.pop();
    for (const entrada of readdirSync(join(backend, relativo), { withFileTypes: true })) {
      const caminho = relativo ? `${relativo}/${entrada.name}` : entrada.name;
      if (entrada.isDirectory()) {
        if (entrada.name !== 'node_modules') pilha.push(caminho);
        continue;
      }
      if (entrada.isSymbolicLink() || !entraNaImagem(caminho, padroes)) continue;
      mkdirSync(dirname(join(destino, caminho)), { recursive: true });
      copyFileSync(join(backend, caminho), join(destino, caminho));
    }
  }
}

try {
  copiarContexto(padroesIgnorados());

  if (!existsSync(join(destino, 'node_modules'))) {
    symlinkSync(join(backend, 'node_modules'), join(destino, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir'); // F0-E1: no Windows, link de pasta sem privilégio de administrador
  }

  // Tudo que o tsconfig compila precisa ter sobrevivido à cópia.
  for (const exigido of ['api', 'shared', 'scripts', 'packages']) {
    if (!existsSync(join(destino, exigido))) {
      console.error(`O contexto da imagem não contém backend/${exigido}, que o tsconfig compila.`);
      process.exit(1);
    }
  }

  console.log(`Construindo em ${destino} (contexto da imagem do backend)`);
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) {
    execFileSync(process.execPath, [npmExecPath, 'run', 'build'], { cwd: destino, stdio: 'inherit' });
  } else {
    execFileSync('npm', ['run', 'build'], { cwd: destino, stdio: 'inherit' });
  }
  console.log('\nBuild do backend reproduzido no contexto do contêiner: OK');
} catch (erro) {
  console.error('\nBuild do backend FALHOU no contexto do contêiner.');
  process.exitCode = 1;
  if (erro instanceof Error && erro.message) console.error(erro.message);
} finally {
  rmSync(destino, { recursive: true, force: true });
}
