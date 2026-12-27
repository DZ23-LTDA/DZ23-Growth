import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { appendErasureLog, erasureDigest, erasureHeadPath, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';

import type { Erasure, ErasureKind } from '../api/src/privacy/retention/erasure-log.js';

/* SEG-13: o arquivo que guarda os apagamentos fora do banco. O que ele refaz numa cópia restaurada está em seg13-apagamentos-reaplicados.integration.test.ts. */
const scope = { tenantId: '11111111-1111-4111-8111-111111111111', companyId: '22222222-2222-4222-8222-222222222222' };
const erasure = (kind: ErasureKind, n: number): Erasure => {
  const entry = { kind, ...scope, subjectId: `33333333-3333-4333-8333-${String(n).padStart(12, '0')}` };
  return { ...entry, digest: erasureDigest(entry), erasedAt: `2026-12-2${n}T12:00:00.000Z` };
};
const [first, second, third] = [erasure('registro', 1), erasure('titular', 2), erasure('conversa', 3)];

describe('registro de apagamentos fora do banco', () => {
  let folder: string;
  let path: string;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'dz23-apagamentos-'));
    path = join(folder, 'apagamentos.jsonl');
    await appendErasureLog(path, await readErasureLog(path), [first, second], new Date('2026-12-22T12:05:00Z'));
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it('acrescenta, lê de volta e só guarda identificadores', async () => {
    const head = await appendErasureLog(path, await readErasureLog(path), [third], new Date('2026-12-23T12:05:00Z'));
    expect(head).toMatchObject({ count: 3, exportedAt: '2026-12-23T12:05:00.000Z' });
    const log = await readErasureLog(path);
    expect(log.entries).toEqual([first, second, third]);
    expect(Object.keys(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]!)).sort()).toEqual(['companyId', 'digest', 'erasedAt', 'hash', 'kind', 'subjectId', 'tenantId']);
  });

  it('sem nada novo, a cabeça ainda diz até quando o registro vai', async () => {
    const head = await appendErasureLog(path, await readErasureLog(path), [], new Date('2026-12-25T00:00:00Z'));
    expect(head).toMatchObject({ count: 2, exportedAt: '2026-12-25T00:00:00.000Z' });
  });

  it.each([
    ['a última linha tirada', async (file: string) => writeFile(file, `${(await readFile(file, 'utf8')).split('\n')[0]}\n`)],
    ['a primeira linha tirada', async (file: string) => writeFile(file, (await readFile(file, 'utf8')).split('\n').slice(1).join('\n'))],
    ['um identificador trocado', async (file: string) => writeFile(file, (await readFile(file, 'utf8')).replace(first.subjectId, third.subjectId))],
    ['a hora de um apagamento trocada', async (file: string) => writeFile(file, (await readFile(file, 'utf8')).replace(first.erasedAt, third.erasedAt))],
    ['uma linha ilegível', async (file: string) => writeFile(file, `x\n${await readFile(file, 'utf8')}`)],
    ['o arquivo esvaziado', (file: string) => writeFile(file, '')],
    ['o arquivo apagado', (file: string) => rm(file)],
    ['a cabeça apagada', (file: string) => rm(erasureHeadPath(file))],
  ])('recusa %s', async (_name, damage) => {
    await damage(path);
    await expect(readErasureLog(path)).rejects.toMatchObject({ code: 'ERASURE_LOG_BROKEN' });
  });

  it('gravação interrompida: linhas inteiras a mais valem, o pedaço no fim sai na próxima exportação', async () => {
    const before = await readFile(erasureHeadPath(path), 'utf8');
    await appendErasureLog(path, await readErasureLog(path), [third], new Date('2026-12-23T12:05:00Z'));
    await writeFile(erasureHeadPath(path), before);
    await writeFile(path, `${await readFile(path, 'utf8')}{"kind":"reg`);
    const log = await readErasureLog(path);
    expect(log.entries).toEqual([first, second, third]);
    await appendErasureLog(path, log, [erasure('arquivo', 4)], new Date('2026-12-24T12:05:00Z'));
    expect((await readErasureLog(path)).entries.map((entry) => entry.kind)).toEqual(['registro', 'titular', 'conversa', 'arquivo']);
  });

  it('o comando pede tudo o que precisa antes de tocar no banco', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    onTestFinished(() => said.mockRestore());
    const run = (...argv: string[]) => runPrivacyErasuresCommand({}, argv);
    for (const argv of [[], ['apagar'], ['exportar'], ['exportar', '--arquivo'], ['reaplicar', '--arquivo', path], ['reaplicar', '--arquivo', path, '--parou-em', '2026-12-25T10:00:00'],
      ['reaplicar', '--arquivo', path, '--parou-em', 'ontem'], ['conferir', '--arquivo', path, '--parou-em', '2026-12-25T10:00:00Z']]) {
      expect(await run(...argv), argv.join(' ')).toBe(1);
      expect(said.mock.lastCall?.[0], argv.join(' ')).toContain('PRIVACY_ERASURES_USAGE');
    }
  });
});
