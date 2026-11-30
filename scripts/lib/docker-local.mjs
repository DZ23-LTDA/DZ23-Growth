// F0-E1 (A10): como chamar o docker nos verificadores locais.
// No Windows (Docker Desktop) não existe sudo: chama `docker` direto. No Linux mantém `sudo docker`
// (servidor e máquinas onde o usuário não está no grupo docker); DZ23_DOCKER_SUDO=0 desliga.
import { spawnSync } from 'node:child_process';

export function comandoDocker({ plataforma = process.platform, env = process.env } = {}) {
  if (plataforma === 'win32' || env.DZ23_DOCKER_SUDO === '0') return ['docker'];
  return ['sudo', 'docker'];
}

export function docker(args, opcoes = {}) {
  const [programa, ...prefixo] = comandoDocker();
  return spawnSync(programa, [...prefixo, ...args], { encoding: 'utf8', ...opcoes });
}
