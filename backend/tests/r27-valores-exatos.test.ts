import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * R27-K1 (REQ-R27-001 a 003): a tabela de valores exatos da linha R27 e a ADR-0012.
 *
 * Tudo aqui é conferido por soma, multiplicação e divisão escritas NESTE arquivo. Nada do motor nem da composição de preço
 * é importado, para que um erro de lá não se esconda aqui. Alíquotas de ICMS, ISS, DIFAL e FCP: SINTETICO.
 * O arquivo é gerado por `evidencias/R27/K1/gerar-valores.py`, que também não usa código do DZ23.
 */

const raiz = (caminho: string) => fileURLToPath(new URL(`../../${caminho}`, import.meta.url));
const ler = (caminho: string) => readFileSync(raiz(caminho), 'utf8');

type Tributo = 'cbs' | 'ibs_uf' | 'ibs_mun';
type Valores = Record<Tributo, number>;
interface Linha {
  modo: 'sem' | 'inclui'; residuo: 'tributo' | 'desconta'; combinadoCents: number; dentroPpm: number[]; aliquotasPpm: Valores;
  semImpostoCents: number; dentroCents: number[]; baseCents: number; calculadoCents: Valores; tributoCents: Valores;
  ajustados: Tributo[]; pagaCents: number; foraCents: number;
}
interface Nota { vProdCents: number; vDescCents: number; vFreteCents: number }
interface Caso {
  caso: string; base?: string; linhas?: Linha[]; linhasSem?: Linha[]; nota?: Nota[]; totalCents?: number; parcelasCents?: number[];
  pagosCents?: number[]; baixasCents?: Array<[number, number]>; restaCents?: number; titulo?: Record<string, number>; nfeCents?: number; nfseCents?: number;
  vendidas?: number; devolucoes?: Array<Record<string, number>>; estornos?: Array<Record<string, unknown>>; fechamentos?: Array<Record<string, unknown>>;
  competencias?: Array<Record<string, unknown>>; pagaCents?: number; percentualPpm?: number; bases?: Array<Record<string, number | string>>;
  recebido?: { dinheiroCents: number; pixCents: number }; trocoCents?: number; vNFCents?: number; vNFTotCents?: number; saldoCents?: number;
  saldoPartesCents?: [number, number]; receitaCents?: number; cmvCents?: number; lucroBrutoCents?: number; margemBp?: number;
  conferencias?: Array<{ base: string; notaCents: number; recebidoCents: number; pendenteCents: number }>; fatos?: Array<Record<string, unknown>>;
  produtosCents?: number[]; rateioDescontoCents?: number[]; rateioFreteCents?: number[]; itens?: Record<string, number>;
  vendaCents?: number; abateCents?: number; cbsIbsPorForaCents?: number; vendaEm?: string; devolucaoEm?: string;
}
interface Tabela { formato: string; SINTETICO: boolean; premissa: string; fontes: Array<{ tributo: string; ppm: number; sha256: string }>; casos: Record<string, Caso> }

const TABELA = 'backend/tests/fixtures/reforma-2027/valores.SINTETICO.json';
const tabela = JSON.parse(ler(TABELA)) as Tabela;
const casos = tabela.casos;
const TRIBUTOS: readonly Tributo[] = ['cbs', 'ibs_uf', 'ibs_mun'];
const soma = (valores: readonly number[]) => valores.reduce((total, valor) => total + valor, 0);
const caso = (id: string): Caso => {
  const achado = casos[id];
  if (!achado) throw new Error(`caso ${id} ausente da tabela`);
  return achado;
};
const linhaDe = (id: string, indice = 0): Linha => {
  const linha = caso(id).linhas?.[indice];
  if (!linha) throw new Error(`linha ${indice} ausente do caso ${id}`);
  return linha;
};
const tributosDe = (linha: Linha) => soma(TRIBUTOS.map((tributo) => linha.tributoCents[tributo]));

/** NBR 5891 com inteiros: empate exato vai para o par. */
function divide(numerador: number, denominador: number): number {
  const [n, d] = [BigInt(numerador), BigInt(denominador)];
  const inteiro = n / d;
  const dobro = (n % d) * 2n;
  return Number(dobro > d || (dobro === d && inteiro % 2n === 1n) ? inteiro + 1n : inteiro);
}
const imposto = (base: number, ppm: number) => divide(base * ppm, 1_000_000);

function contaDe(semImposto: number, linha: Linha) {
  const dentro = linha.dentroPpm.map((ppm) => imposto(semImposto, ppm));
  const base = semImposto - soma(dentro);
  const tributos = TRIBUTOS.map((tributo) => imposto(base, linha.aliquotasPpm[tributo]));
  return { dentro, base, tributos, paga: semImposto + soma(tributos) };
}

/** Maior resto; empate no menor índice. */
function rateia(total: number, pesos: readonly number[]): number[] {
  const inteiro = soma(pesos);
  const partes = pesos.map((peso) => Math.floor((total * peso) / inteiro));
  const ordem = pesos.map((peso, i) => ({ i, resto: (total * peso) % inteiro })).sort((a, b) => b.resto - a.resto || a.i - b.i);
  const falta = total - soma(partes);
  for (const { i } of ordem.slice(0, falta)) partes[i] = (partes[i] ?? 0) + 1;
  return partes;
}

function baixas(pesos: readonly number[], pagos: readonly number[]): number[][] {
  let acumulado = 0;
  let antes = pesos.map(() => 0);
  return pagos.map((pago) => {
    acumulado += pago;
    const agora = rateia(acumulado, pesos);
    const parte = agora.map((valor, i) => valor - (antes[i] ?? 0));
    antes = agora;
    return parte;
  });
}

const todasAsLinhas = Object.entries(casos).flatMap(([id, dados]) =>
  [...(dados.linhas ?? []), ...(dados.linhasSem ?? [])].map((linha, i) => [`${id} linha ${i + 1}`, linha] as const));

describe('arquivo da tabela', () => {
  it('traz V01 a V33 do plano e V34 a V40 da R-27-09, marcado como SINTETICO', () => {
    expect(Object.keys(casos)).toEqual(Array.from({ length: 40 }, (_, i) => `V${String(i + 1).padStart(2, '0')}`));
    expect(tabela).toMatchObject({ formato: 'dz23-r27-valores/1', SINTETICO: true });
  });

  it('CBS e IBS cheios são os das fontes: 10,5 % menos 0,1 ponto, e 0,05 % mais 0,05 %', () => {
    expect(tabela.fontes.map(({ tributo, ppm }) => [tributo, ppm])).toEqual([['cbs', 105_000 - 1_000], ['ibs_uf e ibs_mun', 500]]);
    for (const { sha256 } of tabela.fontes) expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(linhaDe('V01').aliquotasPpm).toEqual({ cbs: 104_000, ibs_uf: 500, ibs_mun: 500 });
  });

  it('diz que a base do ICMS da tabela não inclui CBS e IBS, porque há estado que entende o contrário', () => {
    expect(tabela.premissa).toContain('NÃO inclui CBS nem IBS');
  });

  it('este teste não importa nada do servidor', () => {
    const importados = [...ler('backend/tests/r27-valores-exatos.test.ts').matchAll(/^import .* from '([^']+)';$/gm)].map(([, de]) => de);
    expect(importados).toEqual(['node:fs', 'node:url', 'vitest']);
  });
});

describe('cada linha da tabela, conferida à parte', () => {
  it.each(todasAsLinhas)('%s: impostos, base e total', (_nome, linha) => {
    const conta = contaDe(linha.semImpostoCents, linha);
    expect(linha.dentroCents).toEqual(conta.dentro);
    expect(linha.baseCents).toBe(conta.base);
    expect(TRIBUTOS.map((tributo) => linha.calculadoCents[tributo])).toEqual(conta.tributos);
    expect(linha.pagaCents).toBe(linha.semImpostoCents + tributosDe(linha));
    for (const tributo of TRIBUTOS) {
      expect(linha.tributoCents[tributo] - linha.calculadoCents[tributo]).toBe(linha.ajustados.includes(tributo) ? 1 : 0);
      // A NT 2025.002 aceita 0,01 de diferença do valor exato (UB35-10, UB54-10 e UB67-10).
      expect(Math.abs(linha.tributoCents[tributo] * 1_000_000 - linha.baseCents * linha.aliquotasPpm[tributo])).toBeLessThanOrEqual(1_000_000);
    }
    if (linha.modo === 'sem') {
      expect(linha).toMatchObject({ semImpostoCents: linha.combinadoCents, ajustados: [], foraCents: 0 });
    } else {
      expect(linha.pagaCents + linha.foraCents).toBe(linha.combinadoCents);
      expect(linha.residuo === 'tributo' ? linha.foraCents : linha.ajustados.length).toBe(0);
    }
  });

  it.each(todasAsLinhas.filter(([, linha]) => linha.modo === 'inclui'))('%s: não existe valor sem imposto melhor', (_nome, linha) => {
    let melhor = { sobra: Number.POSITIVE_INFINITY, semImposto: -1 };
    for (let semImposto = 0; semImposto <= linha.combinadoCents; semImposto += 1) {
      const sobra = linha.combinadoCents - contaDe(semImposto, linha).paga;
      if (sobra >= 0 && sobra <= melhor.sobra) melhor = { sobra, semImposto }; // empate: o maior valor sem imposto
    }
    expect(melhor).toEqual({ sobra: linha.ajustados.length + linha.foraCents, semImposto: linha.semImpostoCents });
  });

  it('o centavo vai para o tributo que mais perdeu no arredondamento, não para o maior resto ao pé da letra', () => {
    for (const [nome, linha] of todasAsLinhas.filter(([, { ajustados }]) => ajustados.length > 0)) {
      const perda = (tributo: Tributo) => linha.baseCents * linha.aliquotasPpm[tributo] - linha.calculadoCents[tributo] * 1_000_000;
      const ordem = [...TRIBUTOS].sort((a, b) => perda(b) - perda(a) || TRIBUTOS.indexOf(a) - TRIBUTOS.indexOf(b));
      expect([...linha.ajustados].sort(), nome).toEqual(ordem.slice(0, linha.ajustados.length).sort());
    }
    // Na V03 o resto da divisão da CBS (0,496) é menor que o do IBS (0,887), mas o IBS já foi arredondado para cima.
    expect(linhaDe('V03')).toMatchObject({ baseCents: 3_774, ajustados: ['cbs'] });
    expect([(3_774 * 104_000) % 1_000_000, (3_774 * 500) % 1_000_000]).toEqual([496_000, 887_000]);
  });
});

describe('três impostos na base: ICMS, DIFAL e FCP (R-27-09)', () => {
  it('V36: o valor sem imposto sobe 1 centavo e o total cai 1 centavo', () => {
    const [antes, depois] = [linhaDe('V36', 0), linhaDe('V36', 1)];
    expect(depois.semImpostoCents - antes.semImpostoCents).toBe(1);
    expect(depois.pagaCents - antes.pagaCents).toBe(-1);
  });

  it('V37: o maior valor que não passa do combinado deixaria 1 centavo; o vizinho fecha exato', () => {
    const linha = linhaDe('V37');
    expect(linha).toMatchObject({ combinadoCents: 18_140, semImpostoCents: 16_774, pagaCents: 18_140, ajustados: [] });
    expect(contaDe(16_775, linha).paga).toBe(18_139);
    expect(contaDe(16_776, linha).paga).toBeGreaterThan(18_140);
  });

  it('V38 e V40: o mesmo preço fecha com 2 centavos nos tributos ou sai 2 centavos mais barato', () => {
    expect(linhaDe('V38')).toMatchObject({ pagaCents: linhaDe('V38').combinadoCents, foraCents: 0 });
    expect(linhaDe('V38').ajustados).toHaveLength(2);
    expect(linhaDe('V40')).toMatchObject({ combinadoCents: linhaDe('V38').combinadoCents, foraCents: 2, ajustados: [] });
  });
});

describe('desconto e frete por linha', () => {
  it('V05 e V06: o valor combinado sai dos itens, dos descontos e do frete', () => {
    for (const id of ['V05', 'V06']) {
      const { quantidade = 0, unitarioCents = 0, descontoLinhaCents = 0, descontoVendaCents = 0, freteCents = 0 } = caso(id).itens ?? {};
      expect(descontoVendaCents).toBe(divide((quantidade * unitarioCents - descontoLinhaCents) * 10, 100));
      expect(linhaDe(id).combinadoCents).toBe(quantidade * unitarioCents - descontoLinhaCents - descontoVendaCents + freteCents);
    }
  });

  it('V12 e V13: rateio pelo maior resto', () => {
    const v12 = caso('V12');
    expect(v12.rateioDescontoCents).toEqual(rateia(10_000, v12.produtosCents ?? []));
    expect(v12.rateioFreteCents).toEqual(rateia(1_000, v12.produtosCents ?? []));
    expect(caso('V13').rateioFreteCents).toEqual([334, 333, 333]);
    for (const { linhas = [], linhasSem = [], produtosCents = [], rateioDescontoCents = [], rateioFreteCents = [] } of [v12, caso('V13')]) {
      const combinado = produtosCents.map((valor, i) => valor - (rateioDescontoCents[i] ?? 0) + (rateioFreteCents[i] ?? 0));
      expect(linhas.map((linha) => linha.combinadoCents)).toEqual(combinado);
      expect(linhasSem.map((linha) => linha.combinadoCents)).toEqual(combinado);
    }
  });

  it('a nota fecha: produto menos desconto mais frete é o valor sem imposto da linha', () => {
    const produtos: Record<string, Array<[number, number, number]>> = { V05: [[100_000, 14_500, 3_000]], V12: [[50_000, 5_000, 500], [30_000, 3_000, 300], [20_000, 2_000, 200]] };
    for (const [id, linhas] of Object.entries(produtos)) {
      linhas.forEach(([produto, desconto, frete], i) => {
        const { semImpostoCents, combinadoCents } = linhaDe(id, i);
        const vDesc = divide(desconto * semImpostoCents, combinadoCents);
        const [vProd, vFrete] = rateia(semImpostoCents + vDesc, [produto, frete]);
        expect(caso(id).nota?.[i]).toEqual({ vProdCents: vProd, vDescCents: vDesc, vFreteCents: vFrete });
        expect((vProd ?? 0) - vDesc + (vFrete ?? 0)).toBe(semImpostoCents);
      });
    }
  });
});

describe('título, parcelas, baixas e devolução', () => {
  const partes = (id: string): [number, number] => [linhaDe(id).semImpostoCents, tributosDe(linhaDe(id))];

  it.each(['V14', 'V15'])('%s: a 1ª parcela leva o resto e cada baixa separa receita e tributo', (id) => {
    const { base = '', totalCents = 0, parcelasCents = [], baixasCents } = caso(id);
    const parcela = Math.floor(totalCents / 3);
    expect(totalCents).toBe(linhaDe(base).pagaCents);
    expect(parcelasCents).toEqual([totalCents - 2 * parcela, parcela, parcela]);
    expect(baixasCents).toEqual(baixas(partes(base), parcelasCents));
    expect(soma((baixasCents ?? []).map(([receita]) => receita))).toBe(partes(base)[0]);
  });

  it('V16, V28 e V29: sinal, pagamento a menor e renegociação', () => {
    const [v16, v28, v29] = [caso('V16'), caso('V28'), caso('V29')];
    expect(v16.baixasCents).toEqual(baixas(partes('V02'), [30_000]));
    expect(v16.restaCents).toBe(100_000 - 30_000);
    expect(v28.baixasCents).toEqual(baixas(partes('V02'), [40_000]));
    const [receita, tributo] = v28.baixasCents?.[0] ?? [0, 0];
    expect(v28.saldoPartesCents).toEqual([partes('V02')[0] - receita, partes('V02')[1] - tributo]);
    expect(soma(v28.saldoPartesCents ?? [])).toBe(v28.saldoCents);
    expect(v29.baixasCents).toEqual(baixas(v28.saldoPartesCents ?? [], v29.parcelasCents ?? []));
  });

  it.each(['V17', 'V18'])('%s: o título é produtos, serviços e tributos, e as duas notas somam o título', (id) => {
    const { base = '', titulo = {}, nfeCents = 0, nfseCents = 0 } = caso(id);
    const [produto, servico] = [linhaDe(base), linhaDe(id)];
    expect(titulo).toEqual({ totalCents: produto.pagaCents + servico.pagaCents, produtosCents: produto.semImpostoCents,
      servicosCents: servico.semImpostoCents, tributosCents: tributosDe(produto) + tributosDe(servico) });
    expect(titulo.totalCents).toBe((titulo.produtosCents ?? 0) + (titulo.servicosCents ?? 0) + (titulo.tributosCents ?? 0));
    expect([nfeCents, nfseCents]).toEqual([produto.pagaCents, servico.pagaCents]);
  });

  it.each(['V19', 'V20'])('%s: devolver aos pedaços pelo acumulado fecha a venda', (id) => {
    const { base = '', vendidas = 0, devolucoes = [] } = caso(id);
    const { semImpostoCents, tributoCents, pagaCents } = linhaDe(base);
    const inteiro = [semImpostoCents, ...TRIBUTOS.map((tributo) => tributoCents[tributo])];
    devolucoes.forEach((devolucao, i) => {
      const parte = inteiro.map((valor) => divide(valor * (i + 1), vendidas) - divide(valor * i, vendidas));
      const [semImposto, cbs, ibsUf, ibsMun] = parte;
      expect(devolucao).toEqual({ abateCents: soma(parte), semImpostoCents: semImposto, cbsCents: cbs, ibsUfCents: ibsUf, ibsMunCents: ibsMun });
    });
    expect(devolucoes).toHaveLength(vendidas);
    expect(soma(devolucoes.map(({ abateCents = 0 }) => abateCents))).toBe(pagaCents);
  });

  it('V21: cancelar estorna tudo', () => {
    expect(caso('V21').estornos).toEqual(['V01', 'V02'].map((base) =>
      ({ base, estornaCents: linhaDe(base).pagaCents, tributosEstornadosCents: tributosDe(linhaDe(base)), saldoTributosCents: 0 })));
  });
});

describe('virada do ano, ordem de serviço, caixa, comissão e margem', () => {
  it('V22 e V23: fato de 2026 não tem composição; o de 2027 tem, e o cliente paga o mesmo', () => {
    expect(caso('V22').fechamentos).toEqual([{ fatoEm: '2026-12-31', composicao: null, pagaCents: 100_000 }, { fatoEm: '2027-01-04', composicao: 'V02', pagaCents: linhaDe('V02').pagaCents }]);
    expect(caso('V23').competencias).toEqual([{ competencia: '2026-12', composicao: null, boletoCents: 150_000 }, { competencia: '2027-01', composicao: 'V10', boletoCents: linhaDe('V10').pagaCents }]);
  });

  it('V24 e V25: a ordem de serviço paga a soma das linhas', () => {
    expect([caso('V24').pagaCents, caso('V25').pagaCents]).toEqual([50_000, 54_578]);
    for (const id of ['V24', 'V25']) expect(soma((caso(id).linhas ?? []).map((linha) => linha.pagaCents))).toBe(caso(id).pagaCents);
  });

  it('V26: comissão sobre o combinado e sobre o valor sem CBS e IBS', () => {
    const { percentualPpm = 0, bases = [] } = caso('V26');
    for (const { base, combinadoCents, comissaoCombinadoCents, semCbsIbsCents, comissaoSemCbsIbsCents } of bases) {
      const linha = linhaDe(String(base));
      expect([combinadoCents, semCbsIbsCents]).toEqual([linha.combinadoCents, linha.semImpostoCents]);
      expect([comissaoCombinadoCents, comissaoSemCbsIbsCents]).toEqual([imposto(linha.combinadoCents, percentualPpm), imposto(linha.semImpostoCents, percentualPpm)]);
    }
    expect(bases).toHaveLength(2);
  });

  it('V27: troco, vNF e vNFTot do caixa', () => {
    const { linhas = [], recebido = { dinheiroCents: 0, pixCents: 0 }, trocoCents, vNFCents, vNFTotCents } = caso('V27');
    expect(vNFCents).toBe(soma(linhas.map((linha) => linha.semImpostoCents)));
    expect(vNFTotCents).toBe(8_995 + 19_990);
    expect(trocoCents).toBe(recebido.dinheiroCents + recebido.pixCents - (vNFTotCents ?? 0));
  });

  it('V30 e V31: margem sobre a receita sem imposto; conferência contra o total com imposto', () => {
    const { receitaCents = 0, cmvCents = 0, lucroBrutoCents, margemBp } = caso('V30');
    expect(receitaCents).toBe(linhaDe('V02').semImpostoCents);
    expect([lucroBrutoCents, margemBp]).toEqual([receitaCents - cmvCents, divide((receitaCents - cmvCents) * 10_000, receitaCents)]);
    const conferencias = caso('V31').conferencias ?? [];
    for (const { base, notaCents, recebidoCents, pendenteCents } of conferencias) expect([notaCents, pendenteCents]).toEqual([linhaDe(base).pagaCents, notaCents - recebidoCents]);
    expect(conferencias.map(({ pendenteCents }) => pendenteCents)).toEqual([0, 8_610, 0]);
  });

  it('V32 e V33: guia única, MEI e devolução de venda de 2026 não somam nada', () => {
    const fatos = caso('V32').fatos ?? [];
    expect(fatos).toHaveLength(4);
    for (const fato of fatos) expect(fato).toMatchObject({ pagaCents: 100_000, composicao: null, informaGIBSCBS: false });
    expect(fatos.filter(({ crt }) => crt === 4).every(({ informaIBSCBS }) => informaIBSCBS === false)).toBe(true);
    expect(caso('V33')).toMatchObject({ vendaCents: 100_000, abateCents: 100_000, cbsIbsPorForaCents: 0 });
  });
});

describe('ADR-0012 (REQ-R27-002)', () => {
  const ADR = 'docs/adr/ADR-0012-preco-e-tributos-por-fora.md';

  it('existe, está no índice e cita as decisões R-27-01 a R-27-14', () => {
    expect(existsSync(raiz(ADR)), ADR).toBe(true);
    expect(ler('docs/adr/README.md')).toContain('](ADR-0012-preco-e-tributos-por-fora.md)');
    const texto = ler(ADR);
    for (let i = 1; i <= 14; i += 1) expect(texto).toContain(`R-27-${String(i).padStart(2, '0')}`);
  });

  it('a ADR-0004 avisa que carregar a regra não basta para vender', () => {
    expect(ler('docs/adr/ADR-0004-motor-tributario-bitemporal.md')).toMatch(/carregar a regra[^.]*não basta[\s\S]{0,400}ADR-0012/i);
  });

  it('os totais citados na ADR são os da tabela', () => {
    const reais = (cents: number) => (cents / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2 });
    const linhas = ler(ADR).split('\n');
    for (const id of ['V01', 'V02', 'V03', 'V09', 'V37', 'V38', 'V40']) {
      const citada = linhas.find((linha) => linha.startsWith(`| ${id} |`));
      const { combinadoCents, semImpostoCents, pagaCents } = linhaDe(id);
      expect(citada?.split('|').map((celula) => celula.trim()).slice(3, 6), id).toEqual([combinadoCents, semImpostoCents, pagaCents].map(reais));
    }
  });
});
