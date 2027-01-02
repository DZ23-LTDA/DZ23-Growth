/**
 * Tributos aproximados ao consumidor (Lei 12.741/2012; Decreto 8.264/2014): a nota leva o valor da tabela vigente do estado e, sem tabela, não leva
 * valor nenhum. A tabela daqui é SINTETICA: nenhuma linha vem da tabela publicada.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { approximateTaxNotice, approximateTaxesOf, loadApproximateTaxes, readApproximateTaxFile } from '../api/src/fiscal/approximate-taxes/index.js';
import { withOriginDrafts } from '../api/src/fiscal/origins/origin-composer.js';
import { renderNfeForOpenNotas } from '../api/src/fiscal/providers/open-notas/v2/translate/nfe.js';
import { renderNfseForOpenNotas } from '../api/src/fiscal/providers/open-notas/v2/translate/nfse.js';
import { nfeViewOf } from '../api/src/fiscal/providers/translation/nfe-view.js';
import { nfseViewOf } from '../api/src/fiscal/providers/translation/nfse-view.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const CABECALHO = 'codigo;ex;tipo;descricao;nacionalfederal;importadosfederal;estadual;municipal;vigenciainicio;vigenciafim;chave;versao;fonte';
const linha = (codigo: string, tipo: string, aliquotas: string, de = '17/11/2026', ate = '31/12/2026', versao = '1.A', ex = '') =>
  `${codigo};${ex};${tipo};SINTETICO;${aliquotas};${de};${ate};X;${versao};SINTETICA`;
const ARQUIVO = [CABECALHO, linha('94036000', '0', '13,45;20.00;18,00;0,00'), linha('94036000', '0', '99,00;99,00;99,00;0,00', undefined, undefined, '1.A', '01'),
  linha('115021000', '1', '13,45;15,00;0,00;3,11')].join('\r\n');
const tabela = readApproximateTaxFile('SP', ARQUIVO);
const DIA = '2026-12-10';

const comValor = (doc: Json, dia = DIA, origem = tabela) => {
  const valores = approximateTaxesOf(origem, doc as never, dia);
  return { ...doc, ...(valores ? { tributosAproximados: valores } : {}) } as Json;
};
const nota = (doc: Json) => renderNfeForOpenNotas(nfeViewOf(doc as never, doc.modelo)).documento as Json;
const dps = (doc: Json) => renderNfseForOpenNotas(nfseViewOf(doc as never, doc.modelo)).documento as Json;

describe('tabela de tributos aproximados', () => {
  it('lê código, alíquota com vírgula ou ponto e vigência; linha de exceção da TIPI não vale para o código', () => {
    expect(tabela.get('SP|ncm|94036000')).toEqual([{ nationalPpm: 134_500, importedPpm: 200_000, statePpm: 180_000, cityPpm: 0, validFrom: '2026-11-17', validTo: '2026-12-31', source: 'SINTETICA 1.A' }]);
    expect(tabela.has('SP|nbs|115021000')).toBe(true);
  });

  it.each([
    ['sem a coluna da fonte', ARQUIVO.replace(';fonte', ''), /faltam as colunas fonte/u],
    ['data que não existe', [CABECALHO, linha('94036000', '0', '1;1;1;1', '31/02/2026')].join('\n'), /data fora do formato/u],
    ['alíquota que não é número', [CABECALHO, linha('94036000', '0', 'x;1;1;1')].join('\n'), /./u],
    ['duas alíquotas para o mesmo código no mesmo dia', [CABECALHO, linha('94036000', '0', '1;1;1;1'), linha('94036000', '0', '1;1;2;1', '31/12/2026', '31/01/2027')].join('\n'), /duas alíquotas para o código 94036000/u],
    ['linha sem versão', [CABECALHO, linha('94036000', '0', '1;1;1;1', undefined, undefined, '')].join('\n'), /versão/u],
  ])('recusa o arquivo inteiro: %s', (_caso, texto, motivo) => {
    expect(() => readApproximateTaxFile('SP', texto)).toThrow(motivo);
  });

  it('a mesma linha repetida e as vigências que não se encontram não são conflito', () => {
    const linhas = [linha('94036000', '0', '1;1;1;1'), linha('94036000', '0', '1;1;1;1'), linha('94036000', '0', '2;2;2;2', '01/01/2027', '31/01/2027')];
    expect(readApproximateTaxFile('SP', [CABECALHO, ...linhas].join('\n')).get('SP|ncm|94036000')).toHaveLength(3);
  });

  describe('pasta', () => {
    const pasta = mkdtempSync(join(tmpdir(), 'tributos-'));
    afterAll(() => rmSync(pasta, { recursive: true }));
    it('carrega por UF, avisa do arquivo que não se lê e segue sem ele; sem pasta não há tabela', () => {
      writeFileSync(join(pasta, 'SP-1.A.csv'), ARQUIVO, 'latin1');
      writeFileSync(join(pasta, 'GO-1.A.csv'), 'qualquer coisa');
      writeFileSync(join(pasta, 'leia-me.txt'), ARQUIVO);
      const avisos: string[] = [];
      const todas = loadApproximateTaxes(pasta, (arquivo) => avisos.push(arquivo));
      expect([...todas.keys()].every((chave) => chave.startsWith('SP|'))).toBe(true);
      expect(avisos).toEqual(['GO-1.A.csv']);
      expect(loadApproximateTaxes(join(pasta, 'nao-existe'), (arquivo) => avisos.push(arquivo)).size).toBe(0);
      expect(loadApproximateTaxes(undefined).size).toBe(0);
    });
  });
});

describe('valor na NF-e e na NFC-e', () => {
  const venda = (extra: Json = {}) => dz23Documento({ destinatario: 'pf', ...extra }) as Json;

  it('cada item leva o imposto sobre o preço com desconto, e a nota mostra federal, estadual e municipal em separado, com a fonte', () => {
    const doc = comValor(venda());
    const precos = [100_000 - 200, 15_000 - 100];
    const esperado = precos.map((preco) => taxOf(preco, 134_500) + taxOf(preco, 180_000));
    const documento = nota(doc);
    expect(documento.det.map((det: Json) => det.imposto.vTotTrib_cents)).toEqual(esperado);
    expect(documento.infAdic.infCpl).toMatch(/ \| Tributos aproximados: R\$ 154,27 federais, R\$ 206,46 estaduais e R\$ 0,00 municipais\. Fonte: SINTETICA 1\.A$/u);
  });

  it('mercadoria estrangeira (origem 1, 2, 6 e 7) usa a alíquota de importado, e as outras a de nacional', () => {
    for (let origem = 0; origem <= 8; origem += 1) {
      const doc = venda();
      for (const item of doc.itens) item.origem = origem;
      const ppm = [1, 2, 6, 7].includes(origem) ? 200_000 : 134_500;
      expect(approximateTaxesOf(tabela, doc as never, DIA)!.itens[0]!.federalCents, `origem ${origem}`).toBe(taxOf(99_800, ppm));
    }
  });

  it('CBS e IBS cobrados por fora entram no preço que o consumidor paga; os informativos, não', () => {
    const doc = venda({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000, reforma: true }] });
    expect(approximateTaxesOf(tabela, doc as never, DIA)!.itens[0]!.estadualCents).toBe(18_000);
    const cbs = doc.itens[0].impostos.find((tax: Json) => tax.tipo === 'cbs');
    cbs.informativo = false;
    expect(approximateTaxesOf(tabela, doc as never, DIA)!.itens[0]!.estadualCents).toBe(taxOf(100_000 + cbs.valorCents, 180_000));
  });

  it.each([
    ['a tabela venceu', venda(), '2027-01-01', tabela],
    ['a tabela ainda não vale', venda(), '2026-11-16', tabela],
    ['não há tabela', venda(), DIA, new Map()],
    ['a tabela é de outro estado', venda(), DIA, readApproximateTaxFile('GO', ARQUIVO)],
    ['o cliente não é consumidor final', dz23Documento() as Json, DIA, tabela],
    ['é devolução', { ...venda(), finalidade: 'devolucao' }, DIA, tabela],
    ['o emitente é MEI', { ...venda(), estabelecimento: { ...venda().estabelecimento, crt: '4', regime: 'mei' } }, DIA, tabela],
  ])('sem valor quando %s', (_caso, doc, dia, origem) => {
    expect(approximateTaxesOf(origem, doc as never, dia)).toBeNull();
  });

  it('um item fora da tabela tira o valor da nota inteira: nunca uma soma pela metade', () => {
    const doc = venda();
    doc.itens[1].ncm = '01012100';
    expect(approximateTaxesOf(tabela, doc as never, DIA)).toBeNull();
    const documento = nota(comValor(doc));
    expect(documento.det.every((det: Json) => !('vTotTrib_cents' in det.imposto))).toBe(true);
    expect(documento.infAdic.infCpl).not.toContain('Tributos aproximados');
  });

  it('itens com linha vigente só em versões diferentes da tabela: a nota sai sem o valor, e a prévia avisa', () => {
    const doc = venda();
    doc.itens[1].ncm = '01012100';
    const duas = (versao: string) => readApproximateTaxFile('SP', [CABECALHO, linha('94036000', '0', '1;1;1;1'), linha('01012100', '0', '1;1;1;1', undefined, undefined, versao)].join('\n'));
    expect(approximateTaxesOf(duas('1.A'), doc as never, DIA)).not.toBeNull();
    expect(approximateTaxesOf(duas('1.B'), doc as never, DIA)).toBeNull();
    const pergunta = { uf: 'SP', issuedOn: DIA, model: 'nfce', purpose: 'normal', crt: '3', finalConsumer: true,
      items: ['94036000', '01012100'].map((ncm) => ({ ncm, nbs: null, origin: 0 })) };
    expect([approximateTaxNotice(duas('1.A'), pergunta), approximateTaxNotice(duas('1.B'), pergunta)]).toEqual([null, expect.stringContaining('sem o valor aproximado')]);
  });

  it('valores que não são dos itens da nota são recusados', () => {
    const doc = comValor(venda());
    doc.tributosAproximados.itens.pop();
    expect(() => nota(doc)).toThrow(/não são dos itens desta nota/u);
  });
});

describe('valor na NFS-e', () => {
  const servico = (regime: string, crt: string) => {
    const doc = dz23Documento({ modelo: 'nfse_nacional', simples: crt !== '3' }) as Json;
    return { ...doc, estabelecimento: { ...doc.estabelecimento, regime, crt } } as Json;
  };

  it('com tabela vigente, leva os três valores pelo código NBS', () => {
    expect(dps(comValor(servico('lucro_presumido', '3'))).valores.trib.totTrib).toEqual({ vTotTrib: {
      vTotTribFed_cents: taxOf(150_000, 134_500), vTotTribEst_cents: 0, vTotTribMun_cents: taxOf(150_000, 31_100) } });
  });

  it.each([['lucro_presumido', '3'], ['lucro_real', '3'], ['simples_nacional', '1'], ['simples_excesso_sublimite', '2']])(
    'sem tabela, %s não declara "não informado", que a SEFIN recusa neste regime (E0712 e E0713)', (regime, crt) => {
      expect(dps(servico(regime, crt)).valores.trib).not.toHaveProperty('totTrib');
    });

  it('sem tabela, o MEI declara que não informa', () => {
    expect(dps(servico('mei', '4')).valores.trib.totTrib).toEqual({ indTotTrib: '0' });
  });
});

describe('aviso da prévia e emissão', () => {
  const pergunta = { uf: 'SP', issuedOn: DIA, model: 'nfce', purpose: 'normal', crt: '3', finalConsumer: true, items: [{ ncm: '94036000', nbs: null, origin: 0 }] };

  it('avisa quando a tabela venceu ou falta o item; quieto com a tabela em dia e na loja que não usa tabela', () => {
    expect(approximateTaxNotice(tabela, pergunta)).toBeNull();
    expect(approximateTaxNotice(tabela, { ...pergunta, issuedOn: '2027-01-01' })).toMatch(/sem o valor aproximado dos tributos/u);
    expect(approximateTaxNotice(new Map(), pergunta)).toBeNull();
    expect(approximateTaxNotice(new Map(), { ...pergunta, model: 'nfse_nacional' })).toMatch(/0,00%/u);
    expect(approximateTaxNotice(new Map(), { ...pergunta, model: 'nfse_nacional', crt: '4' })).toBeNull();
  });

  it('o dia que vale é o da emissão no fuso da loja', async () => {
    const doc = dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado' }) as Json;
    const estabelecimento = { id: doc.estabelecimento.id, active: true, name: 'Loja', legalName: 'Loja SINTETICA', cnpj: '11222333000181', uf: 'SP', cityIbge: '3550308', timeZone: 'America/Sao_Paulo', missingFiscalData: [], address: {} };
    const compositor = withOriginDrafts({ compose: async () => ({ document: doc }) } as never, {
      establishment: async () => estabelecimento as never, operationRules: async () => [{ id: 'r', name: 'Venda', documentType: 'nfce', purpose: 'normal', cfopInternal: '5102' }] as never, approximateTaxes: tabela });
    const item = { itemId: 'linha-1', group: 'produto', gaps: [], unitCents: 1_000, quantity: '1', discountCents: 0, ncm: '94036000', identity: null };
    const origem = { kind: 'pdv', id: 'x', factDate: DIA, payload: { origin: { items: [item], recipient: null, installments: [], paymentMethods: [], freightCents: 0, otherCents: 0 } } };
    const emitir = async (instante: string) => (await compositor.compose({}, { scope: {}, actorId: 'a', origin: origem, type: 'nfce', purpose: 'normal',
      establishmentId: doc.estabelecimento.id, knownAt: new Date(instante) } as never)).document as Json;
    // 01/01 02:59 em UTC ainda é 31/12 na loja: a tabela vale até o fim do dia dela.
    expect((await emitir('2027-01-01T02:59:00Z')).tributosAproximados?.fonte).toBe('SINTETICA 1.A');
    expect(await emitir('2027-01-01T03:00:00Z')).not.toHaveProperty('tributosAproximados');
  });
});
