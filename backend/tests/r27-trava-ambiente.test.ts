import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { createReleaseGates, productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { digestOf, proofOf, syntheticKey, syntheticProof, syntheticReply } from './helpers/r27-prova.js';

import type { GateQuestion, OfficialReply } from '../api/src/fiscal/release-gates/index.js';

/*
 * Trava de 2027 por ambiente: toda linha do arquivo abre só simulação e homologação. Produção pede, na própria linha, o resumo do retorno da
 * autoridade e o sim da dona; o retorno fica fora do repositório e é conferido na partida. Dados SINTETICOS.
 */
const delivered = () => JSON.parse(readFileSync(new URL('../data/liberacao-fiscal/reforma-2027.json', import.meta.url), 'utf8')) as Record<string, unknown>;
const ask = (extra: Partial<GateQuestion> = {}): GateQuestion => ({ factDate: '2027-01-15', issuedOn: '2027-01-15', taxpayer: 'simples_guia_unica', model: 'nfe', priceMode: null,
  purpose: 'normal', provider: 'open_notas_br', environment: 'homologacao', conditions: [], ...extra });
const late = (extra: Partial<GateQuestion> = {}) => ask({ factDate: '2026-12-10', purpose: 'devolucao', ...extra });
const { producao: PROVA, retorno: RETORNO } = syntheticProof();
const TODAY = '2027-01-15';
const LINE = { contribuinte: 'simples_guia_unica', modelo: 'nfe', modoPreco: null, finalidades: ['normal'], emissores: ['open_notas_br'], evidencia: 'evidencias/F07/SINTETICO', liberadoEm: '2027-01-12' };
const LATE = { operacao: 'devolucao', contribuinte: 'simples_guia_unica', modelo: 'nfe', emissores: ['open_notas_br'], evidencia: 'evidencias/F07/SINTETICO', liberadoEm: '2027-01-12', validaAte: '2027-02-28' };
const withLines = (normal: unknown[], old: unknown[] = [], replies: readonly OfficialReply[] = [RETORNO]) =>
  createReleaseGates({ ...delivered(), liberacoes: normal, liberacoesOperacaoAnterior: old }, TODAY, replies);
/** As duas listas com a mesma linha de produção: abre ou não, e o que falta. */
const bothLists = (extra: Record<string, unknown>, replies: readonly OfficialReply[]) => {
  const gates = withLines([{ ...LINE, ...extra }], [{ ...LATE, ...extra }], replies);
  return { open: [gates.check(ask({ environment: 'producao' })).open, gates.check(late({ environment: 'producao' })).open],
    homologation: [gates.check(ask()).open, gates.check(late()).open], missing: gates.unproven.map((item) => item.missing) };
};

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
    ['Simples por fora, NF-e', 'simples_por_fora', 'nfe', 'inclui', true, true],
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

  it('produção abre só com o retorno guardado que confere com o resumo da linha, e o sim da dona', () => {
    expect(bothLists({ producao: PROVA }, [RETORNO])).toEqual({ open: [true, true], homologation: [true, true], missing: [] });
    expect(withLines([LINE]).check(ask({ environment: 'producao' })).open).toBe(false);
    expect(withLines([LINE]).unproven, 'linha que não pede produção não tem o que faltar').toEqual([]);
  });

  it.each<[string, readonly OfficialReply[]]>([
    ['sem nenhum retorno', []],
    ['com um retorno diferente do resumo', [syntheticProof({ protocol: '135270000000002' }).retorno]],
    ['com o retorno mudado depois do resumo', [proofOf(`${RETORNO.text}\n`).retorno]],
  ])('%s, a produção fica fechada, a homologação continua e a trava diz o que falta', (_label, replies) => {
    const answer = bothLists({ producao: PROVA }, replies);
    expect(answer).toMatchObject({ open: [false, false], homologation: [true, true] });
    expect(answer.missing).toEqual([expect.stringMatching(/resumo/u), expect.stringMatching(/resumo/u)]);
  });

  it('o que falta diz a linha, o modelo e o contribuinte', () => {
    expect(withLines([{ ...LINE, producao: PROVA }], [{ ...LATE, producao: PROVA }], []).unproven).toMatchObject([
      { at: 'liberacoes[0]', model: 'nfe', taxpayer: 'simples_guia_unica' }, { at: 'liberacoesOperacaoAnterior[0]', model: 'nfe', taxpayer: 'simples_guia_unica' }]);
  });

  // O que está errado no próprio repositório derruba a carga: quem conserta é quem grava a linha, e o CI acusa antes.
  it.each<[string, Record<string, unknown>]>([
    ['prova de simulação na evidência', { evidencia: 'evidencias/R27/JAN, emissor 2ff4aa62 em simulacao', producao: PROVA }],
    ['prova de simulação com acento', { evidencia: 'Simulação do emissor', producao: PROVA }],
    ['sem o resumo', { producao: { ...PROVA, resumo: undefined } }],
    ['resumo fora do formato', { producao: { ...PROVA, resumo: PROVA.resumo.toUpperCase() } }],
    ['outro ambiente', { producao: { ...PROVA, ambiente: 'producao' } }],
    ['estado que não existe', { producao: { ...PROVA, uf: 'XX' } }],
    ['mês fora do formato', { producao: { ...PROVA, mes: '01/2027' } }],
    ['sem o sim da dona', { producao: { ...PROVA, simDaDonaEm: undefined } }],
    ['só um verdadeiro', { producao: true }],
    ['chave', { producao: { ...PROVA, chave: 'SINTETICO' } }],
    ['CNPJ', { producao: { ...PROVA, cnpj: 'SINTETICO' } }],
    ['protocolo', { producao: { ...PROVA, protocolo: 'SINTETICO' } }],
    ['o retorno', { producao: { ...PROVA, retorno: 'SINTETICO' } }],
  ])('linha de produção com %s derruba a carga', (_label, extra) => {
    expect(() => withLines([{ ...LINE, ...extra }])).toThrow(/liberacoes\[0\].*produ/u);
    expect(() => withLines([], [{ ...LATE, ...extra }])).toThrow(/liberacoesOperacaoAnterior\[0\].*produ/u);
  });

  it('a mesma nota não prova dois contribuintes', () => {
    expect(() => withLines([{ ...LINE, producao: PROVA }, { ...LINE, contribuinte: 'mei', producao: PROVA }])).toThrow(/mesma nota.*contribuinte/u);
    expect(() => withLines([{ ...LINE, producao: PROVA }], [{ ...LATE, contribuinte: 'mei', producao: PROVA }])).toThrow(/mesma nota.*contribuinte/u);
  });

  const changed = (from: string | RegExp, to: string) => proofOf(RETORNO.text.replace(from, to));
  const KEY = syntheticKey();
  const wrongDigit = `${KEY.slice(0, 43)}${(Number(KEY.at(-1)) + 1) % 10}`;
  it.each<[string, RegExp, { producao: Record<string, unknown>; retorno: OfficialReply }]>([
    ['sem a chave', /chave/u, changed(/<chNFe>.*<\/chNFe>/u, '')],
    ['chave de zeros', /dígito verificador/u, changed(KEY, '0'.repeat(44))],
    ['dígito verificador errado', /dígito verificador/u, changed(KEY, wrongDigit)],
    ['duas chaves', /chave/u, changed('</chNFe>', `</chNFe><chNFe>${syntheticKey({ cnpj: '11444777000161' })}</chNFe>`)],
    ['outro estado', /estado/u, syntheticProof({ uf: '33' })],
    ['outro modelo', /modelo 55/u, syntheticProof({ model: '65' })],
    ['CNPJ inválido na chave', /CNPJ/u, syntheticProof({ cnpj: '11222333000180' })],
    ['CNPJ de zeros', /CNPJ/u, syntheticProof({ cnpj: '00000000000000' })],
    ['mês da chave diferente do da aprovação', /mês/u, syntheticProof({ month: '2609' })],
    ['mês diferente do que a linha diz', /mês/u, syntheticProof({ approvedOn: '2027-01-10' }, { mes: '2027-02' })],
    ['aprovação futura', /depois de hoje/u, syntheticProof({ approvedOn: '2030-01-10', month: '3001' }, { mes: '2030-01', simDaDonaEm: '2030-01-11' })],
    ['sim da dona futuro', /depois de hoje/u, syntheticProof({}, { simDaDonaEm: '2027-01-16' })],
    ['sim da dona antes da aprovação', /sim da dona/u, syntheticProof({}, { simDaDonaEm: '2027-01-09' })],
    ['aprovação anterior às regras novas', /antes das regras/u, syntheticProof({ approvedOn: '2026-12-20', month: '2612' }, { mes: '2026-12' })],
    ['protocolo de tamanho errado', /protocolo/u, syntheticProof({ protocol: '0' })],
    ['sem protocolo', /protocolo/u, changed(/<nProt>.*<\/nProt>/u, '')],
    ['sem o dia', /dia/u, changed(/<dhRecbto>.*<\/dhRecbto>/u, '')],
    ['retorno de produção', /homologação .tpAmb 2/u, syntheticProof({ environment: '1' })],
    ['nota rejeitada', /cStat/u, syntheticProof({ status: '204' })],
    ['sem ambiente', /homologação .tpAmb 2/u, changed('<tpAmb>2</tpAmb>', '')],
    ['dois ambientes', /homologação .tpAmb 2/u, changed('<tpAmb>2</tpAmb>', '<tpAmb>2</tpAmb><tpAmb>1</tpAmb>')],
  ])('retorno que confere com o resumo mas não com as regras (%s): fechada nas duas listas, com o motivo e sem nenhum valor', (_label, reason, { producao, retorno }) => {
    const answer = bothLists({ producao }, [retorno]);
    expect(answer).toMatchObject({ open: [false, false], homologation: [true, true] });
    expect(answer.missing).toHaveLength(2);
    for (const missing of answer.missing) {
      expect(missing).toMatch(reason);
      expect(missing, 'sem chave, CNPJ, protocolo nem resumo').not.toMatch(/\d{5,}|[0-9a-f]{16,}/u);
    }
  });

  it('a liberação não vem antes da aprovação, e a NFS-e do município ainda não tem prova que abra produção', () => {
    expect(bothLists({ liberadoEm: '2027-01-09', producao: PROVA }, [RETORNO])).toMatchObject({ open: [false, false], missing: [expect.stringMatching(/liberadoEm/u), expect.stringMatching(/liberadoEm/u)] });
    expect(() => withLines([{ ...LINE, modelo: 'nfse', producao: PROVA }])).toThrow(/município/u);
  });

  it('NFS-e nacional: a chave de 50 posições, o número e o ambiente vêm da nota guardada', () => {
    const chave = `3550308${'2'}${'2'}11222333000181${'0000000000007'}2701${'000000001'}5`;
    const proof = (tpAmb: string) => proofOf(`<NFSe><infNFSe Id="NFS${chave}"><nNFSe>7</nNFSe><cStat>100</cStat><dhProc>2027-01-10T10:00:00-03:00</dhProc><DPS><infDPS><tpAmb>${tpAmb}</tpAmb></infDPS></DPS></infNFSe></NFSe>`);
    const open = ({ producao, retorno }: ReturnType<typeof proof>) => withLines([{ ...LINE, modelo: 'nfse_nacional', producao }], [], [retorno])
      .check(ask({ model: 'nfse_nacional', environment: 'producao' })).open;
    expect([open(proof('2')), open(proof('1'))]).toEqual([true, false]);
  });

  it('o arquivo do repositório não leva XML, chave, CNPJ nem protocolo de nota', () => {
    const text = readFileSync(new URL('../data/liberacao-fiscal/reforma-2027.json', import.meta.url), 'utf8');
    const identifying = (content: string) => content.replace(/"resumo"\s*:\s*"[0-9a-f]{64}"/gu, '').match(/<\/?[A-Za-z]|\d[\d. /-]{12,}\d/gu) ?? [];
    expect(identifying(text)).toEqual([]);
    for (const leak of [syntheticReply(), KEY, '11222333000181', '11.222.333/0001-81', '135270000000001']) expect(identifying(JSON.stringify({ evidencia: leak })), leak.slice(0, 8)).not.toEqual([]);
    expect(identifying(JSON.stringify(PROVA)), 'a linha inteira da prova passa').toEqual([]);
    expect(digestOf(RETORNO.text)).toBe(PROVA.resumo);
  });

  it('linha com último dia do fato não abre fato posterior; data inválida derruba a carga', () => {
    const gates = withLines([{ ...LINE, fatoAte: '2027-02-28' }]);
    expect([gates.check(ask({ factDate: '2027-02-28', issuedOn: '2027-03-02' })).open, gates.check(ask({ factDate: '2027-03-01', issuedOn: '2027-03-02' })).open]).toEqual([true, false]);
    expect(gates.screen({ factDate: '2027-03-01', issuedOn: '2027-03-02', model: 'nfe', purpose: 'normal' }).open).toBe(false);
    expect(() => withLines([{ ...LINE, fatoAte: '28/02/2027' }])).toThrow(/fatoAte/u);
  });
});
