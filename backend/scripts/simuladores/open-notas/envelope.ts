/**
 * F4-D3b, refeito na R27-B0 (R-27-20): o lado do `open_notas_br` no simulador, no formato que o emissor PUBLICA.
 *
 *  - o corpo passa primeiro pelo contrato guardado (`contrato/validar.ts`): o que o contrato recusa, o simulador recusa, com o
 *    mesmo 422 de formato do emissor (`detail` = lista de campos, sem `codigo`);
 *  - depois, as conferências que o emissor faz e RECUSA (nunca corrige): totais = soma exata dos itens, total zerado que nenhum
 *    item soma, valor = NBR 5891(base × alíquota) e regras do leiaute. Dinheiro chega em centavos (`_cents`) na NF-e, NFC-e, DC-e,
 *    NFCom e NFGas, e em texto decimal no transporte e na NFS-e: as contas aqui são em centavos inteiros nos dois casos.
 *
 * Implementação à parte do adaptador do DZ23 (só a regra de arredondamento é a mesma, `taxOf` da A6).
 */
import { createHash } from 'node:crypto';

import { taxOf } from '../../../shared/src/fiscal-math.js';
import { problemasDoPedido, type ProblemaDeContrato } from './contrato/validar.js';

export type Detalhe = Record<string, string | number | boolean | null>;

export class Recusa extends Error {
  constructor(readonly status: number, readonly codigo: string, readonly mensagem: string, readonly detalhes: Detalhe[] = [], readonly extra: Record<string, unknown> = {}) {
    super(`${codigo}: ${mensagem}`);
  }
}

/** Recusa de formato (422 do contrato): `detail` é a lista de campos e não há `codigo`, como no emissor. */
export class RecusaDeFormato extends Error {
  constructor(readonly campos: ProblemaDeContrato[]) {
    super(`pedido fora do contrato publicado: ${campos.slice(0, 5).map((item) => `${item.loc.join('.')} (${item.msg})`).join('; ')}`);
  }
}

export function ehObjeto(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REFERENCIA = /^[A-Za-z0-9]{32}$/u;

export function referenciaValida(value: unknown): value is string {
  return typeof value === 'string' && REFERENCIA.test(value);
}

/** Hash canônico do corpo (chaves ordenadas), para a idempotência (ONB-021). */
export function hashCanonico(value: unknown): string {
  const canon = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canon);
    if (ehObjeto(item)) return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canon(item[key])]));
    return item;
  };
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

/** O corpo contra o contrato publicado; problema → 422 de formato. */
export function conferirContrato(metodo: string, caminho: string, corpo: unknown): void {
  const problemas = problemasDoPedido(metodo, caminho, corpo);
  if (problemas.length > 0) throw new RecusaDeFormato(problemas);
}

/** Valores num caminho (`*` = todo filho objeto; `X*` = filhos com prefixo; listas atravessadas). */
export function pegar(raiz: unknown, caminho: string): unknown[] {
  let atual: unknown[] = [raiz];
  for (const parte of caminho.split('.')) {
    const proximo: unknown[] = [];
    const visitar = (no: unknown): void => {
      if (Array.isArray(no)) {
        no.forEach(visitar);
        return;
      }
      if (!ehObjeto(no)) return;
      if (parte.endsWith('*')) {
        const prefixo = parte.slice(0, -1);
        for (const [chave, filho] of Object.entries(no)) if (chave.startsWith(prefixo) && filho !== null && typeof filho === 'object') proximo.push(filho);
      } else if (Object.hasOwn(no, parte)) proximo.push(no[parte]);
    };
    atual.forEach(visitar);
    atual = proximo;
  }
  return atual.flatMap((item) => (Array.isArray(item) ? item : [item]));
}

/** Decimal em texto → inteiro com `casas` (centavos: 2; ppm de percentual: 4). Nunca ponto flutuante. */
function escalar(texto: string, casas: number): number | undefined {
  const achado = /^(\d+)(?:\.(\d+))?$/u.exec(texto);
  if (!achado) return undefined;
  const decimais = (achado[2] ?? '').replace(/0+$/u, '');
  return decimais.length > casas ? undefined : Number(`${achado[1]}${decimais.padEnd(casas, '0')}`);
}

/** Inteiro do campo: `_cents`/`_ppm` como veio; decimal em texto → centavos (`casas` 2) ou ppm (`casas` 4). */
function inteiro(valor: unknown, casas: 2 | 4): number | undefined {
  if (typeof valor === 'number') return valor;
  return typeof valor === 'string' ? escalar(valor, casas) : undefined;
}

const primeiro = (raiz: unknown, caminho: string, casas: 2 | 4): number | undefined => pegar(raiz, caminho).map((item) => inteiro(item, casas)).find((item) => item !== undefined);
const soma = (raiz: unknown, caminho: string): number => pegar(raiz, caminho).reduce<number>((total, item) => total + (inteiro(item, 2) ?? 0), 0);

/** Conferências do modelo (o que cada `modelos/*.ts` declara), nos caminhos do corpo público. */
export interface Conferencias {
  /** Além do que o contrato já exige (regra do leiaute): caminho e regra citada. */
  exigidos?: ReadonlyArray<readonly [caminho: string, regra: string]>;
  exigidosPorItem?: ReadonlyArray<readonly [caminho: string, regra: string, dispensa?: (corpo: Record<string, unknown>, pedidos: ReadonlySet<string>) => boolean]>;
  itens: string | null;
  somas: ReadonlyArray<readonly [total: string, item: string]>;
  /** Total que não pode vir (nem zerado) quando nenhum item tem o grupo (ONB-R27-13). */
  soComItem?: ReadonlyArray<readonly [total: string, grupoDoItem: string]>;
  formulas?: ReadonlyArray<{ total: string; mais: readonly string[]; menos: readonly string[] }>;
  /** `efetiva`: a alíquota que vale quando presente (redução, `gRed`). `tolerancia`: centavos aceitos de diferença. */
  aritmetica: ReadonlyArray<{ grupo: string; base: string; aliquota: string; valor: string; pularSe?: readonly string[]; efetiva?: string; tolerancia?: number }>;
  regrasPorItem?: ReadonlyArray<(item: Record<string, unknown>, indice: number) => Detalhe[]>;
  regrasDocumento?: ReadonlyArray<(corpo: Record<string, unknown>) => Detalhe[]>;
  /** Totais que não são soma simples de um campo: divergência sai como `TOTAL_DIVERGENTE`. */
  regrasTotais?: ReadonlyArray<(corpo: Record<string, unknown>) => Detalhe[]>;
}

const presente = (raiz: unknown, caminho: string) => pegar(raiz, caminho).some((item) => item !== null && item !== undefined && item !== '');

/** Recusa `REGRA_LEIAUTE`, `TOTAL_DIVERGENTE` ou `TRIBUTO_INCONSISTENTE` (422), sem numerar nem transmitir. */
export function conferir(corpo: Record<string, unknown>, regras: Conferencias, pedidos: ReadonlySet<string> = new Set()): void {
  const itens = regras.itens ? pegar(corpo, regras.itens).filter(ehObjeto) : [];
  const leiaute: Detalhe[] = (regras.exigidos ?? []).filter(([caminho]) => !presente(corpo, caminho)).map(([tag, regra]) => ({ tag, regra, esperado: 'informado', recebido: null }));
  itens.forEach((item, indice) => {
    for (const [tag, regra, dispensa] of regras.exigidosPorItem ?? []) if (!presente(item, tag) && !dispensa?.(corpo, pedidos)) leiaute.push({ item: indice + 1, tag, regra, esperado: 'informado', recebido: null });
    for (const regra of regras.regrasPorItem ?? []) leiaute.push(...regra(item, indice));
  });
  for (const regra of regras.regrasDocumento ?? []) leiaute.push(...regra(corpo));
  if (leiaute.length > 0) throw new Recusa(422, 'REGRA_LEIAUTE', `${leiaute.length} divergência(s); veja \`detalhes\``, leiaute);

  const totais: Detalhe[] = [];
  for (const [total, grupo] of regras.soComItem ?? []) {
    if (pegar(corpo, total).some((item) => item !== null && item !== undefined) && !itens.some((item) => presente(item, grupo))) totais.push({ tag: total, esperado: null, recebido: primeiro(corpo, total, 2) ?? 0 });
  }
  for (const [total, item] of regras.somas) {
    const esperado = itens.reduce((acc, it) => acc + soma(it, item), 0);
    const recebido = primeiro(corpo, total, 2);
    if (recebido === undefined && esperado === 0) continue;
    if (recebido !== esperado) totais.push({ tag: total, esperado, recebido: recebido ?? null, diferenca_cents: (recebido ?? 0) - esperado });
  }
  for (const formula of regras.formulas ?? []) {
    const recebido = primeiro(corpo, formula.total, 2);
    if (recebido === undefined) continue;
    const parcela = (caminhos: readonly string[]) => caminhos.reduce((acc, caminho) => acc + (primeiro(corpo, caminho, 2) ?? 0), 0);
    const esperado = parcela(formula.mais) - parcela(formula.menos);
    if (recebido !== esperado) totais.push({ tag: formula.total, esperado, recebido, diferenca_cents: recebido - esperado });
  }
  for (const regra of regras.regrasTotais ?? []) totais.push(...regra(corpo));
  if (totais.length > 0) throw new Recusa(422, 'TOTAL_DIVERGENTE', `${totais.length} divergência(s); veja \`detalhes\``, totais);

  const tributos: Detalhe[] = [];
  (itens.length > 0 ? itens : [corpo]).forEach((item, indice) => {
    for (const regra of regras.aritmetica) {
      for (const grupo of pegar(item, regra.grupo).filter(ehObjeto)) {
        if (regra.pularSe?.some((caminho) => presente(grupo, caminho))) continue;
        const base = primeiro(grupo, regra.base, 2);
        const aliquota = (regra.efetiva ? primeiro(grupo, regra.efetiva, 4) : undefined) ?? primeiro(grupo, regra.aliquota, 4);
        const valor = primeiro(grupo, regra.valor, 2);
        if (base === undefined || aliquota === undefined || valor === undefined || aliquota > 1_000_000) continue;
        const esperado = taxOf(base, aliquota);
        if (Math.abs(valor - esperado) > (regra.tolerancia ?? 0)) tributos.push({ item: indice + 1, tag: `${regra.grupo}/${regra.valor}`, esperado, recebido: valor });
      }
    }
  });
  if (tributos.length > 0) throw new Recusa(422, 'TRIBUTO_INCONSISTENTE', 'valor do tributo difere de base × alíquota (NBR 5891)', tributos);
}