import { beforeEach, describe, expect, it, vi } from 'vitest';

import { erasureDigest, isAccessKind } from '../api/src/privacy/retention/erasure-log.js';
import { ADD_PHRASE, recoveryState } from '../api/src/privacy/retention/erasure-replay.js';
import { RESTORED_ACCESS } from '../api/src/privacy/retention/restored-access.js';
import { FIRST_TIME_PHRASE, runPrivacyErasuresCommand } from '../scripts/privacy-erasures.js';
import { validEnv } from './helpers/env.js';

import type { ReplayTools } from '../api/src/privacy/retention/erasure-replay.js';

/*
 * SEG-13: o invariante da recuperação, em todas as sequências de comandos, até cinco ou seis. O comando é o de verdade (`privacy:erasures`); em volta
 * dele há um mundo pequeno: um banco, o arquivo do registro, um relógio e, de cada momento, uma cópia do banco e uma do registro.
 *
 *   1. Liberado (o comando diz, ou o banco) => tudo o que foi apagado até a parada está apagado no banco.
 *   2. De todo estado alcançável há saída: um comando libera o banco, e a rotina volta a exportar. Se algum registro ou o próprio banco sabe de cada
 *      apagamento, há uma saída sem nenhum dado de volta.
 *
 * Quem opera segue o guia: avisa depois de restaurar, só apaga com o banco liberado e diz a hora verdadeira da parada, a da última gravação. As frases de
 * confirmação, ele escreve até quando não devia. Só `--janela-conferida`, a palavra de quem conferiu por fora, fica para a segunda pergunta.
 * PEND-345: um item sim, outro não, o que se apaga é a senha antiga de uma pessoa: a mesma pergunta, com outro caminho.
 * As mesmas regras no Postgres: seg13-apagamentos-reaplicados.integration.test.ts e seg13-senha-e-vinculo-da-copia.integration.test.ts.
 */
const world = vi.hoisted(() => ({ query: async (_text: string, _values?: unknown[]): Promise<unknown> => undefined, files: new Map<string, string>() }));
vi.mock('pg', () => { class Client { connect = async () => undefined; end = async () => undefined; query = (text: string, values?: unknown[]) => world.query(text, values); } return { Client, default: { Client } }; });
vi.mock('../api/src/database/index.js', () => ({ DatabaseService: class { health = async () => ({ status: 'connected' }); shutdown = async () => undefined; } }));
vi.mock('../api/src/config/config.service.js', () => ({ ConfigService: { fromEnv: () => ({}) } }));
vi.mock('node:fs/promises', () => {
  const read = (path: string) => { const text = world.files.get(path); if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return text; };
  const api = {
    readFile: async (path: string) => read(path),
    writeFile: async (path: string, text: string) => { world.files.set(path, text); },
    rename: async (from: string, to: string) => { world.files.set(to, read(from)); world.files.delete(from); },
    truncate: async (path: string, size: number) => { world.files.set(path, Buffer.from(read(path)).subarray(0, size).toString()); },
    open: async (path: string, flags: string) => { if (flags === 'w') world.files.set(path, ''); return { appendFile: async (text: string) => { world.files.set(path, (world.files.get(path) ?? '') + text); }, sync: async () => undefined, close: async () => undefined }; },
  };
  return { ...api, default: api };
});

const LOG = 'registro.jsonl';
const HEAD = `${LOG}.cabeca.json`;
const ITEMS = 7;
const id = (item: number) => `00000000-0000-4000-8000-00000000000${item}`;
const scope = { tenantId: 't', companyId: 'c' };
const kindOf = (subject: string) => (Number(subject.at(-1)) % 2 === 0 ? 'registro' as const : 'senha' as const);
const SINCE = new Date('2026-12-01T00:00:00Z');

interface Row { subjectId: string; erasedAt: string; sequence: number }
interface Bank { deleted: boolean[]; erasures: Row[]; last: number; recovery: string; home: number; replayHash: string | null }
interface Registry { log: string | null; head: string | null }
interface State {
  now: number; bank: Bank; registry: Registry;
  /** Onde o banco está agora: muda a cada cópia restaurada. */
  place: number;
  /** Cópias diferentes que existem, da mais antiga à mais nova. */
  banks: Bank[]; registries: Registry[];
  /** O que já foi apagado, e a hora da última gravação do sistema. */
  erased: number[]; lastWrite: number;
}
interface Options {
  minutes: number;
  /** A cópia volta a outro lugar, como a de `pg_dump`; falso: imagem do disco. */
  noticed: boolean;
  phrases: boolean;
  /**
   * Também: refazer acrescentando o que só o banco sabe, que recusa menos; restaurar só os dados de uma tabela, avisar por engano e promover uma réplica
   * (o banco muda de lugar com tudo).
   */
  others?: boolean;
}

const copy = <T>(value: T): T => structuredClone(value);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function connect(state: State): void {
  const { bank } = state;
  const stateOf = () => (bank.home === state.place ? bank.recovery : 'restaurado');
  const note = (subjectId: string, erasedAt: string) => { if (!bank.erasures.some((row) => row.subjectId === subjectId)) bank.erasures.push({ subjectId, erasedAt, sequence: bank.last += 1 }); };
  world.files = new Map();
  if (state.registry.log !== null) world.files.set(LOG, state.registry.log);
  if (state.registry.head !== null) world.files.set(HEAD, state.registry.head);
  world.query = async (text, values = []) => {
    const rows = (...found: unknown[]) => ({ rows: found, rowCount: found.length });
    if (/^(?:BEGIN|COMMIT|ROLLBACK|SET LOCAL|LOCK TABLE)/u.test(text) || text.includes('set_config')) return rows();
    if (RESTORED_ACCESS.some(({ statement }) => statement === text)) return rows();
    if (text.includes('clock_timestamp')) return rows({ now: new Date(state.now) });
    if (text.startsWith('SELECT dz23_private.privacy_recovery_state()')) return rows({ state: stateOf() });
    if (text.startsWith('SELECT origin')) return rows({ origin: 'a'.repeat(64), replayHash: bank.replayHash, accessSince: SINCE });
    if (text.includes("recovery = 'restaurado'")) { Object.assign(bank, { replayHash: null, recovery: 'restaurado', home: -1 }); return { rows: [], rowCount: 1 }; }
    if (text.includes("recovery = 'conferindo'")) { Object.assign(bank, { replayHash: values[0], recovery: 'conferindo', home: state.place }); return { rows: [], rowCount: 1 }; }
    if (text.includes("recovery = 'liberado'")) {
      const mine = bank.replayHash === values[0] && bank.home === state.place;
      if (mine) bank.recovery = 'liberado';
      return { rows: [], rowCount: mine ? 1 : 0 };
    }
    if (text.includes('SET replay_log_hash = NULL WHERE')) { bank.replayHash = null; return rows(); }
    if (text.includes('setval')) { bank.last = Math.max(bank.last, Number(values[0])); return rows(); }
    if (text.includes('max(sequence)')) return rows({ last: String(Math.max(0, ...bank.erasures.map((row) => row.sequence))) });
    if (text.startsWith('SELECT kind')) return rows(...bank.erasures.map(({ subjectId, erasedAt, sequence }) => ({ sequence: String(sequence), kind: kindOf(subjectId), ...scope, subjectId, digest: erasureDigest({ kind: kindOf(subjectId), ...scope, subjectId }), erasedAt: new Date(erasedAt) })));
    if (text.startsWith('INSERT INTO dz23_private.privacy_erasures')) { (values[3] as string[]).forEach((subject, index) => note(subject, (values[5] as string[])[index]!)); return rows(); }
    if (text.startsWith('UPDATE public.workspace_records')) { bank.deleted[Number(String(values[2]).at(-1))] = true; note(String(values[2]), String(values[3])); return rows(); }
    if (text.includes('FROM public.workspace_records')) return rows(...(values[2] as string[]).filter((subject) => !bank.deleted[Number(subject.at(-1))]).map((subject) => ({ id: subject })));
    // A senha trocada uma vez só por pessoa: a do banco é a antiga enquanto o item não saiu.
    if (text.startsWith('UPDATE public.user_credentials') && text.includes('user_id = $1')) { bank.deleted[Number(String(values[0]).at(-1))] = true; note(String(values[0]), String(values[1])); return rows(); }
    if (text.startsWith('UPDATE public.user_credentials')) {
      const old = bank.deleted.flatMap((gone, item) => (!gone && isAccessKind(kindOf(id(item))) ? [item] : []));
      for (const item of old) { bank.deleted[item] = true; note(id(item), new Date(state.now).toISOString()); }
      return { rows: [], rowCount: old.length };
    }
    if (text.includes('FROM public.user_credentials')) return rows(...(values[0] as string[]).filter((subject) => !bank.deleted[Number(subject.at(-1))]).map((subject) => ({ id: subject })));
    // A prova do e-mail de quem administra não muda o que falta refazer: aqui ninguém administra.
    if (text.startsWith('INSERT INTO public.user_credentials') || text.startsWith('INSERT INTO public.auth_session_audit_events') || text.includes('second_factor_end_grace')) return rows();
    if (text.includes('privacy_erase_jobs')) return rows({ n: 0 });
    throw new Error(`o mundo pequeno não conhece: ${text}`);
  };
}

const serves = async (): Promise<boolean> => await recoveryState({ query: world.query } as never) === 'liberado';
const tools = () => ({ jobs: () => ({}) }) as unknown as ReplayTools;
const env = validEnv({ DATABASE_MIGRATION_URL: 'postgresql://banco/modelo' });
let said: string[] = [];

/** Os comandos possíveis neste ponto. */
function commandsOf(state: State, { phrases, others }: Options): string[] {
  return ['apagar', 'exportar', 'encerrar', ...(phrases ? ['primeira-vez', 'retomar'] : []), ...state.banks.map((_copy, index) => `restaurar ${index}`), ...state.registries.map((_copy, index) => `${others ? 'acrescentar' : 'reaplicar'} ${index}`),
    ...(others ? ['avisar', 'promover', ...state.banks.map((_copy, index) => `parcial ${index}`)] : [])];
}

async function run_(argv: string[]): Promise<void> {
  if (await runPrivacyErasuresCommand(env, argv, tools) !== 0) throw new Error(`${argv[0]}: ${said.at(-1)}`);
}

/** Um comando, a partir de uma cópia do estado. `code`: o do comando de verdade. */
async function step(before: State, command: string, { minutes, noticed }: Options): Promise<{ state: State; code: number | null; released: boolean; open: boolean }> {
  const state = copy(before);
  state.now += minutes * 60_000;
  const [name, index] = command.split(' ');
  let code: number | null = null;
  said = [];
  connect(state);
  if (name === 'apagar') {
    const item = state.bank.deleted.indexOf(false);
    if (await serves() && item >= 0) {
      const at = new Date(state.now).toISOString();
      await (kindOf(id(item)) === 'registro' ? world.query('UPDATE public.workspace_records', [null, null, id(item), at]) : world.query('UPDATE public.user_credentials user_id = $1', [id(item), at]));
      if (!state.erased.includes(item)) state.erased.push(item);
      state.lastWrite = state.now;
    }
  } else if (name === 'promover') {
    state.place += 1;
  } else if (name === 'parcial') {
    // Os dados de uma tabela voltam; o que o banco sabe dos apagamentos, a marca e o estado ficam como estavam.
    state.bank.deleted = copy(state.banks[Number(index)]!.deleted);
    connect(state);
    await run_(['restaurado']);
  } else if (name === 'avisar') {
    await run_(['restaurado']);
  } else if (name === 'restaurar') {
    state.bank = copy(state.banks[Number(index)]!);
    // A imagem do disco volta ao mesmo lugar e com a marca que tinha: o endereço de onde a cópia foi tirada.
    if (noticed) state.place += 1; else state.place = state.bank.home;
    connect(state);
    if (!noticed) await run_(['restaurado']);
  } else {
    if (index !== undefined) { state.registry = copy(state.registries[Number(index)]!); connect(state); }
    const stop = new Date(state.lastWrite).toISOString();
    const lastExport = state.registry.head === null ? 'nunca' : (JSON.parse(state.registry.head) as { exportedAt: string }).exportedAt;
    const flags: Record<string, string[]> = { exportar: ['exportar'], encerrar: ['exportar', '--encerrar'], 'primeira-vez': ['exportar', '--primeira-vez', FIRST_TIME_PHRASE], retomar: ['exportar', '--retomar', FIRST_TIME_PHRASE],
      reaplicar: ['reaplicar', '--parou-em', stop], acrescentar: ['reaplicar', '--parou-em', stop, '--acrescentar', ADD_PHRASE],
      // A hora do encerramento do registro, dita como se fosse a da parada.
      antes: ['reaplicar', '--parou-em', lastExport, '--acrescentar', ADD_PHRASE],
      // O banco que exportou estava no ar naquela hora: a parada não foi antes dela.
      conferida: ['reaplicar', '--parou-em', lastExport > stop && lastExport !== 'nunca' ? lastExport : stop, '--acrescentar', ADD_PHRASE, '--janela-conferida', 'Operadora', '--ultima-exportacao', lastExport] };
    const [action, ...more] = flags[name!]!;
    code = await runPrivacyErasuresCommand(env, [action!, '--arquivo', LOG, ...more], tools);
    if (said.at(-1)!.includes('PRIVACY_ERASURES_FAILED')) throw new Error(`${command}: ${said.at(-1)}`);
  }
  state.registry = { log: world.files.get(LOG) ?? null, head: world.files.get(HEAD) ?? null };
  if (!state.banks.some((other) => same(other, state.bank))) state.banks.push(copy(state.bank));
  if (state.registry.head !== null && !state.registries.some((other) => same(other, state.registry))) state.registries.push(copy(state.registry));
  return { state, code, released: index !== undefined && code === 0 && (JSON.parse(said.at(-1)!) as { liberado: boolean }).liberado, open: await serves() };
}

function start(): State {
  const bank: Bank = { deleted: Array.from({ length: ITEMS }, () => false), erasures: [], last: 0, recovery: 'liberado', home: 0, replayHash: null };
  const now = Date.parse('2026-12-27T12:00:00Z');
  return { now, bank, registry: { log: null, head: null }, place: 0, banks: [copy(bank)], registries: [], erased: [], lastWrite: now };
}
const run = async (commands: readonly string[], options: Options) => {
  let last = { state: start(), code: null as number | null, released: false, open: true };
  for (const command of commands) last = await step(last.state, command, options);
  return last;
};
const missing = (state: State): number[] => state.erased.filter((item) => !state.bank.deleted[item]);

/** Os apagamentos que alguém ainda sabe: o banco, ou este registro. */
const knownTo = (state: State, registry: Registry): boolean => state.erased.every((item) => state.bank.erasures.some((row) => row.subjectId === id(item)) || (registry.log ?? '').includes(id(item)));

/** A segunda pergunta: daqui dá para chegar a um banco liberado que exporta, com tudo refeito quando alguém sabe de tudo? Diz por que não, ou null. */
async function stuck(state: State, options: Options): Promise<string | null> {
  const lost = { log: null, head: null };
  const here = copy(state);
  const complete = [...here.registries].reverse().find((registry) => knownTo(state, registry));
  const known = complete !== undefined || knownTo(state, lost);
  here.registries.push(lost);
  const from = complete ?? (known ? lost : here.registries.at(-2) ?? lost);
  connect(here);
  const freed = await serves() ? null : await step(here, `conferida ${here.registries.indexOf(from)}`, options);
  if (freed && !freed.released) return `não libera: ${said.at(-1)}`;
  if (freed && known && missing(freed.state).length > 0) return 'liberado com dado de volta, e alguém sabia';
  for (const command of ['exportar', 'retomar', 'primeira-vez']) if ((await step(freed?.state ?? here, command, options)).code === 0) return null;
  // Banco em uso com um registro que sabe mais que ele não é um estado do guia; ainda assim, refazer resolve.
  const again = await step(here, `conferida ${here.registries.indexOf(from)}`, options);
  return again.released && (await step(again.state, 'exportar', options)).code === 0 ? null : `liberado e não exporta: ${said.at(-1)}`;
}

/**
 * Todas as sequências, comando a comando. Dois caminhos que chegam ao mesmo estado, na mesma hora, têm os mesmos futuros: seguem juntos, e a conta
 * de quantas sequências cada um representa é exata.
 */
async function every(first: readonly string[], length: number, options: Options): Promise<{ sequences: number; executed: number; released: number; states: number; broken: string[]; dead: string[] }> {
  const result = { sequences: 0, executed: 0, released: 0, states: 0, broken: [] as string[], dead: [] as string[] };
  let level = new Map([['', { state: (await run(first, options)).state, ways: 1, path: [...first] }]]);
  for (let depth = 0; depth < length; depth += 1) {
    const next = new Map<string, { state: State; ways: number; path: string[] }>();
    for (const { state: before, ways, path } of level.values()) {
      result.states += 1;
      const reason = await stuck(before, options);
      if (reason !== null) result.dead.push(`${path.join(' > ')}: ${reason}`);
      for (const command of commandsOf(before, options)) {
        const { state, released, open } = await step(before, command, options);
        const now = [...path, command];
        result.executed += 1;
        result.sequences += ways;
        if (released) result.released += ways;
        if ((released || open) && missing(state).length > 0) result.broken.push(now.join(' > '));
        const key = JSON.stringify(state);
        const known = next.get(key);
        if (known) known.ways += ways; else next.set(key, { state, ways, path: now });
      }
    }
    level = next;
  }
  return result;
}

const NORMAL: Options = { minutes: 10, noticed: true, phrases: true };
/** Uma história contada passo a passo. `bank` e `registry` guardam a cópia do momento e dizem qual é. */
function story(options: Options = NORMAL) {
  let last = { state: start(), code: null as number | null, released: false, open: true };
  const index = (copies: readonly unknown[], now: unknown) => copies.findIndex((other) => same(other, now));
  return {
    go: async (...commands: string[]) => { for (const command of commands) last = await step(last.state, command, options); return { code: last.code, released: last.released, open: last.open, missing: missing(last.state).length }; },
    bank: () => index(last.state.banks, last.state.bank), registry: () => index(last.state.registries, last.state.registry),
    /** Põe na mesa um registro que não é o deste ponto da história. */
    bring: (registry: Registry) => { last.state.registries.push(registry); return last.state.registries.length - 1; },
    current: () => copy(last.state.registry), lastWrite: () => last.state.lastWrite,
    wait: (minutes: number) => { last.state.now += minutes * 60_000; },
  };
}
const REFUSED = { released: false, open: false };
const RELEASED = { code: 0, released: true, open: true, missing: 0 };

describe('SEG-13: só é liberado o banco em que todo apagamento conhecido até a parada está refeito', () => {
  beforeEach(() => { for (const output of ['log', 'error'] as const) vi.spyOn(console, output).mockImplementation((line: unknown) => { said.push(String(line)); }); });

  it.each([
    ['sistema novo, sem registro', [], NORMAL, 6],
    ['sistema com a rotina ligada', ['exportar'], NORMAL, 6],
    ['sistema com um apagamento já exportado', ['exportar', 'apagar', 'exportar'], NORMAL, 6],
    ['rotina que falha: 40 minutos entre um comando e outro', ['exportar'], { ...NORMAL, minutes: 40 }, 6],
    ['imagem do disco', ['exportar', 'apagar', 'exportar'], { ...NORMAL, noticed: false }, 6],
    ['restauração parcial, aviso por engano e réplica promovida', ['exportar', 'apagar'], { ...NORMAL, phrases: false, others: true }, 5],
  ] as const)('todas as sequências de comandos: %s', async (name, first, options, length) => {
    const { sequences, executed, released, states, broken, dead } = await every(first, length, options);
    process.stderr.write(`${name}: ${sequences} sequências, ${executed} comandos executados, ${released} terminam em liberado, ${broken.length} contra o invariante, ${dead.length} de ${states} estados sem saída\n${[...broken.slice(0, 2), ...dead.slice(0, 2)].join('\n')}\n`);
    expect([broken.slice(0, 5), dead.slice(0, 5)]).toEqual([[], []]);
    expect(sequences).toBeGreaterThan(100_000);
    expect(released).toBeGreaterThan(0);
  }, 600_000);

  it('o caminho do guia libera, e o sistema volta a apagar e a exportar, por mais que a recuperação demore', async () => {
    for (const minutes of [0, 300]) {
      const told = story();
      await told.go('exportar', 'apagar', 'exportar');
      const old = told.bank();
      await told.go('apagar', 'encerrar');
      const right = told.registry();
      told.wait(minutes);
      expect(await told.go(`restaurar ${old}`)).toMatchObject({ open: false, missing: 1 });
      expect(await told.go(`reaplicar ${right}`)).toEqual(RELEASED);
      expect(await told.go('exportar', 'apagar', 'encerrar'), String(minutes)).toMatchObject({ code: 0, open: true, missing: 0 });
    }
  });

  it('registro de outro sistema ou vazio, íntegro e em dia: recusado, e o banco continua sem ser liberado', async () => {
    const other = story();
    await other.go('exportar', 'encerrar', 'encerrar', 'encerrar', 'encerrar', 'encerrar', 'encerrar');
    const empty = other.current();
    const foreign = { ...empty, head: empty.head!.replaceAll('a'.repeat(64), 'b'.repeat(64)) };
    // A cópia que não conhece nenhum apagamento só se defende do registro alheio pela identidade.
    const knows = ['exportar', 'apagar', 'exportar'];
    for (const [registry, first, says] of [[foreign, ['exportar'], 'outro sistema'], [foreign, knows, 'outro sistema'], [empty, knows, 'sabe mais que este registro']] as const) {
      const mine = story();
      await mine.go(...first);
      const old = mine.bank();
      await mine.go('apagar', 'encerrar', `restaurar ${old}`);
      mine.wait(60);
      expect(await mine.go(`reaplicar ${mine.bring(registry)}`)).toMatchObject({ code: 2, ...REFUSED });
      expect(said.at(-1)).toContain(says);
    }
  });

  it('hora da parada anterior a um apagamento que o banco conhece: recusada com a hora dele, mesmo juntando os dois; com a verdadeira, segue', async () => {
    const told = story();
    await told.go('exportar', 'apagar', 'encerrar');
    const early = told.registry();
    await told.go('apagar');
    const [old, known] = [told.bank(), new Date(told.lastWrite()).toISOString()];
    await told.go('apagar', `restaurar ${old}`);
    expect(await told.go(`antes ${early}`)).toMatchObject({ code: 2, ...REFUSED });
    expect(said.at(-1)).toContain(known);
    // O que a resposta diz que vai entrar: número, tipo e data, sem o identificador de ninguém.
    expect(await told.go(`reaplicar ${early}`)).toMatchObject({ code: 2, ...REFUSED });
    expect(JSON.parse(said.at(-1)!)).toMatchObject({ soNoBanco: { total: 1, registros: [{ numero: 2, tipo: 'senha', em: known }] } });
    expect(said.at(-1)).not.toContain(id(1));
    expect(await told.go(`acrescentar ${early}`)).toMatchObject({ code: 2, ...REFUSED });
    expect(JSON.parse(said.at(-1)!)).toMatchObject({ estado: 'conferindo', acrescentados: { total: 1, registros: [{ numero: 2, tipo: 'senha', em: known }] } });
    // Com os dois já juntos no arquivo, a hora errada continua recusada.
    expect(await told.go(`antes ${told.registry()}`)).toMatchObject({ code: 2, ...REFUSED });
  });

  it('registro com data no futuro: recusado', async () => {
    const told = story();
    await told.go('exportar');
    const old = told.bank();
    await told.go('encerrar');
    const registry = told.current();
    const head = JSON.parse(registry.head!) as { exportedAt: string };
    await told.go('apagar', 'apagar', `restaurar ${old}`);
    const ahead = told.bring({ ...registry, head: JSON.stringify({ ...head, exportedAt: '2999-01-01T00:00:00.000Z' }) });
    expect(await told.go(`reaplicar ${ahead}`)).toMatchObject({ code: 2, ...REFUSED });
    expect(said.at(-1)).toContain('no futuro');
  });
});
