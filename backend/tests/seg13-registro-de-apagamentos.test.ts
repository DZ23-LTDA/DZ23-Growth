import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { appendErasureLog, erasureDigest, erasureHeadPath, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { admitReplay, exportErasures, logRefusal, storedErasures } from '../api/src/privacy/retention/erasure-replay.js';
import { coversStop, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';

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
    ...[-1, 1.5, '2'].map((count) => [`a cabeça com ${JSON.stringify(count)} linha(s)`, async (file: string) => {
      const head = JSON.parse(await readFile(erasureHeadPath(file), 'utf8')) as object;
      await writeFile(erasureHeadPath(file), JSON.stringify({ ...head, count }));
    }] as const),
    ...[undefined, null, '', 'ontem', 5, '2026-12-25', '2026-12-25T00:00:00', '2026-13-45T00:00:00.000Z'].map((exportedAt) => [`a cabeça com a hora ${JSON.stringify(exportedAt) ?? 'ausente'}`, async (file: string) => {
      const head = JSON.parse(await readFile(erasureHeadPath(file), 'utf8')) as object;
      await writeFile(erasureHeadPath(file), JSON.stringify({ ...head, exportedAt }));
    }] as const),
    ...['', 'este', 5, null, 'A'.repeat(64)].map((origin) => [`a cabeça com a origem ${JSON.stringify(origin)}`, async (file: string) => {
      const head = JSON.parse(await readFile(erasureHeadPath(file), 'utf8')) as object;
      await writeFile(erasureHeadPath(file), JSON.stringify({ ...head, origin }));
    }] as const),
    ['a cabeça sem nada dentro', (file: string) => writeFile(erasureHeadPath(file), 'null')],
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

  describe('de que sistema é o registro', () => {
    const [mine, other] = ['a'.repeat(64), 'b'.repeat(64)];
    /** Um banco que conhece estes apagamentos; guarda o que foi gravado. */
    const bank = (known: Erasure[], replayHash: string | null = null) => {
      const written: unknown[] = [];
      const query = vi.fn(async (text: string, values: unknown[] = []) => {
        if (text.startsWith('UPDATE')) { written.push(values[0] ?? null); return { rows: [] }; }
        if (text.includes('privacy_erasure_origin')) return { rows: [{ origin: mine, replayHash }] };
        return { rows: known.map((entry) => ({ ...entry, erasedAt: new Date(entry.erasedAt) })) };
      });
      return { admin: { query } as never, written };
    };
    const exported = async (entries: Erasure[], origin?: string) => {
      const file = join(folder, `de-${entries.length}-${origin?.[0] ?? 'x'}.jsonl`);
      await appendErasureLog(file, await readErasureLog(file), entries, new Date('2026-12-22T12:05:00Z'), origin);
      return { file, log: await readErasureLog(file) };
    };

    it('sem origem, de outro sistema, vazio ou com menos do que o banco conhece: recusado, e nada é gravado', async () => {
      for (const [entries, origin, says] of [[[first, second], undefined, 'não diz de que sistema'], [[first, second], other, 'outro sistema'], [[], mine, '2 apagamento(s)'], [[first], mine, '1 apagamento(s)']] as const) {
        const { admin, written } = bank([first, second]);
        const { log } = await exported([...entries], origin);
        await expect(admitReplay(admin, log)).resolves.toContain(says);
        expect(written).toEqual([]);
      }
    });

    it('o deste sistema, com tudo o que o banco conhece ou mais, é aceito; repetir continua valendo com o que nasceu ao refazer', async () => {
      const { admin, written } = bank([first]);
      const { log } = await exported([first, second], mine);
      await expect(admitReplay(admin, log)).resolves.toBeNull();
      expect(written).toEqual([log.head!.hash]);
      await expect(logRefusal(bank([first, second, third], log.head!.hash).admin, log)).resolves.toBeNull();
      await expect(logRefusal(bank([first, second, third], 'outro').admin, log)).resolves.toContain('1 apagamento(s)');
    });

    it('a exportação grava a origem e não toca no arquivo de outro sistema', async () => {
      const path = join(folder, 'novo.jsonl');
      const { admin, written } = bank([first]);
      await expect(exportErasures(admin, path)).resolves.toMatchObject({ added: 1, head: { origin: mine } });
      expect(written).toEqual([null]);
      const { file } = await exported([first], other);
      const before = await readFile(file, 'utf8');
      await expect(exportErasures(bank([first, second]).admin, file)).rejects.toMatchObject({ code: 'ERASURE_LOG_OTHER_SYSTEM' });
      expect(await readFile(file, 'utf8')).toBe(before);
    });
  });

  it('só está coberto o que o registro alcança: hora que não dá para ler não cobre nada', () => {
    const stopped = new Date('2026-12-25T10:00:00Z');
    expect(['2026-12-25T10:00:00.000Z', '2026-12-25T10:00:01.000Z', '2026-12-25T09:59:59.999Z', 'ontem', ''].map((at) => coversStop(at, stopped))).toEqual([true, true, false, false, false]);
  });

  it('a conexão não fica com a empresa da última consulta, nem quando a consulta falha', async () => {
    for (const fails of [false, true]) {
      let company = '';
      const admin = { query: vi.fn(async (text: string, values: string[] = []) => {
        if (text.includes('set_config')) company = values[1] ?? '';
        else if (fails) throw new Error('banco fora do ar');
        else expect(company).toBe(scope.companyId);
        return { rows: [] };
      }) };
      const reading = storedErasures(admin as never, [first]);
      await (fails ? expect(reading).rejects.toThrow('banco fora do ar') : expect(reading).resolves.toEqual([]));
      expect(company).toBe('');
    }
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
