import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readHomologationReplies, startProductionGates } from '../api/src/fiscal/homologation-replies.js';
import { createReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { proofOf, syntheticKey, syntheticProof, syntheticReply } from './helpers/r27-prova.js';

import type { GateQuestion, OfficialReply } from '../api/src/fiscal/release-gates/index.js';

/* O retorno da autoridade fica numa pasta privada, lida uma vez na partida. Sem ele o servidor sobe e a produção fica fechada. Dados SINTETICOS. */
const BACKEND = fileURLToPath(new URL('..', import.meta.url));
const { producao, retorno } = syntheticProof();
const FILE = { formato: 'dz23-liberacao-fiscal/1', vigoraDesde: '2027-01-01', modelos: ['nfe'], liberacoes: [{ contribuinte: 'simples_guia_unica', modelo: 'nfe', modoPreco: null,
  finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'evidencias/F07/SINTETICO', liberadoEm: '2027-01-12', producao }] };
const ASKED: GateQuestion = { factDate: '2027-01-15', issuedOn: '2027-01-15', taxpayer: 'simples_guia_unica', model: 'nfe', priceMode: null, purpose: 'normal', provider: 'open_notas_br',
  environment: 'producao', conditions: [] };

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'dz23-motor-retornos-')); });
afterEach(() => { vi.doUnmock('../data/liberacao-fiscal/reforma-2027.json'); vi.useRealTimers(); rmSync(folder, { recursive: true, force: true }); });

function start(directory: string | undefined, content: unknown = FILE) {
  const lines: { level: string; payload: Record<string, unknown>; message: string }[] = [];
  const at = (level: string) => (payload: Record<string, unknown>, message: string) => { lines.push({ level, payload, message }); };
  let gates = createReleaseGates(content, '2027-01-15');
  startProductionGates(directory, { info: at('info'), warn: at('warn') }, (replies: readonly OfficialReply[]) => (gates = createReleaseGates(content, '2027-01-15', replies)));
  return { open: gates.check(ASKED).open, homologation: gates.check({ ...ASKED, environment: 'homologacao' }).open, lines, text: JSON.stringify(lines) };
}

describe('retorno da homologação fora do repositório', () => {
  it('com a pasta configurada e o retorno que confere, a produção abre e o log conta a linha, sem nenhum valor', () => {
    // Nome com a chave, como os programas costumam salvar: o nome também não vai para o log.
    writeFileSync(join(folder, `${syntheticKey()}-procNFe.xml`), retorno.text);
    const started = start(folder);
    expect(started.open).toBe(true);
    expect(started.lines).toEqual([{ level: 'info', payload: { event: 'fiscal.producao_conferida', retornos: 1, linhasAbertas: 1, linhasFechadas: 0 }, message: expect.any(String) }]);
  });

  it.each<[string, RegExp, () => string | undefined]>([
    ['sem a pasta configurada', /FISCAL_RETORNOS_HOMOLOGACAO_DIR/u, () => undefined],
    ['com a pasta que não existe', /não foi possível ler a pasta/u, () => join(folder, 'nao-existe')],
    ['com a pasta vazia', /nenhum arquivo \.xml/u, () => folder],
    ['com outro retorno', /resumo/u, () => { writeFileSync(join(folder, 'a.xml'), syntheticReply({ protocol: '135270000000002' })); return folder; }],
    ['com arquivo grande demais', /não pôde ser lido/u, () => { writeFileSync(join(folder, 'a.xml'), retorno.text + ' '.repeat(1_048_576)); return folder; }],
    ['com uma pasta no lugar do arquivo', /não pôde ser lido/u, () => { mkdirSync(join(folder, 'a.xml')); return folder; }],
    ['com a pasta dentro do repositório', /fora do repositório/u, () => {
      mkdirSync(join(folder, '.git')); mkdirSync(join(folder, 'retornos')); writeFileSync(join(folder, 'retornos', 'a.xml'), retorno.text); return join(folder, 'retornos'); }],
  ])('%s o servidor sobe, a produção fica fechada, a homologação continua e o log diz o que falta', (_label, reason, directory) => {
    const started = start(directory());
    expect([started.open, started.homologation]).toEqual([false, true]);
    const warned = started.lines.filter((line) => line.level === 'warn');
    expect(warned).toHaveLength(1);
    expect(warned[0]!.payload).toMatchObject({ event: 'fiscal.producao_fechada', linha: 'liberacoes[0]', modelo: 'nfe', contribuinte: 'simples_guia_unica' });
    expect(warned[0]!.message).toMatch(reason);
  });

  it('nenhum caminho do log mostra chave, CNPJ, protocolo, resumo, nome de arquivo nem a pasta', () => {
    writeFileSync(join(folder, `${syntheticKey()}.xml`), retorno.text);
    writeFileSync(join(folder, 'rejeitada.xml'), syntheticReply({ status: '204' }));
    const rejected = proofOf(syntheticReply({ status: '204' }));
    const texts = [start(folder), start(undefined), start(join(folder, 'nao-existe')), start(folder, { ...FILE, liberacoes: [{ ...FILE.liberacoes[0], producao: rejected.producao }] })].map((item) => item.text);
    for (const text of texts) {
      for (const secret of [syntheticKey(), '11222333000181', '135270000000001', producao.resumo, rejected.producao.resumo, 'rejeitada', folder.split(/[\\/]/u).at(-1)!]) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/\d{9,}|<[a-zA-Z]/u);
    }
  });

  it('lê só .xml, com o resumo dos bytes do arquivo (o mesmo do sha256sum), e sem linha que peça produção só avisa', () => {
    writeFileSync(join(folder, 'b.XML'), retorno.text);
    writeFileSync(join(folder, 'notas.txt'), retorno.text);
    expect(readHomologationReplies(folder)).toEqual({ replies: [retorno], problem: null });
    const started = start(folder, { ...FILE, liberacoes: [] });
    expect(started.lines).toMatchObject([{ level: 'info', payload: { linhasAbertas: 0, linhasFechadas: 0 } }]);
  });

  it('a trava que o programa inteiro usa só abre depois da partida conferir o retorno', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-15T15:00:00Z'), toFake: ['Date'] });
    vi.resetModules();
    vi.doMock('../data/liberacao-fiscal/reforma-2027.json', () => ({ default: FILE }));
    const { productionReleaseGates } = await import('../api/src/fiscal/release-gates/index.js');
    const { startProductionGates: begin } = await import('../api/src/fiscal/homologation-replies.js');
    const log = { info: () => undefined, warn: () => undefined };
    expect(productionReleaseGates.check(ASKED).open).toBe(false);
    begin(undefined, log);
    expect(productionReleaseGates.check(ASKED).open).toBe(false);
    writeFileSync(join(folder, 'a.xml'), retorno.text);
    begin(folder, log);
    expect([productionReleaseGates.check(ASKED).open, productionReleaseGates.unproven]).toEqual([true, []]);
  });
});

describe('partida e instalação', () => {
  const read = (...path: string[]) => readFileSync(join(BACKEND, ...path), 'utf8');

  /** Os arquivos que um programa carrega (importações de valor). */
  function reached(file: string, seen = new Set<string>()): Set<string> {
    if (seen.has(file) || !existsSync(file)) return seen;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(/^(?:import|export)(?!\s+type\b)[^;]*?from '(\.[^']+)'|import\('(\.[^']+)'\)/gmu)) reached(join(dirname(file), (match[1] ?? match[2])!.replace(/\.js$/u, '.ts')), seen);
    return seen;
  }

  it('todo programa que usa a trava confere os retornos na partida', () => {
    const scheduler = join(BACKEND, 'api', 'src', 'scheduler');
    const programs = [join(BACKEND, 'api', 'src', 'main.ts'), ...readdirSync(scheduler).filter((name) => name.endsWith('.main.ts')).map((name) => join(scheduler, name))];
    const gate = join(BACKEND, 'api', 'src', 'fiscal', 'release-gates', 'release-gates.ts');
    const using = programs.filter((file) => reached(file).has(gate));
    expect(using.length).toBeGreaterThanOrEqual(3);
    for (const file of using) expect(readFileSync(file, 'utf8'), file).toMatch(/^startProductionGates\(config\.get\('FISCAL_RETORNOS_HOMOLOGACAO_DIR'\), /mu);
  });

  it('a variável existe, vazia por padrão, nos quatro exemplos e no roteiro de instalação', () => {
    expect(read('api', 'src', 'config', 'env.ts')).toMatch(/^ {2}FISCAL_RETORNOS_HOMOLOGACAO_DIR: optionalNonEmptyString,$/mu);
    for (const name of ['.env.example', '.env.development.example', '.env.staging.example', '.env.production.example']) expect(read(name), name).toMatch(/^FISCAL_RETORNOS_HOMOLOGACAO_DIR=$/mu);
    expect(read('docs', 'coolify.production.md')).toContain('FISCAL_RETORNOS_HOMOLOGACAO_DIR');
    expect(read('docs', 'coolify.production.md')).toContain('docs/operacao/roteiro-producao-fiscal.md');
    const guide = read('..', 'docs', 'operacao', 'roteiro-producao-fiscal.md');
    for (const word of ['sha256sum', 'FISCAL_RETORNOS_HOMOLOGACAO_DIR', 'fiscal.producao_fechada', 'worker:fiscal', 'worker:contratos']) expect(guide).toContain(word);
  });
});
