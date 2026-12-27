/** PEND-306: a saúde dos programas de fundo acusa rotina parada, não só processo vivo. */
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkHeartbeats, createWorkerHeartbeat, readWorkerHealth } from '../api/src/scheduler/worker-heartbeat.js';

let directory: string;
let clock: Date;
const now = () => clock;
const later = (seconds: number) => { clock = new Date(clock.getTime() + seconds * 1000); };
const health = () => readWorkerHealth('financeiro', { directory, now, maxAgeMs: 900_000 });

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'dz23-hb-')); clock = new Date('2026-12-26T12:00:00Z'); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

describe('PEND-306: sinal de vida das rotinas', () => {
  it('antes da primeira rodada não está saudável', () => {
    expect(health()).toEqual({ ok: false, reason: 'SEM_RODADA' });
  });

  it('rodada recente, mesmo sem nada a fazer, é saudável; rodada antiga é rotina parada', () => {
    createWorkerHeartbeat('financeiro', { directory, now }).round([]);
    later(900);
    expect(health()).toEqual({ ok: true });
    later(1);
    expect(health()).toEqual({ ok: false, reason: 'RODADA_PARADA' });
  });

  it('rotina que falha em todas as empresas três vezes seguidas é acusada; um sucesso zera', () => {
    const heartbeat = createWorkerHeartbeat('financeiro', { directory, now });
    const failed = [{ job: 'dda-sync', error: 'X' }, { job: 'dda-sync', error: 'X' }];
    heartbeat.round(failed);
    heartbeat.round(failed);
    expect(health()).toEqual({ ok: true });
    heartbeat.round([]);
    heartbeat.round(failed);
    expect(health()).toEqual({ ok: false, reason: 'ROTINA_FALHANDO', jobs: ['dda-sync'] });
    heartbeat.round([{ job: 'dda-sync', error: 'X' }, { job: 'dda-sync' }]);
    expect(health()).toEqual({ ok: true });
  });

  it('nunca escreve por cima de arquivo já posto na pasta temporária e não deixa rascunho', () => {
    const other = join(directory, 'de-outro-programa.txt');
    writeFileSync(other, 'intacto');
    linkSync(other, join(directory, 'dz23-heartbeat-financeiro.json.tmp'));
    createWorkerHeartbeat('financeiro', { directory, now }).round([]);
    expect(readFileSync(other, 'utf8')).toBe('intacto');
    expect(health()).toEqual({ ok: true });
    expect(readdirSync(directory).sort()).toEqual(['de-outro-programa.txt', 'dz23-heartbeat-financeiro.json', 'dz23-heartbeat-financeiro.json.tmp']);
  });

  it('o healthcheck reprova se qualquer laço do processo parou ou se o argumento é inválido', () => {
    createWorkerHeartbeat('integracoes-rotinas', { directory, now }).round([]);
    const specs = ['integracoes-rotinas:900', 'integracoes-webhooks:300'];
    expect(checkHeartbeats(specs, { directory, now }).ok).toBe(false);
    createWorkerHeartbeat('integracoes-webhooks', { directory, now }).round([]);
    expect(checkHeartbeats(specs, { directory, now }).ok).toBe(true);
    later(301);
    expect(checkHeartbeats(specs, { directory, now }).ok).toBe(false);
    expect(checkHeartbeats([], { directory, now }).ok).toBe(false);
    expect(checkHeartbeats(['financeiro:abc'], { directory, now }).ok).toBe(false);
  });
});
