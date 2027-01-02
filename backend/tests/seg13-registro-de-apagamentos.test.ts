import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { appendErasureLog, erasureDigest, erasureHeadPath, erasureKey, readErasureLog } from '../api/src/privacy/retention/erasure-log.js';
import { ADD_PHRASE, accessGap, addKnownErasures, beginReplay, everyPasswordDoubtful, exportErasures, futureDate, logRefusal, startedAfterStop, stoppedTooEarly, storedErasures, uncoveredReason, undeclaredWindow } from '../api/src/privacy/retention/erasure-replay.js';
import { RESTORED_ACCESS } from '../api/src/privacy/retention/restored-access.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';

import type { Erasure, ErasureKind, ErasureLogHead } from '../api/src/privacy/retention/erasure-log.js';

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
    await appendErasureLog(path, await readErasureLog(path), [first, second], { at: new Date('2026-12-22T12:05:00Z') });
  });
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it('acrescenta, lê de volta e só guarda identificadores', async () => {
    const head = await appendErasureLog(path, await readErasureLog(path), [third], { at: new Date('2026-12-23T12:05:00Z') });
    expect(head).toMatchObject({ count: 3, exportedAt: '2026-12-23T12:05:00.000Z' });
    const log = await readErasureLog(path);
    expect(log.entries).toEqual([first, second, third]);
    expect(Object.keys(JSON.parse((await readFile(path, 'utf8')).split('\n')[0]!)).sort()).toEqual(['companyId', 'digest', 'erasedAt', 'hash', 'kind', 'subjectId', 'tenantId']);
  });

  it('sem nada novo, a cabeça ainda diz até quando o registro vai', async () => {
    const head = await appendErasureLog(path, await readErasureLog(path), [], { at: new Date('2026-12-25T00:00:00Z') });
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
    ...[-1, 1.5, '2', null].map((sequence) => [`a cabeça com o número ${JSON.stringify(sequence)}`, async (file: string) => {
      const head = JSON.parse(await readFile(erasureHeadPath(file), 'utf8')) as object;
      await writeFile(erasureHeadPath(file), JSON.stringify({ ...head, sequence }));
    }] as const),
    ['a cabeça sem nada dentro', (file: string) => writeFile(erasureHeadPath(file), 'null')],
    ['a cabeça apagada', (file: string) => rm(erasureHeadPath(file))],
  ])('recusa %s', async (_name, damage) => {
    await damage(path);
    await expect(readErasureLog(path)).rejects.toMatchObject({ code: 'ERASURE_LOG_BROKEN' });
  });

  it('gravação interrompida: linhas inteiras a mais valem, o pedaço no fim sai na próxima exportação', async () => {
    const before = await readFile(erasureHeadPath(path), 'utf8');
    await appendErasureLog(path, await readErasureLog(path), [third], { at: new Date('2026-12-23T12:05:00Z') });
    await writeFile(erasureHeadPath(path), before);
    await writeFile(path, `${await readFile(path, 'utf8')}{"kind":"reg`);
    const log = await readErasureLog(path);
    expect(log.entries).toEqual([first, second, third]);
    await appendErasureLog(path, log, [erasure('arquivo', 4)], { at: new Date('2026-12-24T12:05:00Z') });
    expect((await readErasureLog(path)).entries.map((entry) => entry.kind)).toEqual(['registro', 'titular', 'conversa', 'arquivo']);
  });

  describe('de que sistema é o registro', () => {
    const [mine, other] = ['a'.repeat(64), 'b'.repeat(64)];
    const stopped = new Date('2026-12-22T12:00:00Z');
    const SINCE = new Date('2026-12-01T00:00:00Z');
    /** Um banco que conhece estes apagamentos; guarda o que foi gravado. */
    const bank = (known: Erasure[], replayHash: string | null = null, now = new Date('2026-12-22T12:05:00Z'), last = known.length, state = 'liberado') => {
      const written: unknown[] = [];
      const suspended: string[] = [];
      const query = vi.fn(async (text: string, values: unknown[] = []) => {
        const access = RESTORED_ACCESS.find(({ statement }) => statement === text);
        if (access) { suspended.push(access.name); return { rows: [], rowCount: 2 }; }
        if (text === 'COMMIT') suspended.push(`gravado com ${written.length}`);
        if (text.startsWith('UPDATE')) { written.push(values[0] ?? null); return { rows: [] }; }
        if (text.includes('setval')) return { rows: [] };
        if (text.startsWith('SELECT dz23_private.privacy_recovery_state()')) return { rows: [{ state }] };
        if (text.includes('clock_timestamp')) return { rows: [{ now }] };
        if (text.includes('max(sequence)')) return { rows: [{ last: String(last) }] };
        if (text.includes('privacy_erasure_origin')) return { rows: [{ origin: mine, replayHash, accessSince: SINCE }] };
        return { rows: known.map((entry, index) => ({ ...entry, sequence: String(index + 1), erasedAt: new Date(entry.erasedAt) })) };
      });
      return { admin: { query } as never, written, suspended };
    };
    const exported = async (entries: Erasure[], origin?: string, sequence?: number) => {
      const file = join(folder, `de-${entries.length}-${origin?.[0] ?? 'x'}.jsonl`);
      await appendErasureLog(file, await readErasureLog(file), entries, { at: new Date('2026-12-22T12:05:00Z'), origin, sequence });
      return { file, log: await readErasureLog(file) };
    };

    it('sem origem, de outro sistema, vazio ou com menos do que o banco conhece: recusado, e nada é gravado', async () => {
      for (const [entries, origin, says] of [[[first, second], undefined, 'não diz de que sistema'], [[first, second], other, 'outro sistema'], [[], mine, 'não tem 2 dos'], [[first], mine, 'não tem 1 dos']] as const) {
        const { admin, written } = bank([first, second]);
        const { log } = await exported([...entries], origin);
        await expect(logRefusal(admin, log)).resolves.toContain(says);
        expect(written).toEqual([]);
      }
    });

    it('o deste sistema, com tudo o que o banco conhece ou mais, é aceito; repetir continua valendo com o que nasceu ao refazer', async () => {
      const { admin, written, suspended } = bank([first]);
      const { log } = await exported([first, second], mine);
      await expect(logRefusal(admin, log)).resolves.toBeNull();
      const names = RESTORED_ACCESS.map(({ name }) => name);
      await expect(beginReplay(admin, log.head!)).resolves.toEqual({ suspended: Object.fromEntries(names.map((name) => [name, 2])), passwords: null, proofs: 0 });
      expect(written).toEqual([log.head!.hash]);
      // O acesso sai na mesma gravação que anota o começo; com a confirmação por escrito de que nada voltou de cópia, ele fica.
      expect(suspended).toEqual([...names, 'gravado com 1']);
      const kept = bank([first]);
      await expect(beginReplay(kept.admin, log.head!, true)).resolves.toBeNull();
      expect(kept.suspended).toEqual(['gravado com 1']);
      await expect(logRefusal(bank([first, second, third], log.head!.hash).admin, log)).resolves.toBeNull();
      await expect(logRefusal(bank([first, second, third], 'outro').admin, log)).resolves.toContain('sabe mais que este registro');
    });

    it('desde quando as trocas de senha são anotadas faz parte do registro e da assinatura; cópia ou registro de antes disso não prova nada', async () => {
      const path = join(folder, 'acesso.jsonl');
      const key = 'k'.repeat(32);
      const since = SINCE.toISOString();
      const { head } = await exportErasures(bank([first]).admin, path, { firstTime: true, key });
      expect(head.accessSince).toBe(since);
      await writeFile(erasureHeadPath(path), JSON.stringify({ ...head, accessSince: '2026-12-02T00:00:00.000Z' }));
      await expect(readErasureLog(path, key)).rejects.toMatchObject({ code: 'ERASURE_LOG_SIGNATURE' });
      await expect(accessGap(bank([first]).admin, head)).resolves.toBeNull();
      for (const accessSince of [undefined, '2026-12-02T00:00:00.000Z']) await expect(accessGap(bank([first]).admin, accessSince === undefined ? {} : { accessSince })).resolves.toContain('antes de o sistema anotar');

      // Encerrado na parada, ou parado há pouco: só as senhas que o registro diz. Parado há mais de uma hora, ou com a hora no futuro: todas.
      const [at, closed] = [new Date('2026-12-22T12:00:00Z'), { ...head, closed: true as const, exportedAt: '2026-12-22T12:00:00.000Z' }];
      const doubt = (changes: Partial<ErasureLogHead>, stop: string) => everyPasswordDoubtful(bank([first]).admin, { ...head, ...changes }, new Date(stop), new Date(Math.max(at.getTime(), Date.parse(stop))));
      await expect(doubt(closed, '2026-12-22T12:00:00Z')).resolves.toBeNull();
      await expect(doubt({ exportedAt: at.toISOString() }, '2026-12-22T12:59:00Z')).resolves.toBeNull();
      await expect(doubt({ exportedAt: at.toISOString() }, '2026-12-22T13:01:00Z')).resolves.toContain('mais de 60 minutos');
      await expect(doubt({ exportedAt: '2999-01-01T00:00:00.000Z' }, '2026-12-22T12:00:00Z')).resolves.toContain('futuro');
    });

    it('a mesma pessoa pode trocar a senha de novo: cada vez é uma linha; o apagamento continua sendo um só', () => {
      const [one, two] = [erasure('senha', 1), { ...erasure('senha', 1), erasedAt: '2026-12-25T12:00:00.000Z' }];
      expect(erasureKey(one)).not.toBe(erasureKey(two));
      expect(erasureKey(first)).toBe(erasureKey({ ...first, erasedAt: '2026-12-25T12:00:00.000Z' }));
    });

    it('a exportação grava a origem e não toca no arquivo de outro sistema', async () => {
      const path = join(folder, 'novo.jsonl');
      const { admin, written } = bank([first]);
      await expect(exportErasures(admin, path, { firstTime: true })).resolves.toMatchObject({ added: 1, head: { origin: mine } });
      expect(written).toEqual([null]);
      const { file } = await exported([first], other);
      const before = await readFile(file, 'utf8');
      await expect(exportErasures(bank([first, second]).admin, file)).rejects.toMatchObject({ code: 'ERASURE_LOG_OTHER_SYSTEM' });
      expect(await readFile(file, 'utf8')).toBe(before);
    });

    it('a exportação grava a hora e o último número do banco, qualquer que seja a hora do servidor; só o encerramento segura os apagamentos novos', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      onTestFinished(() => { vi.useRealTimers(); });
      for (const wrong of ['2026-12-22T15:05:00Z', '2026-12-22T09:05:00Z']) {
        vi.setSystemTime(new Date(wrong));
        const { admin } = bank([first, second], null, new Date('2026-12-22T12:05:00Z'), 7);
        const file = join(folder, `servidor-${wrong.slice(11, 13)}.jsonl`);
        const { head } = await exportErasures(admin, file, { firstTime: true });
        expect(head).toMatchObject({ exportedAt: '2026-12-22T12:05:00.000Z', sequence: 7 });
        expect(head.closed).toBeUndefined();
        expect((admin as { query: ReturnType<typeof vi.fn> }).query.mock.calls.join()).not.toContain('LOCK TABLE');
        await expect(exportErasures(admin, file, { closing: true })).resolves.toMatchObject({ added: 0, head: { closed: true, sequence: 7 } });
        expect((admin as { query: ReturnType<typeof vi.fn> }).query.mock.calls.join()).toMatch(/BEGIN[\s\S]*LOCK TABLE[\s\S]*COMMIT/u);
        // A exportação de sempre, depois, tira o encerramento: o sistema pode ter voltado.
        expect((await exportErasures(admin, file)).head.closed).toBeUndefined();
      }
    });

    it('registro novo num banco que já conhece apagamentos: só com a confirmação de primeira vez; encerrar não começa registro', async () => {
      const file = join(folder, 'comecado.jsonl');
      for (const options of [{}, { closing: true }]) await expect(exportErasures(bank([first]).admin, file, options)).rejects.toMatchObject({ code: 'ERASURE_LOG_NEW' });
      expect((await readErasureLog(file)).head).toBeNull();
      // Banco sem nenhum apagamento: não há o que esconder.
      await expect(exportErasures(bank([]).admin, join(folder, 'zero.jsonl'))).resolves.toMatchObject({ head: { startedAt: '2026-12-22T12:05:00.000Z' } });
      await exportErasures(bank([first]).admin, file, { firstTime: true });
      // As seguintes guardam quando ele foi começado.
      const { head } = await exportErasures(bank([first, second], null, new Date('2026-12-22T12:10:00Z')).admin, file, { closing: true });
      expect(head).toMatchObject({ exportedAt: '2026-12-22T12:10:00.000Z', startedAt: '2026-12-22T12:05:00.000Z', closed: true });
      expect(startedAfterStop(head, new Date('2026-12-22T12:04:59Z'))).toContain('depois da parada');
      expect(startedAfterStop(head, new Date('2026-12-22T12:05:00Z'))).toBeNull();
      expect(startedAfterStop({}, new Date(0))).toBeNull();
    });

    it('banco que não foi liberado não exporta, não encerra, não começa nem retoma registro, e o arquivo fica como estava', async () => {
      const file = join(folder, 'em-recuperacao.jsonl');
      await exportErasures(bank([]).admin, file);
      const before = await readFile(erasureHeadPath(file), 'utf8');
      for (const state of ['restaurado', 'conferindo']) {
        for (const options of [{}, { closing: true }, { firstTime: true }, { resumed: true }]) {
          await expect(exportErasures(bank([], null, undefined, 0, state).admin, file, options)).rejects.toMatchObject({ code: 'ERASURE_RECOVERY_OPEN', message: expect.stringContaining('reaplicar') });
        }
      }
      expect(await readFile(erasureHeadPath(file), 'utf8')).toBe(before);
    });

    it('banco sem algo que o registro já tem não exporta por cima dele, nem dito em uso', async () => {
      const file = join(folder, 'atras.jsonl');
      await exportErasures(bank([first, second]).admin, file, { firstTime: true });
      const before = await readFile(file, 'utf8');
      for (const options of [{}, { closing: true }, { resumed: true }]) await expect(exportErasures(bank([first]).admin, file, options)).rejects.toMatchObject({ code: 'ERASURE_DATABASE_BEHIND' });
      expect(await readFile(file, 'utf8')).toBe(before);
    });

    it('o resumo de uma reaplicação que veio dentro da cópia não vale para o banco restaurado', async () => {
      const { log } = await exported([first], mine, 1);
      await expect(logRefusal(bank([first, second], log.head!.hash, undefined, 2, 'restaurado').admin, log)).resolves.toContain('nº 1');
      await expect(logRefusal(bank([first, second], log.head!.hash, undefined, 2, 'conferindo').admin, log)).resolves.toBeNull();
    });

    it('última exportação há mais de uma hora, ou no futuro: exportar e encerrar recusam e dizem a saída; a frase retoma, e só então encerra', async () => {
      const file = join(folder, 'parado.jsonl');
      await exportErasures(bank([]).admin, file);
      const at = (time: string) => bank([first], null, new Date(time)).admin;
      for (const time of ['2026-12-22T13:05:01Z', '2026-12-22T11:04:59Z']) {
        for (const options of [{}, { closing: true }]) await expect(exportErasures(at(time), file, options)).rejects.toMatchObject({ code: 'ERASURE_LOG_STALE', message: expect.stringMatching(/Procure o mais novo[\s\S]*--retomar/u) });
      }
      await expect(exportErasures(at('2026-12-22T13:05:00Z'), file)).resolves.toMatchObject({ added: 1 });
      await expect(exportErasures(at('2026-12-25T10:00:00Z'), file, { resumed: true })).resolves.toMatchObject({ added: 0 });
      await expect(exportErasures(at('2026-12-25T10:05:00Z'), file, { closing: true })).resolves.toMatchObject({ head: { closed: true } });
      // O registro que acabou de liberar o banco já foi provado, por mais que a recuperação tenha demorado.
      const { head } = await readErasureLog(file);
      await expect(exportErasures(bank([first], head!.hash, new Date('2026-12-26T10:00:00Z')).admin, file)).resolves.toMatchObject({ added: 0 });
    });

    it('a hora em que o registro foi começado faz parte da assinatura', async () => {
      const [file, key] = [join(folder, 'assinado.jsonl'), 'c'.repeat(32)];
      await exportErasures(bank([first]).admin, file, { key, firstTime: true });
      await expect(readErasureLog(file, key)).resolves.toMatchObject({ head: { startedAt: expect.any(String) } });
      const { startedAt: _started, ...head } = JSON.parse(await readFile(erasureHeadPath(file), 'utf8')) as Record<string, unknown>;
      for (const changed of [head, { ...head, startedAt: '2026-01-01T00:00:00.000Z' }]) {
        await writeFile(erasureHeadPath(file), JSON.stringify(changed));
        await expect(readErasureLog(file, key)).rejects.toMatchObject({ code: 'ERASURE_LOG_SIGNATURE' });
      }
    });

    it('começar um registro pede a frase escrita por quem opera, e nunca junto com o encerramento', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onTestFinished(() => { spy.mockRestore(); });
      const file = join(folder, 'frase.jsonl');
      for (const [argv, code] of [[['--retomar', 'sim'], 'PRIVACY_ERASURES_RESUME_NOT_CONFIRMED'], [['--acrescentar', ADD_PHRASE], 'PRIVACY_ERASURES_USAGE'], [['--retomar', FIRST_TIME_PHRASE, '--encerrar'], 'PRIVACY_ERASURES_USAGE'], [['--primeira-vez', 'sim'], 'PRIVACY_ERASURES_FIRST_TIME_NOT_CONFIRMED'], [['--primeira-vez'], 'PRIVACY_ERASURES_USAGE'], [['--primeira-vez', FIRST_TIME_PHRASE, '--encerrar'], 'PRIVACY_ERASURES_USAGE'],
        [['--primeira-vez', 'Este banco esta em uso e nenhuma copia restaurada nele ficou sem refazer'], 'DATABASE_MIGRATION_URL_REQUIRED']] as const) {
        expect(await runPrivacyErasuresCommand({ NODE_ENV: 'test' }, ['exportar', '--arquivo', file, ...argv])).toBe(1);
        expect(spy.mock.lastCall![0]).toContain(code);
      }
      for (const [phrase, code] of [['sim', 'PRIVACY_ERASURES_ADD_NOT_CONFIRMED'], [ADD_PHRASE, 'DATABASE_MIGRATION_URL_REQUIRED']] as const) {
        expect(await runPrivacyErasuresCommand({ NODE_ENV: 'test' }, ['reaplicar', '--arquivo', file, '--parou-em', '2026-12-25T10:00:00Z', '--acrescentar', phrase])).toBe(1);
        expect(spy.mock.lastCall![0]).toContain(code);
      }
    });

    it('o banco sabe mais que o último registro: com a confirmação, o que falta entra nele, sem mexer na hora, no encerramento nem no começo', async () => {
      const file = join(folder, 'ultimo.jsonl');
      const { head: before } = await exportErasures(bank([first]).admin, file, { firstTime: true, key: 'c'.repeat(32) });
      const { admin } = bank([first, second], null, undefined, 7, 'restaurado');
      const log = await readErasureLog(file, 'c'.repeat(32));
      await expect(logRefusal(admin, log)).resolves.toContain(`--acrescentar "${ADD_PHRASE}"`);
      await expect(logRefusal(admin, log, true)).resolves.toBeNull();
      const joined = await addKnownErasures(admin, file, log, new Date(0), 'c'.repeat(32));
      expect(joined.entries).toEqual([first, second]);
      expect(joined.head).toMatchObject({ count: 2, sequence: 7, exportedAt: before.exportedAt, startedAt: before.startedAt });
      expect(joined.head!.closed).toBeUndefined();
      await expect(logRefusal(admin, joined)).resolves.toBeNull();
      // Registro de outro sistema continua recusado, e sem registro nenhum começa um que vale até a parada.
      await expect(logRefusal(admin, { ...log, head: { ...log.head!, origin: other } }, true)).resolves.toContain('outro sistema');
      const none = join(folder, 'nenhum.jsonl');
      await expect(addKnownErasures(admin, none, await readErasureLog(none), stopped)).resolves.toMatchObject({ entries: [first, second], head: { startedAt: stopped.toISOString(), exportedAt: stopped.toISOString() } });
    });

    it('hora da parada: não pode ser antes de nada que o registro ou o banco conheça; o que esta recuperação apagou e data no futuro não contam', async () => {
      const { log } = await exported([first], mine, 1);
      const at = (day: number) => new Date(`2026-12-2${day}T12:00:00.000Z`);
      const none = { entries: [], head: null };
      for (const [admin, from, stop, says] of [[bank([first, second]).admin, log, 1, second.erasedAt], [bank([]).admin, log, 0, first.erasedAt], [bank([first]).admin, none, 0, first.erasedAt]] as const) {
        await expect(stoppedTooEarly(admin, from, at(stop), at(9))).resolves.toContain(says);
      }
      await expect(stoppedTooEarly(bank([first, second]).admin, log, at(2), at(9))).resolves.toBeNull();
      await expect(stoppedTooEarly(bank([first, second], log.head!.hash, undefined, 2, 'conferindo').admin, log, at(1), at(9))).resolves.toBeNull();
      await expect(stoppedTooEarly(bank([first, third]).admin, log, at(1), at(2))).resolves.toBeNull();
      // Refeito com outro registro antes: a linha do banco tem a hora de agora; a do registro é a verdadeira.
      await expect(stoppedTooEarly(bank([{ ...first, erasedAt: third.erasedAt }], 'outro').admin, log, at(1), at(9))).resolves.toBeNull();
    });

    it('registro que tem tudo, com a numeração do banco à frente: a recusa diz o número, e não que falta algo', async () => {
      const { log } = await exported([first, second], mine, 2);
      await expect(logRefusal(bank([first, second], null, undefined, 3).admin, log)).resolves.toMatch(/já está no nº 3[\s\S]*começou a ser refeito com outro/u);
    });

    it('banco com apagamento de número maior que o do registro é mais novo que ele: recusado', async () => {
      const { log } = await exported([first, second], mine, 2);
      await expect(logRefusal(bank([first, second], null, undefined, 3).admin, log)).resolves.toContain('nº 2');
      await expect(logRefusal(bank([first, second], null, undefined, 2).admin, log)).resolves.toBeNull();
    });
  });

  describe('até onde o registro vai', () => {
    const stopped = new Date('2026-12-25T10:00:00Z');
    const now = new Date('2026-12-25T10:30:00Z');
    const head = (more: Partial<ErasureLogHead>): ErasureLogHead => ({ count: 2, hash: 'c'.repeat(64), sequence: 2, closed: true, exportedAt: '2026-12-25T10:01:00.000Z', ...more });

    it('cobre a parada só o registro encerrado com o sistema parado e com a sequência; a data confere se é o encerramento desta parada', () => {
      expect(uncoveredReason(head({}), stopped, now)).toBeNull();
      expect(uncoveredReason(head({ closed: undefined }), stopped, now)).toContain('não foi encerrado');
      expect(uncoveredReason(head({ sequence: undefined }), stopped, now)).toContain('não foi encerrado');
      expect(uncoveredReason(head({ exportedAt: '2026-12-25T09:59:59.999Z' }), stopped, now)).toContain('antes da parada');
      expect(uncoveredReason(head({ exportedAt: 'ontem' }), stopped, now)).not.toBeNull();
    });

    it('relógio três horas adiantado não cobre nada, nem três horas depois; atrasado, também não', () => {
      const ahead = { exportedAt: '2026-12-25T12:55:00.000Z' };
      expect(uncoveredReason(head(ahead), stopped, now)).toMatch(/mais de 5 minutos no futuro/u);
      // Passadas as três horas a data deixa de estar no futuro: sem o encerramento ela continua sem provar nada.
      expect(uncoveredReason(head({ ...ahead, closed: undefined }), stopped, new Date('2026-12-25T14:00:00Z'))).toContain('não foi encerrado');
      expect(uncoveredReason(head({ exportedAt: '2026-12-25T07:01:00.000Z' }), stopped, now)).toContain('antes da parada');
    });

    it('registro que parou mais de uma hora antes da parada pede a hora dele por escrito, também com a janela conferida', () => {
      const old = { exportedAt: '2026-12-25T08:59:59.000Z' };
      expect(undeclaredWindow({ exportedAt: '2026-12-25T09:00:00.000Z' }, stopped, undefined)).toBeNull();
      for (const said of [undefined, '2026-12-25T10:00:00.000Z']) expect(undeclaredWindow(old, stopped, said)).toContain('--ultima-exportacao "2026-12-25T08:59:59.000Z"');
      expect(undeclaredWindow(old, stopped, old.exportedAt)).toBeNull();
    });

    it('a tolerância é de cinco minutos', () => {
      expect(futureDate({ exportedAt: '2026-12-25T10:35:00.000Z' }, now)).toBeNull();
      expect(futureDate({ exportedAt: '2026-12-25T10:35:00.001Z' }, now)).toContain('2026-12-25T10:30:00.000Z');
      expect(futureDate({ exportedAt: 'ontem' }, now)).not.toBeNull();
    });
  });

  describe('assinatura', () => {
    const key = 'chave-de-teste-com-mais-de-trinta-e-dois';
    const headOf = async () => JSON.parse(await readFile(erasureHeadPath(path), 'utf8')) as ErasureLogHead;

    beforeEach(async () => {
      await rm(path);
      await rm(erasureHeadPath(path));
      await appendErasureLog(path, await readErasureLog(path, key), [first, second], { at: new Date('2026-12-22T12:05:00Z'), sequence: 2 }, key);
    });

    it('o registro assinado é lido com a chave; ela não está em nenhum dos arquivos', async () => {
      expect((await readErasureLog(path, key)).entries).toEqual([first, second]);
      expect(await readFile(path, 'utf8') + await readFile(erasureHeadPath(path), 'utf8')).not.toContain(key);
    });

    it('linha a menos com a cabeça refeita, cabeça mudada, sem assinatura, com outra chave ou sem a chave: recusado', async () => {
      const [lines, signed] = [await readFile(path, 'utf8'), await headOf()];
      const refused = async (name: string, head: object, with_: string | undefined = key) => {
        await writeFile(erasureHeadPath(path), JSON.stringify(head));
        await expect(readErasureLog(path, with_), name).rejects.toMatchObject({ code: 'ERASURE_LOG_SIGNATURE' });
      };
      await refused('hora', { ...signed, exportedAt: '2026-12-23T12:05:00.000Z' });
      await refused('sequência', { ...signed, sequence: 3 });
      await refused('encerramento', { ...signed, closed: true });
      await refused('origem', { ...signed, origin: 'a'.repeat(64) });
      await refused('sem assinatura', { ...signed, signature: undefined });
      await refused('outra chave', signed, `${key}-outra`);
      await writeFile(erasureHeadPath(path), JSON.stringify(signed));
      await expect(readErasureLog(path)).rejects.toMatchObject({ code: 'ERASURE_LOG_SIGNATURE' });
      const only = join(folder, 'uma-linha.jsonl');
      await appendErasureLog(only, await readErasureLog(only), [first], { at: new Date('2026-12-22T12:05:00Z'), sequence: 2 });
      await writeFile(path, await readFile(only, 'utf8'));
      const rebuilt = JSON.parse(await readFile(erasureHeadPath(only), 'utf8')) as object;
      await refused('linha a menos', rebuilt);
      await refused('linha a menos com a assinatura antiga', { ...rebuilt, signature: signed.signature });
      await writeFile(path, lines);
    });

    it('em produção o comando não roda sem a chave, com chave curta ou com a de exemplo', async () => {
      const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      onTestFinished(() => said.mockRestore());
      for (const PRIVACY_ERASURE_LOG_KEY of [undefined, '', 'curta', 'placeholder-chave-do-registro-de-apagamentos']) {
        for (const action of [['exportar'], ['conferir'], ['reaplicar', '--parou-em', '2026-12-25T10:00:00Z']]) {
          expect(await runPrivacyErasuresCommand({ NODE_ENV: 'production', PRIVACY_ERASURE_LOG_KEY }, [action[0]!, '--arquivo', path, ...action.slice(1)])).toBe(1);
          expect(said.mock.lastCall?.[0]).toContain('PRIVACY_ERASURE_LOG_KEY_REQUIRED');
        }
      }
      expect(await runPrivacyErasuresCommand({ NODE_ENV: 'production', PRIVACY_ERASURE_LOG_KEY: key }, ['exportar', '--arquivo', path])).toBe(1);
      expect(said.mock.lastCall?.[0]).toContain('DATABASE_MIGRATION_URL_REQUIRED');
    });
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
    for (const argv of [[], ['apagar'], ['exportar'], ['exportar', '--arquivo'], ['conferir', '--arquivo', path, '--encerrar'], ['reaplicar', '--arquivo', path], ['reaplicar', '--arquivo', path, '--parou-em', '2026-12-25T10:00:00'],
      ['reaplicar', '--arquivo', path, '--parou-em', 'ontem'], ['reaplicar', '--arquivo', path, '--parou-em', '2026-12-25T10:00:00Z', '--ultima-exportacao', '2026-12-25T10:00:00Z'], ['restaurado', '--arquivo', path], ['conferir', '--arquivo', path, '--parou-em', '2026-12-25T10:00:00Z']]) {
      expect(await run(...argv), argv.join(' ')).toBe(1);
      expect(said.mock.lastCall?.[0], argv.join(' ')).toContain('PRIVACY_ERASURES_USAGE');
    }
  });
});
