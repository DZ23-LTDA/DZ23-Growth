import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createReleaseGates, productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';

import type { GateQuestion } from '../api/src/fiscal/release-gates/index.js';

/*
 * Trava de 2027 por ambiente: toda linha do arquivo abre só simulação e homologação. Produção pede, na própria linha, a nota aprovada na
 * homologação oficial e o sim da dona. Dados SINTETICOS.
 */
const delivered = () => JSON.parse(readFileSync(new URL('../data/liberacao-fiscal/reforma-2027.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const ask = (extra: Partial<GateQuestion> = {}): GateQuestion => ({ factDate: '2027-01-15', issuedOn: '2027-01-15', taxpayer: 'simples_guia_unica', model: 'nfe', priceMode: null,
  purpose: 'normal', provider: 'open_notas_br', environment: 'homologacao', conditions: [], ...extra });
const late = (extra: Partial<GateQuestion> = {}) => ask({ factDate: '2026-12-10', purpose: 'devolucao', ...extra });
const PROVA = { chave: '35270111222333000181550010000000011000000019', protocolo: '135270000000001', aprovadaEm: '2027-01-10', resposta: 'evidencias/F07/SINTETICO/retorno.xml', simDaDonaEm: '2027-01-11' };
const LINE = { contribuinte: 'simples_guia_unica', modelo: 'nfe', modoPreco: null, finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'evidencias/F07/SINTETICO', liberadoEm: '2027-01-12' };
const LATE = { operacao: 'devolucao', contribuinte: 'simples_guia_unica', modelo: 'nfe', emissores: ['open_notas_br'], evidencia: 'evidencias/F07/SINTETICO', liberadoEm: '2027-01-12', validaAte: '2027-02-28' };
const withLines = (normal: unknown[], old: unknown[] = []) => createReleaseGates({ ...delivered(), liberacoes: normal, liberacoesOperacaoAnterior: old });

describe('trava de 2027 por ambiente', () => {
  it('o arquivo entregue não abre produção em nenhuma linha', () => {
    const lines = [...productionReleaseGates.releases, ...productionReleaseGates.lateReleases];
    expect(lines.length).toBeGreaterThan(8);
    expect(lines.filter((line) => line.production !== null)).toEqual([]);
  });

  it('a mesma nota sai na homologação e é recusada na produção, com o motivo e o que fazer', () => {
    expect([productionReleaseGates.check(ask()).open, productionReleaseGates.check(ask({ environment: 'simulacao' })).open]).toEqual([true, true]);
    const answer = productionReleaseGates.check(ask({ environment: 'producao' }));
    expect(answer).toMatchObject({ open: false, gateId: expect.stringMatching(/:producao$/u) });
    expect(productionReleaseGates.screen({ factDate: '2027-01-15', issuedOn: '2027-01-15', model: 'nfe', purpose: 'normal', environment: 'producao' }).open).toBe(false);
    expect(productionReleaseGates.check(ask({ environment: 'outro' as GateQuestion['environment'] })).open).toBe(false);
  });

  it('devolução e complementar de nota de 2026: homologação até 28/02/2027; produção fechada', () => {
    for (const purpose of ['devolucao', 'complementar'] as const) {
      expect(productionReleaseGates.check(late({ purpose })).open).toBe(true);
      expect(productionReleaseGates.check(late({ purpose, issuedOn: '2027-03-01' })).open).toBe(false);
      const answer = productionReleaseGates.check(late({ purpose, environment: 'producao' }));
      if (answer.open) throw new Error('era para estar fechada');
      expect(`${answer.message} ${answer.nextStep}`).toMatch(/ainda não foi liberada.*contador/u);
    }
  });

  it.each<[string, GateQuestion['taxpayer'], GateQuestion['model'], GateQuestion['priceMode'], boolean, boolean]>([
    ['Simples na guia única, NF-e', 'simples_guia_unica', 'nfe', null, true, true],
    ['Simples na guia única, NFC-e', 'simples_guia_unica', 'nfce', null, true, true],
    ['Simples na guia única, NFS-e nacional', 'simples_guia_unica', 'nfse_nacional', null, true, false],
    ['MEI, NF-e', 'mei', 'nfe', null, true, true],
    ['MEI, NFS-e nacional', 'mei', 'nfse_nacional', null, true, false],
    ['Simples por fora, NF-e', 'simples_por_fora', 'nfe', 'inclui', true, false],
    ['Simples por fora, NFS-e nacional', 'simples_por_fora', 'nfse_nacional', 'inclui', true, false],
    ['Presumido, NF-e', 'lucro_presumido', 'nfe', 'inclui', true, true],
    ['Presumido, NFS-e nacional', 'lucro_presumido', 'nfse_nacional', 'inclui', true, true],
    ['Real com imposto no preço, NFC-e', 'lucro_real', 'nfce', 'inclui', true, true],
    ['Real com preço sem imposto, NF-e', 'lucro_real', 'nfe', 'sem', false, false],
    ['NFS-e municipal', 'simples_guia_unica', 'nfse', null, false, false],
    ['Simples acima do limite do estado', 'simples_excesso_sublimite', 'nfe', 'inclui', false, false],
  ])('%s: homologação em fevereiro e em março conforme a tabela, produção nunca', (_label, taxpayer, model, priceMode, february, march) => {
    const at = (date: string, environment: GateQuestion['environment']) => productionReleaseGates.check(ask({ taxpayer, model, priceMode, factDate: date, issuedOn: date, environment })).open;
    expect([at('2027-02-28', 'homologacao'), at('2027-03-01', 'homologacao')]).toEqual([february, march]);
    expect([at('2027-02-28', 'producao'), at('2027-03-01', 'producao')]).toEqual([false, false]);
  });

  it('produção abre só com a nota aprovada na homologação oficial e o sim da dona, na própria linha', () => {
    expect(withLines([{ ...LINE, producao: PROVA }]).check(ask({ environment: 'producao' })).open).toBe(true);
    expect(withLines([], [{ ...LATE, producao: PROVA }]).check(late({ environment: 'producao' })).open).toBe(true);
    expect(withLines([LINE]).check(ask({ environment: 'producao' })).open).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['prova de simulação na evidência', { evidencia: 'evidencias/R27/JAN, emissor 2ff4aa62 em simulacao', producao: PROVA }],
    ['prova de simulação com acento', { evidencia: 'Simulação do emissor', producao: PROVA }],
    ['resposta de simulação', { producao: { ...PROVA, resposta: 'evidencias/F07/simulador/retorno.json' } }],
    ['sem chave da nota', { producao: { ...PROVA, chave: undefined } }],
    ['sem protocolo', { producao: { ...PROVA, protocolo: '' } }],
    ['sem o sim da dona', { producao: { ...PROVA, simDaDonaEm: undefined } }],
    ['sim da dona antes da aprovação', { producao: { ...PROVA, simDaDonaEm: '2027-01-09' } }],
    ['campo a mais', { producao: { ...PROVA, ambiente: 'simulacao' } }],
    ['só um verdadeiro', { producao: true }],
  ])('linha de produção com %s derruba a carga', (_label, extra) => {
    expect(() => withLines([{ ...LINE, ...extra }])).toThrow(/liberacoes\[0\].*produ/u);
    expect(() => withLines([], [{ ...LATE, ...extra }])).toThrow(/liberacoesOperacaoAnterior\[0\].*produ/u);
  });

  it('linha com último dia do fato não abre fato posterior; data inválida derruba a carga', () => {
    const gates = withLines([{ ...LINE, fatoAte: '2027-02-28' }]);
    expect([gates.check(ask({ factDate: '2027-02-28', issuedOn: '2027-03-02' })).open, gates.check(ask({ factDate: '2027-03-01', issuedOn: '2027-03-02' })).open]).toEqual([true, false]);
    expect(gates.screen({ factDate: '2027-03-01', issuedOn: '2027-03-02', model: 'nfe', purpose: 'normal' }).open).toBe(false);
    expect(() => withLines([{ ...LINE, fatoAte: '28/02/2027' }])).toThrow(/fatoAte/u);
  });
});
