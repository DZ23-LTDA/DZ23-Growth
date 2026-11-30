#!/usr/bin/env node
/**
 * Constrói o frontend no MESMO contexto que a imagem de produção recebe.
 *
 * O build local passou e o do contêiner falhou: `.dockerignore` exclui
 * `backend/` da imagem do site, e um teste importa o backend de propósito —
 * comparar as duas implementações do cálculo de crédito é o objetivo dele. Na
 * máquina de quem escreve, `backend/` existe; na imagem, não. O portão anterior
 * media a árvore errada.
 *
 * Este script copia o repositório aplicando o `.dockerignore`, liga o
 * node_modules existente e roda o build ali. Se passar aqui, passa na imagem.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const raiz = resolve(import.meta.dirname, '..');
const destino = mkdtempSync(join(tmpdir(), 'dz23-build-'));

/**
 * Decide, para cada caminho, se ele entra na imagem — com a semântica do Docker.
 *
 * O Docker aplica os padrões em ordem e a ÚLTIMA regra que casa vence, o que
 * permite `backend` seguido de `!backend/shared`. Traduzir isso para regras de
 * rsync é traiçoeiro (lá a PRIMEIRA regra vence), e um tradutor errado faz o
 * portão medir um contexto que não é o da imagem — que é justamente o erro que
 * este portão existe para impedir. Implementar a regra do Docker é mais simples
 * do que traduzi-la.
 */
function lerPadroes() {
  const arquivo = join(raiz, '.dockerignore');
  if (!existsSync(arquivo)) return [];
  return readFileSync(arquivo, 'utf8')
    .split('\n')
    .map((linha) => linha.trim())
    .filter((linha) => linha && !linha.startsWith('#'))
    .map((linha) => (linha.startsWith('!')
      ? { negado: true, alvo: linha.slice(1).replace(/^\/+/u, '') }
      : { negado: false, alvo: linha.replace(/^\/+/u, '') }));
}

/** Um padrão casa o caminho ou qualquer ancestral dele, como no Docker. */
function casa(alvo, caminho) {
  return caminho === alvo || caminho.startsWith(`${alvo}/`);
}

function entraNaImagem(caminho, padroes) {
  let dentro = true;
  for (const { negado, alvo } of padroes) {
    if (casa(alvo, caminho)) dentro = negado;
  }
  return dentro;
}

/** Copia o repositório aplicando a decisão acima, arquivo a arquivo. */
function copiarContexto(padroes) {
  const pilha = [''];
  while (pilha.length > 0) {
    const relativo = pilha.pop();
    for (const entrada of readdirSync(join(raiz, relativo), { withFileTypes: true })) {
      const caminho = relativo ? `${relativo}/${entrada.name}` : entrada.name;
      if (caminho === '.git') continue;
      if (entrada.isDirectory()) {
        // Um diretório excluído ainda é percorrido: pode conter uma exceção.
        // `node_modules` é a única exceção à exceção — nunca há nada a
        // reincluir lá dentro, e descer nele custaria minutos.
        if (entrada.name !== 'node_modules') pilha.push(caminho);
        continue;
      }
      // Links simbólicos não são copiados: a imagem instala as suas próprias
      // dependências, e seguir um link para fora do repositório sairia do
      // contexto.
      if (entrada.isSymbolicLink()) continue;
      if (!entraNaImagem(caminho, padroes)) continue;
      mkdirSync(dirname(join(destino, caminho)), { recursive: true });
      copyFileSync(join(raiz, caminho), join(destino, caminho));
    }
  }
}

try {
  copiarContexto(lerPadroes());

  if (!existsSync(join(destino, 'node_modules'))) {
    symlinkSync(join(raiz, 'node_modules'), join(destino, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir'); // F0-E1: no Windows, link de pasta sem privilégio de administrador
  }

  // A prova de que o contexto é o certo: o backend não vem junto, mas a matriz
  // comercial vem — que é exatamente o que o `.dockerignore` declara.
  if (existsSync(join(destino, 'backend', 'api'))) {
    console.error('O contexto simulado contém backend/api, o que a imagem do site não tem.');
    process.exit(1);
  }
  if (!existsSync(join(destino, 'backend', 'shared', 'src', 'plan-matrix.ts'))) {
    console.error('O contexto simulado não contém a matriz comercial, que a imagem do site precisa.');
    console.error('A exceção `!backend/shared` do .dockerignore não foi respeitada.');
    process.exit(1);
  }

  console.log(`Construindo em ${destino} (contexto da imagem, sem backend/)`);

  // O contexto é o da imagem, mas o AMBIENTE ainda é esta máquina — onde o
  // Playwright já baixou o navegador e o build passa. Na imagem Alpine ele não
  // baixa, e a pré-renderização quebrou o deploy exatamente por isso: o portão
  // deu verde porque media o que tinha aqui, não o que existe lá.
  //
  // O Dockerfile aponta o Chromium do sistema por variável de ambiente. Se essa
  // ligação sumir, o build da imagem falha e este portão precisa falhar junto.
  const dockerfile = readFileSync(join(raiz, 'Dockerfile'), 'utf8');
  const usaNavegadorNoBuild = /node scripts\/prerender\.mjs|npm run build/.test(dockerfile)
    && readFileSync(join(raiz, 'package.json'), 'utf8').includes('prerender.mjs');
  if (usaNavegadorNoBuild && !dockerfile.includes('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH')) {
    console.error('O build pré-renderiza com navegador, e o Dockerfile não aponta um executável.');
    console.error('Na imagem Alpine o Playwright não baixa binário: o deploy falharia.');
    process.exit(1);
  }

  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) {
    execFileSync(process.execPath, [npmExecPath, 'run', 'build:imagem'], { cwd: destino, stdio: 'inherit' });
  } else {
    execFileSync('npm', ['run', 'build:imagem'], { cwd: destino, stdio: 'inherit' });
  }
  console.log('\nBuild reproduzido no contexto do contêiner: OK');
} catch (erro) {
  console.error('\nBuild FALHOU no contexto do contêiner.');
  console.error('Isto é o que aconteceria no deploy, mesmo que `npm run build` passe aqui.');
  process.exitCode = 1;
  if (erro instanceof Error && erro.message) console.error(erro.message);
} finally {
  rmSync(destino, { recursive: true, force: true });
}
