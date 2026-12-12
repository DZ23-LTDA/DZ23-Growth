/**
 * F4-D3b: o lado do `open_notas_br` no simulador — validação do envelope v2 (ONB-010 a 015, ONB-020) e as conferências
 * da ONB-013 que o provedor faz e RECUSA (nunca corrige): unidades, totais = soma exata dos itens, valor = NBR 5891(base
 * × ppm). Implementação independente do adaptador do DZ23 (só a regra de arredondamento é a mesma, `taxOf` da A6), para
 * o teste de contrato pegar divergência entre os dois lados.
 */
import { createHash } from 'node:crypto';

import { taxOf } from '../../../shared/src/fiscal-math.js';

export type Detalhe = Record<string, string | number | boolean | null>;

export class Recusa extends Error {
  constructor(readonly status: number, readonly codigo: string, readonly mensagem: string, readonly detalhes: Detalhe[] = [], readonly extra: Record<string, unknown> = {}) {
    super(`${codigo}: ${mensagem}`);
  }
}

export function ehObjeto(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REFERENCIA = /^[A-Za-z0-9]{32}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DATA_HORA_COM_FUSO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const DEC = /^\d{1,15}(\.\d{1,10})?$/u;
const SEGREDO = /senha|password|token|api[_-]?key|pfx|segredo|secret|^csc$/iu;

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

/** Unidades da ONB-011 (o provedor recusa; o DZ23 já devia ter recusado antes). */
function unidades(value: unknown, caminho: string, out: Detalhe[], profundidade = 0): void {
  if (out.length >= 20 || profundidade > 14) return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => unidades(item, `${caminho}[${index}]`, out, profundidade + 1));
    return;
  }
  if (!ehObjeto(value)) return;
  for (const [chave, item] of Object.entries(value)) {
    const campo = `${caminho}.${chave}`;
    if (SEGREDO.test(chave)) out.push({ campo, problema: 'segredo no pedido' });
    else if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) out.push({ campo, problema: 'número não inteiro' });
      else if (chave.endsWith('_cents') && item < 0) out.push({ campo, problema: 'centavos negativos' });
      else if (chave.endsWith('_ppm') && (item < 0 || item > (chave.startsWith('pMVA') ? 10_000_000 : 1_000_000))) out.push({ campo, problema: 'ppm fora da faixa' });
      else if (chave.endsWith('_dec')) out.push({ campo, problema: '_dec deve ser texto' });
      else if (/^[vp][A-Z]/u.test(chave) && !chave.includes('_')) out.push({ campo, problema: 'valor sem sufixo de unidade' });
    } else if (typeof item === 'string') {
      if (chave.endsWith('_dec') && !DEC.test(item)) out.push({ campo, problema: '_dec fora do formato' });
    } else if (item !== null && typeof item === 'object') unidades(item, campo, out, profundidade + 1);
  }
}

export interface Envelope {
  referencia: string;
  substitui_referencia: string | null;
  ambiente: string;
  calculo: { id: string; motor: string; arredondamento: string };
  dhEmi: string;
  emitente: Record<string, unknown>;
  documento: Record<string, unknown>;
}

const CAMPOS_ENVELOPE = new Set(['referencia', 'substitui_referencia', 'ambiente', 'calculo', 'dhEmi', 'emitente', 'documento']);

/** Esquema do envelope (ONB-013 item 1). Recusa → `Recusa` 422 com o campo. */
export function validarEnvelope(body: unknown): Envelope {
  if (!ehObjeto(body)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'corpo JSON inválido');
  const extra = Object.keys(body).filter((key) => !CAMPOS_ENVELOPE.has(key));
  if (extra.length > 0) throw new Recusa(422, 'PEDIDO_INVALIDO', 'campo fora do envelope', extra.map((campo) => ({ campo, problema: 'não permitido' })));
  if (!referenciaValida(body.referencia)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'referencia fora do formato (32 [A-Za-z0-9])', [{ campo: 'referencia', problema: 'formato' }]);
  if (body.substitui_referencia !== null && body.substitui_referencia !== undefined && !referenciaValida(body.substitui_referencia)) {
    throw new Recusa(422, 'PEDIDO_INVALIDO', 'substitui_referencia fora do formato', [{ campo: 'substitui_referencia', problema: 'formato' }]);
  }
  if (!['simulacao', 'homologacao', 'producao'].includes(String(body.ambiente))) throw new Recusa(422, 'PEDIDO_INVALIDO', 'ambiente inválido', [{ campo: 'ambiente', problema: 'enum' }]);
  const calculo = body.calculo;
  if (!ehObjeto(calculo) || typeof calculo.id !== 'string' || !UUID.test(calculo.id) || calculo.motor !== 'fiscal-engine:v1' || calculo.arredondamento !== 'nbr5891-half-even-v1') {
    throw new Recusa(422, 'PEDIDO_INVALIDO', 'calculo (id, motor, arredondamento) obrigatório (ONB-015)', [{ campo: 'calculo', problema: 'formato' }]);
  }
  if (typeof body.dhEmi !== 'string' || !DATA_HORA_COM_FUSO.test(body.dhEmi)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'dhEmi com fuso obrigatório', [{ campo: 'dhEmi', problema: 'formato' }]);
  if (!ehObjeto(body.emitente) || (typeof body.emitente.CNPJ !== 'string' && typeof body.emitente.CPF !== 'string')) {
    throw new Recusa(422, 'PEDIDO_INVALIDO', 'emitente com CNPJ ou CPF obrigatório', [{ campo: 'emitente', problema: 'obrigatório' }]);
  }
  if (!ehObjeto(body.documento)) throw new Recusa(422, 'PEDIDO_INVALIDO', 'documento obrigatório', [{ campo: 'documento', problema: 'obrigatório' }]);
  const problemas: Detalhe[] = [];
  unidades(body.emitente, 'emitente', problemas);
  unidades(body.documento, 'documento', problemas);
  if (problemas.length > 0) throw new Recusa(422, 'PEDIDO_INVALIDO', 'campos fora das unidades do contrato (ONB-011)', problemas);
  return {
    referencia: body.referencia,
    substitui_referencia: (body.substitui_referencia as string | null | undefined) ?? null,
    ambiente: String(body.ambiente),
    calculo: { id: calculo.id, motor: calculo.motor, arredondamento: calculo.arredondamento },
    dhEmi: body.dhEmi,
    emitente: body.emitente,
    documento: body.documento,
  };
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

function numero(raiz: unknown, caminho: string): number | undefined {
  const achado = pegar(raiz, caminho).find((item) => typeof item === 'number');
  return typeof achado === 'number' ? achado : undefined;
}

function soma(valores: unknown[]): number {
  return valores.reduce<number>((total, item) => total + (typeof item === 'number' ? item : 0), 0);
}

/** Conferências do modelo (o que cada `modelos/*.ts` declara). */
export interface Conferencias {
  obrigatorios: readonly string[];
  /** Obrigatórios em CADA item (caminho dentro do item de `itens`): um item sem o campo já recusa. */
  obrigatoriosPorItem?: readonly string[];
  /** Obrigatórios do emitente (grupo `emitente` do envelope). */
  obrigatoriosEmitente?: readonly string[];
  itens: string | null;
  somas: ReadonlyArray<readonly [total: string, item: string]>;
  formulas?: ReadonlyArray<{ total: string; mais: readonly string[]; menos: readonly string[] }>;
  contagens?: ReadonlyArray<readonly [total: string, caminho: string]>;
  aritmetica: ReadonlyArray<{ grupo: string; base: string; aliquota: string; valor: string; pularSe?: readonly string[] }>;
  iguais?: ReadonlyArray<readonly [caminho: string, valor: string]>;
  /** Regras de validação do leiaute por item (ex.: O06-10 do cEnq); cada problema recusa com REGRA_LEIAUTE. */
  regrasPorItem?: ReadonlyArray<(item: Record<string, unknown>, indice: number) => Detalhe[]>;
  /** Regras de validação do leiaute no documento inteiro (ex.: destinatário no exterior); cada problema recusa com REGRA_LEIAUTE. */
  regrasDocumento?: ReadonlyArray<(documento: Record<string, unknown>) => Detalhe[]>;
}

const presente = (raiz: unknown, caminho: string) => pegar(raiz, caminho).some((item) => item !== null && item !== undefined && item !== '');

/**
 * ONB-013 item 1 (obrigatórios do leiaute, no documento, em cada item e no emitente) e itens 2 e 3: recusa `PEDIDO_INVALIDO`,
 * `REGRA_LEIAUTE`, `TOTAL_DIVERGENTE` ou `TRIBUTO_INCONSISTENTE` (422), sem transmitir.
 */
export function conferir(documento: Record<string, unknown>, regras: Conferencias, emitente: Record<string, unknown> = {}): void {
  const faltando = regras.obrigatorios.filter((caminho) => !presente(documento, caminho)).map((campo) => ({ campo, problema: 'obrigatório' }));
  if (regras.itens && regras.obrigatoriosPorItem) {
    pegar(documento, regras.itens).filter(ehObjeto).forEach((item, indice) => {
      for (const caminho of regras.obrigatoriosPorItem!) if (!presente(item, caminho)) faltando.push({ campo: `${regras.itens}[${indice}].${caminho}`, problema: 'obrigatório' });
    });
  }
  for (const caminho of regras.obrigatoriosEmitente ?? []) if (!presente(emitente, caminho)) faltando.push({ campo: `emitente.${caminho}`, problema: 'obrigatório' });
  if (faltando.length > 0) throw new Recusa(422, 'PEDIDO_INVALIDO', 'grupo obrigatório ausente', faltando);
  for (const [caminho, valor] of regras.iguais ?? []) {
    if (!pegar(documento, caminho).includes(valor)) throw new Recusa(422, 'REGRA_LEIAUTE', `${caminho} deve ser ${valor}`, [{ campo: caminho, esperado: valor }]);
  }
  const itens = regras.itens ? pegar(documento, regras.itens).filter(ehObjeto) : [];
  const leiaute = [...(regras.regrasDocumento ?? []).flatMap((regra) => regra(documento)),
    ...(regras.regrasPorItem ?? []).flatMap((regra) => itens.flatMap((item, indice) => regra(item, indice)))];
  if (leiaute.length > 0) throw new Recusa(422, 'REGRA_LEIAUTE', 'regra de validação do leiaute', leiaute);
  const totais: Detalhe[] = [];
  for (const [total, item] of regras.somas) {
    const esperado = itens.reduce((acc, it) => acc + soma(pegar(it, item)), 0);
    const recebido = numero(documento, total);
    if (recebido === undefined && esperado === 0) continue;
    if (recebido !== esperado) totais.push({ tag: total, esperado, recebido: recebido ?? null, diferenca_cents: (recebido ?? 0) - esperado });
  }
  for (const formula of regras.formulas ?? []) {
    const recebido = numero(documento, formula.total);
    if (recebido === undefined) continue;
    const esperado = formula.mais.reduce((acc, c) => acc + (numero(documento, c) ?? 0), 0) - formula.menos.reduce((acc, c) => acc + (numero(documento, c) ?? 0), 0);
    if (recebido !== esperado) totais.push({ tag: formula.total, esperado, recebido, diferenca_cents: recebido - esperado });
  }
  for (const [total, caminho] of regras.contagens ?? []) {
    const recebido = numero(documento, total);
    if (recebido !== undefined && recebido !== pegar(documento, caminho).length) totais.push({ tag: total, esperado: pegar(documento, caminho).length, recebido });
  }
  if (totais.length > 0) throw new Recusa(422, 'TOTAL_DIVERGENTE', 'total difere da soma dos itens', totais);
  const tributos: Detalhe[] = [];
  itens.forEach((item, indice) => {
    for (const regra of regras.aritmetica) {
      for (const grupo of pegar(item, regra.grupo).filter(ehObjeto)) {
        if (regra.pularSe?.some((caminho) => pegar(grupo, caminho).length > 0)) continue;
        const base = numero(grupo, regra.base);
        const aliquota = numero(grupo, regra.aliquota);
        const valor = numero(grupo, regra.valor);
        if (base === undefined || aliquota === undefined || valor === undefined || aliquota > 1_000_000) continue;
        const esperado = taxOf(base, aliquota);
        if (valor !== esperado) tributos.push({ item: indice + 1, tag: `${regra.grupo}.${regra.valor}`, esperado, recebido: valor });
      }
    }
  });
  if (tributos.length > 0) throw new Recusa(422, 'TRIBUTO_INCONSISTENTE', 'valor do tributo difere de base × alíquota (NBR 5891)', tributos);
}
