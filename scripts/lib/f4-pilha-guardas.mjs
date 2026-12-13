// FIX-O13 (itens 13 e 14): guardas da pilha do aceite da F4 (e2e/stubs/f4-stack.mjs). Sem dependência além do Node.
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';

/**
 * Item 13: a imagem tem de estar no Docker LOCAL antes do `docker run` (que, sem ela, baixaria da rede em silêncio). Só consulta
 * (`docker image inspect`); ausente → erro claro, nada é baixado. Quem chama ainda passa `--pull never` ao `docker run`.
 */
export function assertLocalDockerImage(image, run = execFileSync) {
  try {
    run('docker', ['image', 'inspect', image], { stdio: 'ignore' });
  } catch {
    throw new Error(`A imagem ${image} não está no Docker local. A pilha do aceite da F4 não baixa nada da rede: `
      + 'carregue a imagem (docker load) ou construa-a localmente e suba de novo.');
  }
}

/**
 * Item 14: pasta da execução (senhas, chaves e certificados SINTÉTICOS desta rodada) recriada VAZIA e privada (0700). No Windows o
 * modo POSIX não vale (o Node ignora): a pasta fica no %TEMP% do usuário, dentro do perfil dele, e é apagada a cada subida.
 */
export function createPrivateRunDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

/** Item 14: arquivo privado (0600) — o `mode` do writeFileSync passa pela umask; o chmod garante o 0600 (POSIX). */
export function writePrivateFile(path, content) {
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

/** Item 14: antes de ler, recusa (POSIX) arquivo da execução que outros usuários leem ou gravam. No Windows não se aplica. */
export function assertPrivateFile(path, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') return;
  const mode = (options.stat ?? statSync)(path).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`O arquivo da execução ${path} está aberto para outros usuários (modo ${mode.toString(8)}); ele guarda senhas e chaves desta rodada. Apague a pasta e suba a pilha de novo.`);
  }
}
