/**
 * PEND-306: sinal de vida das rotinas. O processo grava em `/tmp` (tmpfs no contêiner) quando TERMINA uma rodada; o
 * healthcheck do contêiner (`worker-heartbeat-check.ts`) lê o arquivo. Fica não saudável quando nenhuma rodada termina há
 * mais tempo que o limite (laço parado, banco fora, rodada presa) ou quando uma rotina falha em TODAS as empresas por
 * rodadas seguidas. Rodada sem nada a fazer conta: o laço está andando. Não guarda dado de cliente.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HEARTBEAT_FAILING_ROUNDS = 3;

export type HeartbeatRun = { job: string; error?: unknown };
export type HeartbeatOptions = { directory?: string; now?: () => Date };
export type WorkerHealth =
  | { ok: true }
  | { ok: false; reason: 'SEM_RODADA' | 'RODADA_PARADA' }
  | { ok: false; reason: 'ROTINA_FALHANDO'; jobs: string[] };

type HeartbeatFile = { at: string; failing: Record<string, number> };

export function heartbeatPath(name: string, directory: string = tmpdir()): string {
  return join(directory, `dz23-heartbeat-${name}.json`);
}

export function createWorkerHeartbeat(name: string, options: HeartbeatOptions = {}): { round(ran: readonly HeartbeatRun[]): void } {
  const path = heartbeatPath(name, options.directory);
  const streaks = new Map<string, number>();
  return {
    round(ran) {
      // Uma rotina que não rodou nesta rodada (frequência, horário) mantém a contagem que tinha.
      for (const job of new Set(ran.map((item) => item.job))) {
        const allFailed = ran.filter((item) => item.job === job).every((item) => item.error !== undefined);
        streaks.set(job, allFailed ? (streaks.get(job) ?? 0) + 1 : 0);
      }
      const content: HeartbeatFile = { at: (options.now?.() ?? new Date()).toISOString(), failing: Object.fromEntries([...streaks].filter(([, rounds]) => rounds > 0)) };
      // A pasta temporária pode ser dividida: nome sorteado, só de quem grava, e nunca por cima de arquivo ou atalho que já exista.
      const draft = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(draft, JSON.stringify(content), { mode: 0o600, flag: 'wx' });
        renameSync(draft, path);
      } catch (error) {
        rmSync(draft, { force: true });
        // Sem o arquivo o healthcheck acusa; a rotina não para por causa disso.
        process.stderr.write(`${JSON.stringify({ level: 'warn', event: 'worker.heartbeat_write_failed', code: (error as { code?: string }).code })}\n`);
      }
    },
  };
}

export function readWorkerHealth(name: string, options: HeartbeatOptions & { maxAgeMs: number }): WorkerHealth {
  let content: HeartbeatFile;
  try {
    content = JSON.parse(readFileSync(heartbeatPath(name, options.directory), 'utf8')) as HeartbeatFile;
  } catch {
    return { ok: false, reason: 'SEM_RODADA' };
  }
  const age = (options.now?.() ?? new Date()).getTime() - Date.parse(content.at);
  if (!(age <= options.maxAgeMs)) return { ok: false, reason: 'RODADA_PARADA' };
  const jobs = Object.entries(content.failing ?? {}).filter(([, rounds]) => rounds >= HEARTBEAT_FAILING_ROUNDS).map(([job]) => job);
  return jobs.length > 0 ? { ok: false, reason: 'ROTINA_FALHANDO', jobs } : { ok: true };
}

/** `<nome>:<segundos>` (um por laço do processo); argumento inválido reprova. */
export function checkHeartbeats(specs: readonly string[], options: HeartbeatOptions = {}): { ok: boolean; checks: Array<{ name: string } & WorkerHealth> } {
  const checks = specs.map((spec) => {
    const [name = '', seconds = ''] = spec.split(':');
    const maxAgeMs = Number(seconds) * 1000;
    if (!/^[a-z-]+$/u.test(name) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) return { name, ok: false as const, reason: 'SEM_RODADA' as const };
    return { name, ...readWorkerHealth(name, { ...options, maxAgeMs }) };
  });
  return { ok: checks.length > 0 && checks.every((check) => check.ok), checks };
}
