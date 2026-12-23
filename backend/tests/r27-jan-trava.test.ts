import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { FISCAL_PURPOSES } from '../api/src/fiscal/issuance/fiscal-document.types.js';
import { DOCUMENT_KINDS, FISCAL_PROVIDER_IDS } from '../api/src/fiscal/providers/fiscal-provider.port.js';
import { GATE_CONDITIONS, GATE_PRICE_MODES, GATE_TAXPAYERS, createReleaseGates, productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';

import type { GateQuestion } from '../api/src/fiscal/release-gates/index.js';

/*
 * R27-JAN, item 3 (R-27-28 e R-27-31): documento de operação de 2026 emitido em 2027 tem liberação PRÓPRIA (`liberacoesOperacaoAnterior`),
 * uma linha por operação (devolução, complementar ou nota tardia), com validade. Nenhuma abre outra, nem a venda de 2027, e nenhuma linha
 * de `liberacoes` abre a operação anterior. O arquivo entregue libera só as oito linhas da R-27-35, até 28/02/2027; as outras linhas daqui são
 * de memória. Dados SINTETICOS.
 */
const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'liberacao-fiscal', 'reforma-2027.json');
const delivered = () => JSON.parse(readFileSync(FILE, 'utf8')) as Record<string, unknown>;
const OPERATIONS = ['devolucao', 'complementar', 'nota_tardia'] as const;
const LATE = {
  operacao: 'devolucao', contribuinte: 'lucro_presumido', modelo: 'nfe', emissores: ['open_notas_br'], evidencia: 'evidencias/R27/SINTETICO', liberadoEm: '2026-12-30',
  validaAte: '2027-02-28',
};
const NORMAL = { contribuinte: 'lucro_presumido', modelo: 'nfe', modoPreco: 'inclui', finalidades: ['normal', 'devolucao', 'complementar'], emissores: ['open_notas_br'],
  condicoesAceitas: ['ipi_ou_st_por_fora', 'contrato_atravessa_virada', 'imposto_seletivo'], evidencia: 'evidencias/R27/SINTETICO', liberadoEm: '2026-12-30' };
const gatesWith = (late: unknown[], normal: unknown[] = []) => createReleaseGates({ ...delivered(), liberacoes: normal, liberacoesOperacaoAnterior: late });

const FACTS = ['2026-01-02', '2026-12-31', '2027-01-01', '2027-02-10'];
const ISSUES = ['2026-12-31', '2027-01-01', '2027-02-28', '2027-03-01'];
/** finalidade × regime × data do fato × data da emissão × modelo × emissor × modo de preço. */
function* matrix(): Generator<GateQuestion> {
  for (const factDate of FACTS) for (const issuedOn of ISSUES) for (const taxpayer of [...GATE_TAXPAYERS, null]) for (const model of DOCUMENT_KINDS)
    for (const purpose of FISCAL_PURPOSES) for (const provider of FISCAL_PROVIDER_IDS) for (const priceMode of [...GATE_PRICE_MODES, null])
      yield { factDate, issuedOn, taxpayer, model, purpose, provider, priceMode, conditions: [] };
}
const isLate = (asked: GateQuestion) => asked.factDate < '2027-01-01' && asked.issuedOn >= '2027-01-01';
const allOf2026 = (asked: GateQuestion) => asked.factDate < '2027-01-01' && asked.issuedOn < '2027-01-01';

describe('R27-JAN: liberação própria da operação anterior', () => {
  // R-27-35: devolução nos cinco contribuintes; complementar só nos três sem CBS e IBS na nota de 2026 (a do regime normal espera a PEND-156).
  const RELEASED: Record<string, readonly string[]> = {
    devolucao: ['simples_guia_unica', 'simples_por_fora', 'mei', 'lucro_presumido', 'lucro_real'],
    complementar: ['simples_guia_unica', 'simples_por_fora', 'mei'],
  };

  it('o arquivo entregue libera só as oito linhas da R-27-35, na NF-e, pelo open_notas_br, até 28/02/2027; venda de 2027 e nota tardia continuam travadas', () => {
    expect(delivered().liberacoes).toEqual([]);
    const lines = delivered().liberacoesOperacaoAnterior as Array<Record<string, unknown>>;
    expect(lines.map(({ operacao, contribuinte, modelo, emissores, validaAte, condicoesAceitas }) => ({ operacao, contribuinte, modelo, emissores, validaAte, condicoesAceitas })))
      .toEqual(Object.entries(RELEASED).flatMap(([operacao, taxpayers]) => taxpayers.map((contribuinte) => (
        { operacao, contribuinte, modelo: 'nfe', emissores: ['open_notas_br'], validaAte: '2027-02-28', condicoesAceitas: undefined }))));
    expect(productionReleaseGates.lateReleases).toHaveLength(8);
    let opened = 0;
    for (const asked of matrix()) {
      const released = isLate(asked) && asked.issuedOn <= '2027-02-28' && asked.model === 'nfe' && asked.provider === 'open_notas_br'
        && asked.taxpayer !== null && (RELEASED[asked.purpose]?.includes(asked.taxpayer) ?? false);
      expect(productionReleaseGates.check(asked).open, JSON.stringify(asked)).toBe(allOf2026(asked) || released);
      if (released) opened += 1;
      // IPI ou ICMS-ST na nota continua travado em todas as linhas (PEND-157).
      if (released) expect(productionReleaseGates.check({ ...asked, conditions: ['ipi_ou_st_por_fora'] }).open).toBe(false);
    }
    expect(opened, '8 linhas × 2 fatos × 2 emissões × 3 formas de perguntar o modo de preço').toBe(96);
  });

  it('a ausência da lista nova é o mesmo que vazia: nada de operação anterior abre', () => {
    const { liberacoesOperacaoAnterior: _released, ...without } = delivered();
    const gates = createReleaseGates(without);
    expect(gates.lateReleases).toEqual([]);
    for (const asked of matrix()) expect(gates.check(asked).open, JSON.stringify(asked)).toBe(allOf2026(asked));
  });

  it.each(OPERATIONS)('linha de %s: abre só essa operação, esse contribuinte, esse modelo e esse emissor, de fato de 2026, até a validade', (operacao) => {
    const gates = gatesWith([{ ...LATE, operacao }]);
    const purpose = operacao === 'nota_tardia' ? 'normal' : operacao;
    let opened = 0;
    for (const asked of matrix()) {
      const expected = allOf2026(asked) || (isLate(asked) && asked.issuedOn <= '2027-02-28' && asked.purpose === purpose && asked.taxpayer === 'lucro_presumido'
        && asked.model === 'nfe' && asked.provider === 'open_notas_br');
      const answer = gates.check(asked);
      expect(answer.open, JSON.stringify(asked)).toBe(expected);
      if (!allOf2026(asked) && answer.open) opened += 1;
      // A recusa cedo nunca fecha o que a resposta final abriria.
      if (answer.open) expect(gates.screen({ factDate: asked.factDate, issuedOn: asked.issuedOn, model: asked.model, purpose: asked.purpose, taxpayer: asked.taxpayer }).open).toBe(true);
    }
    expect(opened, '2 fatos × 2 emissões × 3 formas de perguntar o modo de preço').toBe(12);
  });

  it('a linha dos fatos de 2027, mesmo completa e com toda condição aceita, não abre operação anterior', () => {
    const gates = gatesWith([], [NORMAL, { ...NORMAL, modoPreco: 'sem' }]);
    const late = [...matrix()].filter(isLate);
    expect(late.length).toBeGreaterThan(1_000);
    expect(late.filter((asked) => gates.check(asked).open)).toEqual([]);
    for (const asked of late) expect(gates.screen(asked).open).toBe(false);
  });

  it('`emitida_depois_da_virada` deixou de ser condição aceitável: o arquivo que a usa não carrega', () => {
    expect(GATE_CONDITIONS as readonly string[]).not.toContain('emitida_depois_da_virada');
    expect(() => gatesWith([], [{ ...NORMAL, condicoesAceitas: ['emitida_depois_da_virada'] }])).toThrow(/condicoesAceitas/u);
  });

  it('IPI, ICMS-ST e Imposto Seletivo continuam travados, salvo se a linha aceitar; contrato que atravessa a virada não se aplica à operação anterior', () => {
    const asked: GateQuestion = { factDate: '2026-12-10', issuedOn: '2027-01-15', taxpayer: 'lucro_presumido', model: 'nfe', priceMode: null, purpose: 'devolucao', provider: 'open_notas_br', conditions: [] };
    for (const condition of ['ipi_ou_st_por_fora', 'imposto_seletivo'] as const) {
      const answer = gatesWith([LATE]).check({ ...asked, conditions: [condition] });
      expect(answer).toMatchObject({ open: false, gateId: expect.stringMatching(new RegExp(`:${condition}$`, 'u')) });
      expect(gatesWith([{ ...LATE, condicoesAceitas: [condition] }]).check({ ...asked, conditions: [condition] }).open).toBe(true);
    }
    expect(gatesWith([LATE]).check({ ...asked, conditions: ['contrato_atravessa_virada'] }).open).toBe(true);
  });

  it.each<[string, Record<string, unknown> | string, string]>([
    ['operação desconhecida', { ...LATE, operacao: 'normal' }, 'operacao'],
    ['sem operação', { ...LATE, operacao: undefined }, 'operacao'],
    ['contribuinte desconhecido', { ...LATE, contribuinte: 'todos' }, 'contribuinte'],
    ['modelo desconhecido', { ...LATE, modelo: '*' }, 'modelo'],
    ['devolução fora da NF-e', { ...LATE, modelo: 'nfce' }, 'modelo'],
    ['emissor vazio', { ...LATE, emissores: [] }, 'emissores'],
    ['sem prova', { ...LATE, evidencia: ' ' }, 'evidencia'],
    ['sem data da liberação', { ...LATE, liberadoEm: undefined }, 'liberadoEm'],
    ['sem validade', { ...LATE, validaAte: undefined }, 'validaAte'],
    ['validade fora do formato', { ...LATE, validaAte: '28/02/2027' }, 'validaAte'],
    ['validade antes da virada', { ...LATE, validaAte: '2026-12-31' }, 'validaAte'],
    ['validade antes da liberação', { ...LATE, liberadoEm: '2027-03-01' }, 'validaAte'],
    ['modo de preço, que aqui não existe', { ...LATE, modoPreco: 'inclui' }, 'modoPreco'],
    ['finalidades, que aqui é a operação', { ...LATE, finalidades: ['normal'] }, 'finalidades'],
    ['condição desconhecida', { ...LATE, condicoesAceitas: ['todas'] }, 'condicoesAceitas'],
    ['não é objeto', 'aberto', 'objeto'],
  ])('linha com %s derruba a carga', (_label, line, problem) => {
    expect(() => gatesWith([line])).toThrow(new RegExp(`liberacoesOperacaoAnterior\\[0\\].*${problem}`, 'u'));
  });

  it('linha repetida, lista que não é lista e campo desconhecido no arquivo derrubam a carga', () => {
    expect(() => gatesWith([LATE, { ...LATE, emissores: ['focus_nfe'] }])).toThrow(/duas linhas/u);
    expect(() => createReleaseGates({ ...delivered(), liberacoesOperacaoAnterior: {} })).toThrow(/liberacoesOperacaoAnterior/u);
    expect(() => createReleaseGates({ ...delivered(), liberacoesOperacoesAnteriores: [LATE] })).toThrow(/campo desconhecido.*liberacoesOperacoesAnteriores/u);
  });

  it('a mensagem separa os casos: nota tardia, devolução não liberada e liberação vencida', () => {
    const ask = (purpose: GateQuestion['purpose'], issuedOn: string, late: unknown[] = []) => {
      const answer = gatesWith(late).check({ factDate: '2026-12-10', issuedOn, taxpayer: 'lucro_presumido', model: 'nfe', priceMode: null, purpose, provider: 'open_notas_br', conditions: [] });
      if (answer.open) throw new Error('era para estar fechada');
      expect(answer.gateId.endsWith(':emitida_depois_da_virada')).toBe(true);
      return `${answer.message} ${answer.nextStep}`;
    };
    expect(ask('normal', '2027-01-15')).toMatch(/a nota sairia em 15\/01\/2027.*tinha de sair até 31\/12\/2026.*contador/u);
    expect(ask('devolucao', '2027-01-15')).toMatch(/a devolução de nota anterior a 01\/01\/2027 ainda não foi liberada para empresa do Lucro Presumido.*contador/u);
    expect(ask('complementar', '2027-01-15')).toMatch(/a nota complementar de nota anterior a 01\/01\/2027 ainda não foi liberada/u);
    expect(ask('devolucao', '2027-03-01', [LATE])).toMatch(/a liberação para isso valeu até 28\/02\/2027/u);
  });
});
