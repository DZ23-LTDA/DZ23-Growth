import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { FISCAL_MODEL_INFO } from '../shared/src/fiscal-document-models.js';
import { FISCAL_PURPOSES } from '../api/src/fiscal/issuance/fiscal-document.types.js';
import { CRT_VALUES, FISCAL_PROVIDER_MODELS, IBS_CBS_REGIMES, TAX_REGIMES } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import { DOCUMENT_KINDS, FISCAL_PROVIDER_IDS } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import {
  FiscalReleaseBlockedError,
  GATE_CONDITIONS,
  GATE_PRICE_MODES,
  GATE_TAXPAYERS,
  createReleaseGates,
  gateConditionsOf,
  gateFactDateOf,
  gateTaxpayerOf,
  gateTaxpayerOfCalculation,
  productionReleaseGates,
  releaseGate,
} from '../api/src/fiscal/release-gates/index.js';

import type { GateAnswer, GateQuestion } from '../api/src/fiscal/release-gates/index.js';

/*
 * R27-A1 (R-27-01, R-27-05; REQ-R27-004 e 005): o arquivo de liberação e as respostas da trava, sem serviço e sem banco. O arquivo
 * entregue não libera nada. Para provar que uma linha abre só o que diz, os testes usam um arquivo EM MEMÓRIA. Dados SINTETICOS.
 */
const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = join(BACKEND, 'data', 'liberacao-fiscal', 'reforma-2027.json');
const delivered = () => JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, unknown> & { vigoraDesde: string; modelos: string[]; liberacoes: unknown[] };

const LINE = {
  contribuinte: 'simples_guia_unica', modelo: 'nfe', modoPreco: null as string | null, finalidades: ['normal'], emissores: ['open_notas_br'],
  evidencia: 'evidencias/R27/SINTETICO', liberadoEm: '2026-12-30',
};
const withLines = (...lines: unknown[]) => createReleaseGates({ ...delivered(), liberacoes: lines });
const question = (overrides: Partial<GateQuestion> = {}): GateQuestion => ({
  factDate: '2027-01-01', taxpayer: 'simples_guia_unica', model: 'nfe', priceMode: null, purpose: 'normal', provider: 'open_notas_br', conditions: [], ...overrides,
});
type Closed = Extract<GateAnswer, { open: false }>;
function closed(answer: GateAnswer): Closed {
  if (answer.open) throw new Error('a trava abriu: era para estar fechada');
  return answer;
}

/** Toda combinação que existe hoje: contribuinte (e o não reconhecido) × modelo × modo × finalidade × emissor. */
function* everyCombination(factDate: string): Generator<GateQuestion> {
  for (const taxpayer of [...GATE_TAXPAYERS, null]) {
    for (const model of DOCUMENT_KINDS) {
      for (const priceMode of [...GATE_PRICE_MODES, null]) {
        for (const purpose of FISCAL_PURPOSES) {
          for (const provider of FISCAL_PROVIDER_IDS) yield { factDate, taxpayer, model, priceMode, purpose, provider, conditions: [] };
        }
      }
    }
  }
}
const COMBINATIONS = 8 * 11 * 3 * 4 * 2;

describe('R27-A1: o arquivo entregue', () => {
  it('vale desde 01/01/2027 e não libera nada', () => {
    expect(delivered().vigoraDesde).toBe('2027-01-01');
    expect(delivered().liberacoes).toEqual([]);
    expect(productionReleaseGates).toMatchObject({ startsOn: '2027-01-01', releases: [] });
  });

  it('lista todo modelo com motor: modelo novo no DZ23 reprova aqui até alguém decidir a trava dele', () => {
    expect([...delivered().modelos].sort()).toEqual([...DOCUMENT_KINDS].sort());
    expect([...FISCAL_PROVIDER_MODELS].sort()).toEqual([...DOCUMENT_KINDS].sort());
    expect(Object.entries(FISCAL_MODEL_INFO).filter(([, info]) => info.proof !== 'sem_motor').map(([model]) => model).sort()).toEqual([...DOCUMENT_KINDS].sort());
  });

  it('a pasta só tem este arquivo (nenhuma cópia "aberta" ao lado)', () => {
    expect(readdirSync(dirname(FILE))).toEqual(['reforma-2027.json']);
  });
});

describe('R27-A1: matriz inteira', () => {
  it.each(['2026-01-01', '2026-12-10', '2026-12-31'])('fato de %s: tudo aberto', (factDate) => {
    const answers = [...everyCombination(factDate)].map(releaseGate);
    expect(answers).toHaveLength(COMBINATIONS);
    expect(answers.filter((answer) => !answer.open)).toEqual([]);
  });

  it.each(['2027-01-01', '2027-04-27', '2028-01-01', '2033-06-30'])('fato de %s: tudo fechado, com motivo e próxima ação', (factDate) => {
    const answers = [...everyCombination(factDate)].map(releaseGate);
    expect(answers).toHaveLength(COMBINATIONS);
    expect(answers.filter((answer) => answer.open)).toEqual([]);
    expect(answers.map(closed).filter((answer) => answer.message.length < 40 || answer.nextStep.length < 40)).toEqual([]);
    expect(new Set(answers.map((answer) => closed(answer).gateId)).size).toBe(COMBINATIONS);
  });

  it('a recusa cedo também fecha tudo em 2027 e nada em 2026', () => {
    for (const { model, purpose, taxpayer } of everyCombination('2027-01-01')) {
      expect(productionReleaseGates.screen({ factDate: '2027-01-01', model, purpose }).open).toBe(false);
      expect(productionReleaseGates.screen({ factDate: '2027-01-01', model, purpose, taxpayer }).open).toBe(false);
      expect(productionReleaseGates.screen({ factDate: '2026-12-31', model, purpose }).open).toBe(true);
    }
  });

  it('valor desconhecido e data fora do formato: fechado', () => {
    const gates = withLines(LINE);
    for (const odd of [{ model: 'bpe' }, { purpose: 'remessa' }, { provider: 'outro' }, { taxpayer: 'cooperativa' }, { taxpayer: null }]) {
      expect(gates.check(question(odd as unknown as Partial<GateQuestion>)).open, JSON.stringify(odd)).toBe(false);
    }
    for (const factDate of ['', '2026', '31/12/2026', '2026-12-32', '2026-02-30', '2026-12-31T23:30:00Z', ' 2026-12-31', undefined, null, 20261231]) {
      const asked = question({ factDate: factDate as string });
      expect(gates.check(asked).open, String(factDate)).toBe(false);
      expect(gates.screen(asked).open, String(factDate)).toBe(false);
    }
  });
});

describe('R27-A1: uma linha abre só o que ela diz', () => {
  it('Simples na guia única, NF-e, normal, open_notas_br: uma combinação de fato', () => {
    const gates = withLines(LINE);
    const open = [...everyCombination('2027-01-04')].filter((asked) => gates.check(asked).open);
    // O modo de preço não muda a nota da guia única: as três formas de perguntar respondem igual.
    expect(open.map(({ taxpayer, model, purpose, provider }) => [taxpayer, model, purpose, provider])).toEqual(Array(3).fill(['simples_guia_unica', 'nfe', 'normal', 'open_notas_br']));
  });

  it('Lucro Real "inclui" não abre "sem" nem o modo não informado', () => {
    const gates = withLines({ ...LINE, contribuinte: 'lucro_real', modoPreco: 'inclui' });
    const ask = (priceMode: GateQuestion['priceMode']) => gates.check(question({ taxpayer: 'lucro_real', priceMode })).open;
    expect([ask('inclui'), ask('sem'), ask(null)]).toEqual([true, false, false]);
  });

  it('condição que trava mesmo com a combinação liberada, salvo se a linha aceitar', () => {
    for (const condition of GATE_CONDITIONS) {
      const answer = closed(withLines(LINE).check(question({ conditions: [condition] })));
      expect(answer.gateId.endsWith(`:${condition}`)).toBe(true);
      expect(withLines({ ...LINE, condicoesAceitas: [condition] }).check(question({ conditions: [condition] })).open).toBe(true);
      const others = GATE_CONDITIONS.filter((item) => item !== condition);
      expect(withLines({ ...LINE, condicoesAceitas: others }).check(question({ conditions: [condition] })).open).toBe(false);
    }
  });

  it('a recusa cedo só passa adiante o que ainda pode abrir', () => {
    const gates = withLines(LINE);
    expect(gates.screen({ factDate: '2027-01-04', model: 'nfe', purpose: 'normal' }).open).toBe(true);
    expect(gates.screen({ factDate: '2027-01-04', model: 'nfe', purpose: 'normal', taxpayer: 'lucro_real' }).open).toBe(false);
    expect(gates.screen({ factDate: '2027-01-04', model: 'nfe', purpose: 'normal', taxpayer: null }).open).toBe(false);
    expect(gates.screen({ factDate: '2027-01-04', model: 'nfce', purpose: 'normal' }).open).toBe(false);
  });
});

describe('R27-A1: carga do arquivo', () => {
  it.each([
    ['sem prova', { ...LINE, evidencia: '  ' }, 'evidencia'],
    ['sem o campo da prova', { ...LINE, evidencia: undefined }, 'evidencia'],
    ['sem data da liberação', { ...LINE, liberadoEm: undefined }, 'liberadoEm'],
    ['data da liberação errada', { ...LINE, liberadoEm: '30/12/2026' }, 'liberadoEm'],
    ['contribuinte desconhecido', { ...LINE, contribuinte: 'todos' }, 'contribuinte'],
    ['modelo desconhecido', { ...LINE, modelo: '*' }, 'modelo'],
    ['modo de preço no Simples da guia única', { ...LINE, modoPreco: 'inclui' }, 'modoPreco'],
    ['Lucro Real sem modo de preço', { ...LINE, contribuinte: 'lucro_real' }, 'modoPreco'],
    ['finalidade vazia', { ...LINE, finalidades: [] }, 'finalidades'],
    ['finalidade desconhecida', { ...LINE, finalidades: ['qualquer'] }, 'finalidades'],
    ['emissor desconhecido', { ...LINE, emissores: ['*'] }, 'emissores'],
    ['condição desconhecida', { ...LINE, condicoesAceitas: ['todas'] }, 'condicoesAceitas'],
    ['campo a mais', { ...LINE, abrirTudo: true }, 'abrirTudo'],
    ['não é objeto', 'aberto', 'objeto'],
  ])('linha %s derruba a carga', (_label, line, problem) => {
    expect(() => withLines(line)).toThrow(new RegExp(problem, 'u'));
  });

  it('duas linhas para a mesma combinação, formato, data de início e modelos inválidos derrubam a carga', () => {
    expect(() => withLines(LINE, { ...LINE, emissores: ['focus_nfe'] })).toThrow(/duas linhas/u);
    for (const change of [{ formato: 'outro/1' }, { vigoraDesde: '2027' }, { vigoraDesde: undefined }, { modelos: [] }, { modelos: ['nfe', 'nfe'] }, { liberacoes: undefined }]) {
      expect(() => createReleaseGates({ ...delivered(), ...change }), JSON.stringify(change)).toThrow(/Arquivo de liberação fiscal inválido/u);
    }
    for (const content of [null, undefined, [], 'x']) expect(() => createReleaseGates(content)).toThrow(/Arquivo de liberação fiscal inválido/u);
  });

  it('ninguém muda a trava carregada em tempo de execução', () => {
    expect(() => (productionReleaseGates.releases as unknown as unknown[]).push(LINE)).toThrow(TypeError);
    expect(() => { (productionReleaseGates as { startsOn: string }).startsOn = '2099-01-01'; }).toThrow(TypeError);
    expect(() => { (productionReleaseGates as { check: unknown }).check = () => ({ open: true }); }).toThrow(TypeError);
  });
});

describe('R27-A1: nada fora do arquivo abre', () => {
  const before = { ...process.env };
  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
    Object.assign(process.env, before);
  });

  it('variável de ambiente não altera o resultado, nem com o módulo carregado de novo', async () => {
    for (const name of ['FISCAL_RELEASE_GATES', 'FISCAL_RELEASE_BLOCKED', 'LIBERACAO_FISCAL', 'REFORMA_2027', 'REFORMA_2027_LIBERADA', 'RELEASE_GATES_FILE', 'FISCAL_2027_ENABLED']) {
      for (const value of ['true', '1', 'aberto', JSON.stringify({ ...delivered(), liberacoes: [LINE] })]) process.env[name] = value;
    }
    process.env.NODE_ENV = 'development';
    const { vi } = await import('vitest');
    vi.resetModules();
    const again = await import('../api/src/fiscal/release-gates/index.js');
    expect([...everyCombination('2027-01-01')].filter((asked) => again.releaseGate(asked).open)).toEqual([]);
  });

  it('o módulo da trava não lê ambiente, disco, banco, rede nem relógio', () => {
    const directory = join(BACKEND, 'api', 'src', 'fiscal', 'release-gates');
    for (const name of readdirSync(directory)) {
      const code = readFileSync(join(directory, name), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '');
      expect(code.match(/process\.|\benv\b|node:|readFile|fetch\(|Date\.now|new Date\(\)|\bsql`|database|repository|config/giu), name).toBeNull();
      const imports = [...code.matchAll(/from '([^']+)'/gu)].map((match) => match[1]!);
      expect(imports.filter((path) => !/^(?:\.\/release-gates|\.\.\/(?:issuance\/fiscal-document\.types|providers\/fiscal-provider\.port|profile\/fiscal-profile\.types|tax-rules\/tax-rule\.model)|(?:\.\.\/){4}(?:data\/liberacao-fiscal\/reforma-2027\.json|shared\/src\/fiscal-document-models))/u.test(path)), name).toEqual([]);
      expect(code, 'data de início só no arquivo').not.toMatch(/['"`]20\d\d-/u);
    }
  });
});

describe('R27-A1: contribuinte pelo perfil fiscal', () => {
  it('só as combinações coerentes de regime, CRT e opção viram contribuinte', () => {
    const known: Record<string, string> = {};
    for (const regime of TAX_REGIMES) {
      for (const crt of CRT_VALUES) {
        for (const ibsCbsRegime of IBS_CBS_REGIMES) {
          const taxpayer = gateTaxpayerOf({ regime, crt, ibsCbsRegime });
          if (taxpayer !== null) known[`${regime} CRT ${crt} ${ibsCbsRegime}`] = taxpayer;
        }
      }
    }
    expect(known).toEqual({
      'simples_nacional CRT 1 simples': 'simples_guia_unica',
      'simples_nacional CRT 1 simples_hibrido': 'simples_por_fora',
      'simples_excesso_sublimite CRT 2 simples': 'simples_excesso_sublimite',
      'mei CRT 4 simples': 'mei',
      'lucro_presumido CRT 3 regular': 'lucro_presumido',
      'lucro_real CRT 3 regular': 'lucro_real',
      'imune_isenta CRT 3 regular': 'imune_isenta',
    });
  });

  it('lê o perfil do insumo do cálculo; sem perfil (MDF-e, DC-e) não reconhece ninguém', () => {
    const profile = { regime: 'mei', crt: '4', ibsCbsRegime: 'simples' };
    expect(gateTaxpayerOfCalculation({ emitter: { profile } })).toBe('mei');
    expect(gateTaxpayerOfCalculation({ establishment: { profile } })).toBe('mei');
    for (const input of [{}, null, 'x', [], { emitter: {} }, { emitter: { profile: {} } }, { model: 'mdfe' }]) expect(gateTaxpayerOfCalculation(input)).toBeNull();
  });
});

describe('R27-A1: data e condições da operação', () => {
  it('devolução e complementar olham a nota original; o resto, a data do fato', () => {
    const payload = { fiscal: { originalFactDate: '2026-12-10' } };
    for (const kind of ['devolucao', 'complementar'] as const) {
      expect(gateFactDateOf({ kind, factDate: '2027-01-15', payload })).toBe('2026-12-10');
      expect(gateFactDateOf({ kind, factDate: '2027-01-15', payload: {} }), 'sem a original, vale a data de hoje: travado').toBe('2027-01-15');
      expect(gateFactDateOf({ kind, factDate: '2027-01-15', payload: { fiscal: { originalFactDate: 'antes' } } })).toBe('2027-01-15');
    }
    for (const kind of ['venda', 'contrato_ciclo', 'pdv', 'manual', 'prestacao_transporte', 'manifesto', 'declaracao_conteudo'] as const) {
      expect(gateFactDateOf({ kind, factDate: '2027-01-15', payload })).toBe('2027-01-15');
    }
  });

  it('IPI, ICMS-ST e Imposto Seletivo cobrados viram condição; informativos e zerados não', () => {
    const origin = { kind: 'venda' as const, payload: {} };
    const result = (...taxes: unknown[]) => ({ items: [{ taxes: [{ taxKind: 'icms', amountCents: 100, informative: false }] }, { taxes }] });
    const of = (...taxes: unknown[]) => gateConditionsOf(origin, result(...taxes), '2027-01-01');
    expect(of({ taxKind: 'ipi', amountCents: 1, informative: false })).toEqual(['ipi_ou_st_por_fora']);
    expect(of({ taxKind: 'icms_st', amountCents: 1, informative: false })).toEqual(['ipi_ou_st_por_fora']);
    expect(of({ taxKind: 'is', amountCents: 1, informative: false })).toEqual(['imposto_seletivo']);
    expect(of({ taxKind: 'ipi', amountCents: 0, informative: false }, { taxKind: 'is', amountCents: 5, informative: true })).toEqual([]);
    expect(gateConditionsOf(origin, undefined, '2027-01-01')).toEqual([]);
  });

  it('contrato: parcela que vence antes da virada, com o período depois', () => {
    const cycle = (dueDate: string) => gateConditionsOf({ kind: 'contrato_ciclo', payload: { origin: { installments: [{ dueDate: '2027-02-10' }, { dueDate }] } } }, {}, '2027-01-01');
    expect(cycle('2026-12-31')).toEqual(['contrato_atravessa_virada']);
    expect(cycle('2027-01-01')).toEqual([]);
    expect(gateConditionsOf({ kind: 'venda', payload: { origin: { installments: [{ dueDate: '2026-12-31' }] } } }, {}, '2027-01-01')).toEqual([]);
  });
});

describe('R27-A1: o texto que a pessoa lê', () => {
  it('diz o que travou, por quê e o que fazer, sem código nem sigla solta', () => {
    const answer = closed(releaseGate(question({ factDate: '2027-01-04', taxpayer: 'lucro_real', priceMode: 'inclui' })));
    expect(answer.message).toBe('Este documento (NF-e) não vai sair pelo DZ23: a data da operação é 04/01/2027, e a emissão com os impostos novos (CBS e IBS), que valem desde '
      + '01/01/2027, ainda não foi liberada para empresa do Lucro Real. Nada foi enviado e nenhum número foi usado.');
    expect(answer.nextStep).toBe('Emita por outro sistema autorizado e avise o seu contador. Documentos com data até 31/12/2026 continuam saindo por aqui.');
  });

  it('na devolução, fala da nota original; o erro da API junta o motivo e a próxima ação', () => {
    const asked = question({ purpose: 'devolucao', factDate: '2027-01-04' });
    const answer = closed(releaseGate(asked));
    expect(answer.message).toContain('a data da nota original é 04/01/2027');
    const error = new FiscalReleaseBlockedError(answer, asked);
    expect(error).toMatchObject({ code: 'FISCAL_RELEASE_BLOCKED', statusCode: 409, expose: true, details: { gateId: answer.gateId, nextStep: answer.nextStep, model: 'nfe' } });
    expect(error.message).toBe(`${answer.message} ${answer.nextStep}`);
  });

  it('nenhuma mensagem mostra nome interno, valor vazio ou data no formato do banco', () => {
    const all = [...everyCombination('2027-01-04')].flatMap((asked) => [asked, ...GATE_CONDITIONS.map((condition) => ({ ...asked, conditions: [condition] }))]);
    const gates = withLines(LINE);
    for (const asked of all) {
      const answer = gates.check(asked);
      if (!answer.open) expect(`${answer.message} ${answer.nextStep}`).not.toMatch(/undefined|null|_|\d{4}-\d{2}|FISCAL|gate/u);
    }
  });
});
