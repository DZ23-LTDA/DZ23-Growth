// FECHO-W7: grava os planos de cobrança no banco descartável do primeiro uso (o cadastro escolhe um plano: sem eles o
// `e2e:first-use` nem começa). Usa o semeador REAL da API (`billing-plans-seed`), como migrador, que é o papel que escreve o
// catálogo também na imagem de produção. Nada de credencial: só o .env de exemplo e segredos aleatórios desta execução.
//
//   DATABASE_URL=... DATABASE_MIGRATION_URL=... DATABASE_SCHEDULER_URL=... npm run e2e:first-use:planos
//
// Pré-requisitos: banco migrado e `npm --prefix backend run build`.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { firstUseBackendEnv } from './first-use-stack.mjs';

const backendDir = join(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), 'backend');
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Só banco descartável desta máquina: `dz23_test` (job do CI) ou `dz23_<tarefa>_e2e`. A mensagem não repete a URL (tem senha). */
export function assertDisposableDatabase(value) {
  let url;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new Error('DATABASE_MIGRATION_URL ausente ou inválida: informe o banco descartável do primeiro uso.');
  }
  const name = url.pathname.slice(1);
  const allowed = /^postgres(ql)?:$/u.test(url.protocol) && LOOPBACK.has(url.hostname) && url.search === '' && /^dz23_(test|[a-z0-9_]+_e2e)$/u.test(name);
  if (!allowed) throw new Error('Recusado: os planos do primeiro uso só entram em banco descartável desta máquina (dz23_test ou dz23_<tarefa>_e2e).');
}

function main() {
  const { DATABASE_MIGRATION_URL, DATABASE_SCHEDULER_URL } = process.env;
  assertDisposableDatabase(DATABASE_MIGRATION_URL);
  const seeder = join('dist', 'scripts', 'billing-plans-seed.js');
  if (!existsSync(join(backendDir, seeder))) throw new Error('backend sem build: rode `npm --prefix backend run build`');
  const run = spawnSync(process.execPath, [seeder], {
    cwd: backendDir,
    env: firstUseBackendEnv({ DATABASE_URL: DATABASE_MIGRATION_URL, DATABASE_MIGRATION_URL, DATABASE_SCHEDULER_URL: DATABASE_SCHEDULER_URL ?? '' }),
    stdio: 'inherit',
  });
  process.exitCode = run.status ?? 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
