import { describe, expect, it } from 'vitest';

import { returnedShare, solveInclusive, solveLines, solveOnTop, splitNet } from '../api/src/fiscal/price-composition/index.js';
import { allocateHeader } from '../api/src/fiscal/tax-engine/index.js';

import type { EvaluateLine, SolvedLine } from '../api/src/fiscal/price-composition/index.js';

/*
 * R27-A2 (REQ-R27-006 a 009): o que vale para QUALQUER preço, não só para os exemplos.
 *
 * O avaliador é escrito aqui, à parte do motor (alíquotas SINTETICO de ICMS, ISS, DIFAL e FCP), e o esperado de cada
 * propriedade também: soma, desvio e o melhor valor por varredura de força bruta. O sorteio tem semente fixa, então uma
 * falha se repete igual.
 */

const M = 1_000_000n;
function par(n: bigint): bigint {
  const q = n / M;
  const r = (n % M) * 2n;
  return r > M || (r === M && q % 2n === 1n) ? q + 1n : q;
}

interface Aliquotas { dentro: readonly number[]; cbs: number; ibs: number; reducao?: number }

function regra({ dentro, cbs, ibs, reducao = 0 }: Aliquotas): EvaluateLine {
  const efetiva = (taxa: number) => par(BigInt(taxa) * BigInt(1_000_000 - reducao));
  const [aCbs, aIbs] = [efetiva(cbs), efetiva(ibs)];
  return (net) => {
    const s = BigInt(net);
    let base = s;
    for (const taxa of dentro) base -= par(s * BigInt(taxa));
    const peca = (taxa: bigint) => ({ baseCents: Number(base), ratePpm: Number(taxa), amountCents: Number(par(base * taxa)) });
    return { cbs: peca(aCbs), ibs_uf: peca(aIbs), ibs_mun: peca(aIbs) };
  };
}

/** Sorteio com semente (mulberry32): inteiro de `min` a `max`. */
function sorteio(semente: number) {
  let estado = semente >>> 0;
  return (min: number, max: number) => {
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return min + (((t ^ (t >>> 14)) >>> 0) % (max - min + 1));
  };
}

const TRIBUTOS = ['cbs', 'ibs_uf', 'ibs_mun'] as const;

/** Devolve o que está errado na linha, ou `null`. (Texto em vez de `expect` por caso: são milhões de casos.) */
function defeito(solved: SolvedLine, combinado: number, evaluate: EvaluateLine, residuo: 'tributo' | 'desconta'): string | null {
  const { netCents, payableCents, unadjustedCents, adjusted, taxes } = solved;
  const calculado = netCents === 0 ? null : evaluate(netCents);
  let soma = netCents;
  for (const kind of TRIBUTOS) {
    const valor = taxes[kind].amountCents;
    soma += valor;
    if (!Number.isSafeInteger(valor) || valor < 0) return `${kind} negativo ou quebrado: ${valor}`;
    const doMotor = calculado?.[kind].amountCents ?? 0;
    if (valor - doMotor !== (adjusted.includes(kind) ? 1 : 0)) return `${kind}: ${valor}, calculado ${doMotor}, ajustados ${adjusted.join()}`;
    // Desvio do valor EXATO (base × alíquota, sem arredondar) nunca passa de 1 centavo.
    const desvio = BigInt(valor) * M - BigInt(taxes[kind].baseCents) * BigInt(taxes[kind].ratePpm);
    if (desvio > M || desvio < -M) return `${kind}: mais de 1 centavo do valor exato`;
  }
  if (netCents < 0) return 'valor sem imposto negativo';
  if (soma !== payableCents) return `linhas somam ${soma}, cliente paga ${payableCents}`;
  if (residuo === 'tributo' && (payableCents !== combinado || unadjustedCents !== 0)) return `combinado ${combinado}, paga ${payableCents}`;
  if (residuo === 'desconta' && (payableCents > combinado || payableCents + unadjustedCents !== combinado || unadjustedCents > 3 || adjusted.length > 0)) {
    return `combinado ${combinado}, paga ${payableCents}, de fora ${unadjustedCents}`;
  }
  return null;
}

const CONFIGURACOES: ReadonlyArray<readonly [string, Aliquotas]> = [
  ['ICMS 18 %', { dentro: [180_000], cbs: 104_000, ibs: 500 }],
  ['ISS 5 %', { dentro: [50_000], cbs: 104_000, ibs: 500 }],
  ['ICMS 7 % + DIFAL 13,5 % + FCP 2 % (o total às vezes cai)', { dentro: [70_000, 135_000, 20_000], cbs: 104_000, ibs: 500 }],
  ['ICMS 20,5 %, redução de 60 %', { dentro: [205_000], cbs: 104_000, ibs: 500, reducao: 600_000 }],
];

describe('todos os preços de R$ 0,01 a R$ 2.000,00', () => {
  it.each(CONFIGURACOES)('%s: paga o combinado, no máximo 1 centavo por tributo, nada negativo', (_nome, aliquotas) => {
    const evaluate = regra(aliquotas);
    const contagem = [0, 0, 0, 0];
    for (let combinado = 1; combinado <= 200_000; combinado += 1) {
      const solved = solveInclusive(combinado, evaluate, 'tributo');
      const erro = defeito(solved, combinado, evaluate, 'tributo');
      if (erro) expect.fail(`combinado ${combinado}: ${erro}`);
      contagem[solved.adjusted.length]! += 1;
      if (combinado % 7 === 0) {
        const fora = defeito(solveInclusive(combinado, evaluate, 'desconta'), combinado, evaluate, 'desconta');
        if (fora) expect.fail(`desconta, combinado ${combinado}: ${fora}`);
      }
    }
    // Plano, seção 1, item 2 (refeito em Python): 184.145 fecham, 15.780 a 1 centavo, 75 a 2 centavos.
    if (aliquotas === CONFIGURACOES[0]![1]) expect(contagem).toEqual([184_145, 15_780, 75, 0]);
    expect(contagem[0]! + contagem[1]! + contagem[2]! + contagem[3]!).toBe(200_000);
  }, 120_000);
});

/** R-R27-B6-04: o serviço cobra o maior total exato que não passa do preço combinado, para QUALQUER preço. */
describe('serviço: todos os preços de R$ 0,01 a R$ 4.000,00, por alíquota de ISS', () => {
  const LIMITE = 400_000;
  it.each([20_000, 25_000, 30_000, 35_000, 40_000, 50_000])('ISS de %i ppm: o total exato mais próximo sem passar, até 3 centavos a menos, e ele mesmo fecha', (iss) => {
    const evaluate = regra({ dentro: [iss], cbs: 104_000, ibs: 500 });
    // Os totais que alguma nota dá, calculados de trás para a frente, sem o motor.
    const exato = new Uint8Array(LIMITE + 1);
    for (let net = 1; net <= LIMITE; net += 1) {
      const t = evaluate(net);
      const total = net + t.cbs.amountCents + t.ibs_uf.amountCents + t.ibs_mun.amountCents;
      if (total <= LIMITE) exato[total] = 1;
    }
    let maisProximo = 0;
    let semConta = 0;
    for (let combinado = 1; combinado <= LIMITE; combinado += 1) {
      if (exato[combinado]) maisProximo = combinado;
      else if (combinado >= 100) semConta += 1;
      const { payableCents, unadjustedCents } = solveInclusive(combinado, evaluate, 'desconta');
      if (payableCents !== maisProximo || unadjustedCents !== combinado - maisProximo || unadjustedCents > 3) expect.fail(`combinado ${combinado}: cobra ${payableCents}, o mais próximo é ${maisProximo}`);
      if (unadjustedCents > 0 && solveInclusive(payableCents, evaluate, 'desconta').payableCents !== payableCents) expect.fail(`${payableCents} não fecha sozinho`);
    }
    // Conferido à parte na revisão: 36.272 preços de R$ 1,00 a R$ 4.000,00 não têm conta com ISS de 5 %.
    if (iss === 50_000) expect(semConta).toBe(36_272);
    expect(semConta).toBeGreaterThan(0);
  }, 120_000);
});

describe('mercadoria (NF-e e NFC-e do caixa): todos os preços de R$ 0,01 a R$ 4.000,00, por alíquota de ICMS', () => {
  it.each([0, 40_000, 70_000, 120_000, 170_000, 180_000, 195_000, 205_000, 220_000, 250_000])('ICMS de %i ppm: o cliente paga exatamente o preço da prateleira', (icms) => {
    const evaluate = regra({ dentro: icms === 0 ? [] : [icms], cbs: 104_000, ibs: 500 });
    for (let combinado = 1; combinado <= 400_000; combinado += 1) {
      const erro = defeito(solveInclusive(combinado, evaluate, 'tributo'), combinado, evaluate, 'tributo');
      if (erro) expect.fail(`combinado ${combinado}: ${erro}`);
    }
  }, 120_000);
});

describe('a busca acha o mesmo que a força bruta', () => {
  it('em toda configuração: menor sobra possível e, no empate, o maior valor sem imposto', () => {
    const dado = sorteio(2701);
    const configuracoes: Aliquotas[] = [...CONFIGURACOES.map(([, a]) => a), { dentro: [180_000, 20_000], cbs: 104_000, ibs: 500 },
      { dentro: [170_000, 20_000, 16_500, 76_000], cbs: 88_000, ibs: 90_000 }, { dentro: [], cbs: 104_000, ibs: 500 }];
    for (let i = 0; i < 25; i += 1) {
      configuracoes.push({ dentro: Array.from({ length: dado(1, 4) }, () => dado(1, 120) * 1_000), cbs: dado(1, 1_200) * 100, ibs: dado(1, 1_000) * 100 });
    }
    for (const aliquotas of configuracoes) {
      const evaluate = regra(aliquotas);
      const LIMITE = 6_000;
      const melhor = new Map<number, number>();
      for (let s = 0; s <= LIMITE; s += 1) {
        const t = s === 0 ? null : evaluate(s);
        melhor.set(s + (t ? t.cbs.amountCents + t.ibs_uf.amountCents + t.ibs_mun.amountCents : 0), s);
      }
      let ultimo = 0;
      for (let combinado = 1; combinado <= LIMITE; combinado += 1) {
        if (melhor.has(combinado)) ultimo = combinado;
        const solved = solveInclusive(combinado, evaluate, 'desconta');
        if (solved.payableCents !== ultimo || solved.netCents !== melhor.get(ultimo)) {
          expect.fail(`${JSON.stringify(aliquotas)} combinado ${combinado}: achou ${solved.netCents} → ${solved.payableCents}; força bruta ${melhor.get(ultimo)} → ${ultimo}`);
        }
      }
    }
  }, 120_000);

  it('termina: no máximo 60 perguntas ao motor por linha, de 1 centavo ao maior inteiro seguro', () => {
    let maximo = 0;
    for (const [, aliquotas] of CONFIGURACOES) {
      const evaluate = regra(aliquotas);
      for (let combinado = 1; combinado < Number.MAX_SAFE_INTEGER; combinado = Math.min(Number.MAX_SAFE_INTEGER, combinado * 3 + 1)) {
        let perguntas = 0;
        solveInclusive(combinado, (net) => {
          perguntas += 1;
          if (!Number.isSafeInteger(net) || net < 1 || net > combinado) expect.fail(`perguntou fora da faixa: ${net}`);
          return evaluate(net);
        }, 'tributo');
        maximo = Math.max(maximo, perguntas);
      }
    }
    expect(maximo).toBeLessThanOrEqual(60);
  });

  it('motor que não segue padrão nenhum não prende a busca: responde ou recusa', () => {
    const dado = sorteio(99);
    for (let caso = 0; caso < 300; caso += 1) {
      const lixo = new Map<number, number>();
      let perguntas = 0;
      const evaluate: EvaluateLine = (net) => {
        perguntas += 1;
        if (!lixo.has(net)) lixo.set(net, dado(0, net));
        const zero = { baseCents: 0, ratePpm: 0, amountCents: 0 };
        return { cbs: { baseCents: lixo.get(net)!, ratePpm: 1_000_000, amountCents: lixo.get(net)! }, ibs_uf: zero, ibs_mun: zero };
      };
      try {
        expect(solveInclusive(dado(1, 1_000_000), evaluate, 'tributo').payableCents).toBeGreaterThan(0);
      } catch (error) {
        expect(error).toMatchObject({ code: 'PRICE_COMPOSITION_NOT_CLOSABLE' });
      }
      expect(perguntas).toBeLessThanOrEqual(100);
    }
  });
});

describe('vendas sorteadas: várias linhas, desconto, frete e reduções', () => {
  const ICMS = [0, 40_000, 70_000, 120_000, 170_000, 180_000, 195_000, 205_000, 220_000, 250_000];
  const ISS = [20_000, 27_900, 35_000, 50_000];
  const REDUCOES = [0, 300_000, 600_000, 1_000_000];

  it('20.000 vendas de R$ 0,01 a R$ 1.000.000,00 por linha: soma das linhas = total, nota fecha, nada negativo', async () => {
    const dado = sorteio(20270104);
    const visto = { ajustadas: 0, descontoTotal: 0, linhas: 0 };
    for (let venda = 0; venda < 20_000; venda += 1) {
      const servico = venda % 4 === 3;
      const n = dado(1, 6);
      // Grandeza sorteada antes do valor: preço pequeno aparece tanto quanto preço grande.
      const itens = Array.from({ length: n }, () => {
        const grossCents = dado(1, 10 ** dado(1, 8));
        const discountCents = dado(0, 9) === 0 ? grossCents : dado(0, 2) === 0 ? dado(0, grossCents) : 0;
        return { grossCents, discountCents };
      });
      const liquido = itens.reduce((soma, item) => soma + item.grossCents - item.discountCents, 0);
      const temPeso = liquido > 0;
      const header = { freightCents: !servico && temPeso ? dado(0, 5_000) : 0, insuranceCents: !servico && temPeso && dado(0, 3) === 0 ? dado(0, 900) : 0,
        otherCents: !servico && temPeso && dado(0, 3) === 0 ? dado(0, 900) : 0, discountCents: temPeso && dado(0, 1) === 0 ? dado(0, liquido) : 0 };
      const rateio = allocateHeader(itens, header);
      const linhas = itens.map((item, i) => {
        const r = rateio[i]!;
        const dentro = servico ? [ISS[dado(0, 3)]!] : dado(0, 5) === 0 ? [70_000, 135_000, 20_000] : [ICMS[dado(0, 9)]!];
        const partes = { productCents: item.grossCents, discountCents: item.discountCents + r.discountCents, freightCents: r.freightCents, insuranceCents: r.insuranceCents, otherCents: r.otherCents };
        return { partes, evaluate: regra({ dentro, cbs: 104_000, ibs: 500, reducao: REDUCOES[dado(0, 3)]! }),
          combinado: partes.productCents - partes.discountCents + partes.freightCents + partes.insuranceCents + partes.otherCents };
      });
      const total = liquido - header.discountCents + header.freightCents + header.insuranceCents + header.otherCents;
      const falha = (texto: string) => expect.fail(`venda ${venda}: ${texto} ${JSON.stringify({ itens, header })}`);
      const residuo = servico && venda % 8 === 7 ? 'desconta' : 'tributo';
      const solved = await solveLines(linhas.map((l) => l.combinado), async (pedidos) => pedidos.map((p) => linhas[p.index]!.evaluate(p.netCents)), { mode: 'inclui', residue: residuo });
      let paga = 0;
      let deFora = 0;
      for (const [i, linha] of linhas.entries()) {
        const s = solved[i]!;
        const erro = defeito(s, linha.combinado, linha.evaluate, residuo);
        if (erro) falha(`linha ${i}: ${erro}`);
        const nota = splitNet({ netCents: s.netCents, agreedCents: linha.combinado, ...linha.partes });
        if (nota.productCents - nota.discountCents + nota.freightCents + nota.insuranceCents + nota.otherCents !== s.netCents || nota.totalCents !== s.netCents) falha(`linha ${i}: a nota não soma o valor sem imposto`);
        if ([nota.productCents, nota.discountCents, nota.freightCents, nota.insuranceCents, nota.otherCents].some((v) => !Number.isSafeInteger(v) || v < 0)) falha(`linha ${i}: parte negativa`);
        if (nota.discountCents > nota.productCents) falha(`linha ${i}: desconto maior que o produto`);
        if (nota.productCents === 0) falha(`linha ${i}: produto com valor zero na nota`);
        if (Object.entries(linha.partes).some(([nome, valor]) => nota[nome as keyof typeof linha.partes] > valor)) falha(`linha ${i}: parte sem imposto maior que a parte com imposto`);
        paga += s.payableCents;
        deFora += s.unadjustedCents;
        visto.ajustadas += s.adjusted.length > 0 ? 1 : 0;
        visto.descontoTotal += linha.combinado === 0 ? 1 : 0;
        visto.linhas += 1;
      }
      if (paga + deFora !== total) falha(`cliente paga ${paga}, combinado ${total}`);
    }
    // O sorteio passou pelos casos difíceis.
    expect(visto.linhas).toBeGreaterThan(60_000);
    expect(visto.ajustadas).toBeGreaterThan(1_000);
    expect(visto.descontoTotal).toBeGreaterThan(1_000);
  }, 120_000);

  it('em lote e linha a linha dão o mesmo resultado; em lote o motor é chamado poucas vezes', async () => {
    const dado = sorteio(7);
    const evaluate = regra({ dentro: [180_000], cbs: 104_000, ibs: 500 });
    const combinados = Array.from({ length: 200 }, () => dado(1, 10_000_000));
    let chamadas = 0;
    const lote = await solveLines(combinados, async (pedidos) => {
      chamadas += 1;
      return pedidos.map((p) => evaluate(p.netCents));
    }, { mode: 'inclui', residue: 'tributo' });
    expect(lote).toEqual(combinados.map((valor) => solveInclusive(valor, evaluate, 'tributo')));
    expect(chamadas).toBeLessThanOrEqual(40);
    expect(await solveLines(combinados, async (pedidos) => pedidos.map((p) => evaluate(p.netCents)), { mode: 'sem', residue: 'tributo' }))
      .toEqual(combinados.map((valor) => solveOnTop(valor, evaluate)));
  });

  it('modo "sem": as partes da nota ficam iguais às combinadas', () => {
    const dado = sorteio(31);
    for (let i = 0; i < 5_000; i += 1) {
      const productCents = dado(1, 1_000_000);
      const partes = { productCents, discountCents: dado(0, productCents), freightCents: dado(0, 9_000), insuranceCents: dado(0, 90), otherCents: dado(0, 900) };
      const combinado = partes.productCents - partes.discountCents + partes.freightCents + partes.insuranceCents + partes.otherCents;
      expect(splitNet({ netCents: combinado, agreedCents: combinado, ...partes })).toEqual({ ...partes, totalCents: combinado });
    }
  });
});

describe('devolver tudo aos pedaços sempre fecha o original', () => {
  it('10.000 vendas, qualquer divisão da quantidade', () => {
    const dado = sorteio(1907);
    for (let caso = 0; caso < 10_000; caso += 1) {
      const original = { netCents: dado(0, 10 ** dado(1, 9)), icmsCents: dado(0, 90_000), baseCents: dado(0, 90_000), cbsCents: dado(0, 90_000), ibsUfCents: dado(0, 90), ibsMunCents: dado(0, 90) };
      const vendido = dado(1, 50_000);
      const soma: Record<string, number> = {};
      let antes = 0;
      while (antes < vendido) {
        const agora = dado(0, 3) === 0 ? vendido - antes : dado(1, vendido - antes);
        const parte = returnedShare(original, vendido, antes, agora);
        for (const [nome, valor] of Object.entries(parte)) {
          if (!Number.isSafeInteger(valor) || valor < 0) expect.fail(`caso ${caso}: ${nome} = ${valor}`);
          soma[nome] = (soma[nome] ?? 0) + valor;
        }
        if (parte.payableCents !== parte.netCents + parte.cbsCents + parte.ibsUfCents + parte.ibsMunCents) expect.fail(`caso ${caso}: a parte não soma`);
        antes += agora;
      }
      expect(soma).toEqual({ ...original, payableCents: original.netCents + original.cbsCents + original.ibsUfCents + original.ibsMunCents });
    }
  });
});
