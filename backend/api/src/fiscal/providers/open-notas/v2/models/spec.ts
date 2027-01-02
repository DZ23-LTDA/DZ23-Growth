/**
 * F4-D3b (DEC-69, ONB-010 a 013): motor das conferências que o DZ23 faz ANTES de enviar ao `open_notas_br` — as mesmas
 * que o contrato manda o provedor fazer (e recusar, nunca corrigir):
 *  1. esquema e unidades (ONB-011): todo número é inteiro; `_cents` ≥ 0; `_ppm` 0..1.000.000 (MVA `pMVA*` até
 *     10.000.000); `_dec` texto decimal; dinheiro (`v*`) e percentual (`p*`) sem sufixo são recusados; nenhum campo com
 *     cara de segredo (CSC, senha, token, PFX);
 *  2. totais = soma exata dos itens (ONB-013 item 2) e fórmulas de total do leiaute com fonte (ex.: vNF da NF-e, regra
 *     W16-10 do MOC 7.0 Anexo I) → `TOTAL_DIVERGENTE`;
 *  3. valor = NBR 5891(base × ppm / 1.000.000) nos grupos em que o leiaute define assim (ONB-013 item 3) →
 *     `TRIBUTO_INCONSISTENTE` com item, tag, esperado e recebido. Grupo com diferimento ou redução de alíquota (gDif,
 *     gRed, pDif) não é conferido aritmeticamente, só pelo esquema.
 *
 * Cada modelo descreve SÓ caminhos de tag e regras com fonte (arquivo do modelo). Função pura: sem relógio, sem rede.
 */
import { MAX_MVA_PPM, PPM, taxOf } from '../../../../../../../shared/src/fiscal-math.js';
import type { DocumentKind, ProviderDocument } from '../../../fiscal-provider.port.js';
import { OpenNotasV2Error, type OpenNotasV2ErrorDetail } from '../errors-v2.js';

/** Soma de itens: `total` (caminho no documento) = Σ `item` (caminho dentro de cada item). */
export interface SumRule { total: string; item: string }
/** Fórmula de total com fonte: total = Σ plus − Σ minus (caminhos no documento; ausente = 0). */
export interface FormulaRule { total: string; plus: readonly string[]; minus: readonly string[]; source: string; skipIfItemHas?: string }
/** Contagem: `total` = quantidade de elementos em `path` (documento). */
export interface CountRule { total: string; path: string; source: string }
/**
 * Conferência aritmética num grupo do item (`group`, com curinga): `value` = NBR 5891(`base` × `rate`). `base` é a
 * primeira das opções presente. `skipIf`: se um destes caminhos existir no grupo, não confere (diferimento/redução).
 */
export interface ArithmeticRule { group: string; base: readonly string[]; rate: string; value: string; skipIf?: readonly string[];
  /** Centavos de diferença aceitos na devolução (finNFe 4, R27-JAN) e na nota com `vNFTot` (R27: CBS e IBS cobrados); ausente = conta exata. */
  reformToleranceCents?: number;
  /** R-R27-B6-05: centavos aceitos só na devolução (finNFe 4), em que a parte da nota original vale no lugar do valor refeito. */
  returnToleranceCents?: number }
/** Campo obrigatório (caminho no documento) e, opcionalmente, o valor exigido pela fonte. */
export interface RequiredRule { path: string; equals?: string; source?: string }

export interface ModelSpec {
  model: DocumentKind;
  /** Onde estão os itens no documento (lista); null = modelo sem itens com tributo. */
  items: string | null;
  required: readonly RequiredRule[];
  sums: readonly SumRule[];
  formulas: readonly FormulaRule[];
  counts: readonly CountRule[];
  arithmetic: readonly ArithmeticRule[];
  /** Fonte oficial das regras deste arquivo (pasta da K1/K2). */
  source: string;
  /** F4-E4: conferência condicional do leiaute (ex.: finNFe 2/4 exige NFref); devolve os problemas (vazio = ok). */
  conditional?: (documento: Record<string, unknown>) => OpenNotasV2ErrorDetail[];
}

export interface OpenNotasV2ModelBuilder {
  model: DocumentKind;
  /** Corpo do modelo (`documento` do envelope, ONB-012): tags + `_cents`/`_ppm`/`_dec`; nunca decimal, nunca float. */
  build(doc: ProviderDocument): Record<string, unknown>;
  /** Mesmas conferências da ONB-013 antes de enviar. */
  assertTotals(doc: ProviderDocument): void;
  readonly spec: Readonly<ModelSpec>;
}

const SECRET_KEY = /senha|password|passwd|token|api[_-]?key|apikey|pfx|segredo|secret|^csc$|^idcsc$|privatekey|private_key/iu;
const DEC_PATTERN = /^\d{1,15}(\.\d{1,10})?$/u;
const MAX_DEPTH = 12;

export function invalid(message: string, details: OpenNotasV2ErrorDetail[] = []): OpenNotasV2Error {
  return new OpenNotasV2Error('PEDIDO_INVALIDO', { message, details });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Esquema e unidades de qualquer objeto do pedido (ONB-011). Devolve a lista de problemas (vazia = ok).
 * `path` é só para a mensagem (nunca o valor: pode ser dado de cliente).
 */
export function unitProblems(value: unknown, path = '', depth = 0, out: OpenNotasV2ErrorDetail[] = []): OpenNotasV2ErrorDetail[] {
  if (out.length >= 20) return out;
  if (depth > MAX_DEPTH) {
    out.push({ campo: path, problema: 'profundidade maior que o leiaute permite' });
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => unitProblems(item, `${path}[${index}]`, depth + 1, out));
    return out;
  }
  if (!isRecord(value)) return out;
  for (const [key, item] of Object.entries(value)) {
    const field = path ? `${path}.${key}` : key;
    if (SECRET_KEY.test(key)) {
      out.push({ campo: field, problema: 'campo de segredo nunca vai ao provedor' });
      continue;
    }
    if (typeof item === 'number') {
      if (!Number.isSafeInteger(item)) {
        out.push({ campo: field, problema: 'número não inteiro (o contrato só aceita inteiros: centavos ou ppm)' });
      } else if (key.endsWith('_cents')) {
        if (item < 0) out.push({ campo: field, problema: 'centavos negativos' });
      } else if (key.endsWith('_ppm')) {
        const max = key.startsWith('pMVA') ? MAX_MVA_PPM : PPM;
        if (item < 0 || item > max) out.push({ campo: field, problema: `ppm fora de 0..${max}` });
      } else if (key.endsWith('_dec')) {
        out.push({ campo: field, problema: '_dec deve ser texto decimal' });
      } else if (/^[vp][A-Z]/u.test(key)) {
        out.push({ campo: field, problema: 'dinheiro ou percentual sem sufixo de unidade (_cents ou _ppm)' });
      } else if (item < 0) {
        out.push({ campo: field, problema: 'contagem negativa' });
      }
    } else if (typeof item === 'string') {
      if (key.endsWith('_dec') && !DEC_PATTERN.test(item)) out.push({ campo: field, problema: '_dec fora do formato (até 10 casas, ponto)' });
      if (key.endsWith('_cents') || key.endsWith('_ppm')) out.push({ campo: field, problema: 'centavos e ppm são inteiros, não texto' });
    } else if (Array.isArray(item) || isRecord(item)) {
      unitProblems(item, field, depth + 1, out);
    } else if (item !== null && typeof item !== 'boolean') {
      out.push({ campo: field, problema: 'tipo não suportado' });
    }
  }
  return out;
}

/**
 * Valores num caminho com curinga. Segmentos separados por ponto; `*` = todo filho objeto; `ICMS*` = filhos cujo nome
 * começa com "ICMS"; lista é atravessada sozinha (cada elemento).
 */
export function collect(root: unknown, path: string): unknown[] {
  let current: unknown[] = [root];
  for (const segment of path.split('.')) {
    const next: unknown[] = [];
    const visit = (node: unknown) => {
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if (!isRecord(node)) return;
      if (segment === '*') {
        for (const child of Object.values(node)) if (isRecord(child) || Array.isArray(child)) next.push(child);
      } else if (segment.endsWith('*')) {
        const prefix = segment.slice(0, -1);
        for (const [key, child] of Object.entries(node)) if (key.startsWith(prefix) && (isRecord(child) || Array.isArray(child))) next.push(child);
      } else if (Object.hasOwn(node, segment)) {
        next.push(node[segment]);
      }
    };
    current.forEach(visit);
    current = next;
  }
  return current.flatMap((item) => (Array.isArray(item) ? item : [item]));
}

function sumOf(values: unknown[]): number {
  return values.reduce<number>((total, item) => total + (typeof item === 'number' && Number.isSafeInteger(item) ? item : 0), 0);
}

function single(root: unknown, path: string): number | undefined {
  const found = collect(root, path).find((item) => typeof item === 'number');
  return typeof found === 'number' ? found : undefined;
}

function itemsOf(documento: Record<string, unknown>, spec: ModelSpec): Record<string, unknown>[] {
  if (!spec.items) return [];
  return collect(documento, spec.items).filter(isRecord);
}

/** Problemas de total (soma, fórmula e contagem). */
export function totalProblems(documento: Record<string, unknown>, spec: ModelSpec): OpenNotasV2ErrorDetail[] {
  const out: OpenNotasV2ErrorDetail[] = [];
  const items = itemsOf(documento, spec);
  for (const rule of spec.sums) {
    const expected = items.reduce((total, item) => total + sumOf(collect(item, rule.item)), 0);
    const received = single(documento, rule.total);
    if (received === undefined && expected === 0) continue;
    if (received !== expected) out.push({ tag: rule.total, esperado: expected, recebido: received ?? null, diferenca_cents: (received ?? 0) - expected });
  }
  for (const rule of spec.formulas) {
    if (rule.skipIfItemHas && items.some((item) => collect(item, rule.skipIfItemHas!).length > 0)) continue;
    const received = single(documento, rule.total);
    if (received === undefined) continue;
    const expected = rule.plus.reduce((total, path) => total + (single(documento, path) ?? 0), 0)
      - rule.minus.reduce((total, path) => total + (single(documento, path) ?? 0), 0);
    if (received !== expected) out.push({ tag: rule.total, esperado: expected, recebido: received, diferenca_cents: received - expected, fonte: rule.source });
  }
  for (const rule of spec.counts) {
    const received = single(documento, rule.total);
    if (received === undefined) continue;
    const expected = collect(documento, rule.path).length;
    if (received !== expected) out.push({ tag: rule.total, esperado: expected, recebido: received, fonte: rule.source });
  }
  return out;
}

/** Problemas aritméticos (valor ≠ NBR 5891(base × ppm)), com o número do item (1, 2, ...). */
export function arithmeticProblems(documento: Record<string, unknown>, spec: ModelSpec): OpenNotasV2ErrorDetail[] {
  const out: OpenNotasV2ErrorDetail[] = [];
  const tolerant = collect(documento, 'ide.finNFe').includes('4') || collect(documento, 'total.vNFTot_cents').length > 0;
  const isReturn = collect(documento, 'ide.finNFe').includes('4');
  itemsOf(documento, spec).forEach((item, index) => {
    for (const rule of spec.arithmetic) {
      const prefix = rule.group.split('.');
      for (const { group, path } of groupsWithPath(item, prefix)) {
        if (rule.skipIf?.some((skip) => collect(group, skip).length > 0)) continue;
        const value = single(group, rule.value);
        const rate = single(group, rule.rate);
        const base = rule.base.map((candidate) => single(group, candidate)).find((candidate) => candidate !== undefined);
        if (value === undefined || rate === undefined || base === undefined) continue;
        if (rate < 0 || rate > PPM || base < 0) continue; // fora da faixa: o esquema já recusa
        const expected = taxOf(base, rate);
        const tolerance = Math.max(tolerant ? rule.reformToleranceCents ?? 0 : 0, isReturn ? rule.returnToleranceCents ?? 0 : 0);
        if (Math.abs(value - expected) > tolerance) out.push({ item: index + 1, tag: `${path}.${rule.value}`, esperado: expected, recebido: value });
      }
    }
  });
  return out;
}

/** Grupos do item que casam com o caminho (curingas resolvidos), com o caminho concreto para a mensagem. */
function groupsWithPath(item: Record<string, unknown>, segments: readonly string[]): Array<{ group: Record<string, unknown>; path: string }> {
  let current: Array<{ node: unknown; path: string }> = [{ node: item, path: '' }];
  for (const segment of segments) {
    const next: Array<{ node: unknown; path: string }> = [];
    for (const { node, path } of current) {
      if (!isRecord(node)) continue;
      const join = (key: string) => (path ? `${path}.${key}` : key);
      if (segment === '*' || segment.endsWith('*')) {
        const prefix = segment === '*' ? '' : segment.slice(0, -1);
        for (const [key, child] of Object.entries(node)) if (key.startsWith(prefix) && isRecord(child)) next.push({ node: child, path: join(key) });
      } else if (isRecord(node[segment])) {
        next.push({ node: node[segment], path: join(segment) });
      }
    }
    current = next;
  }
  return current.filter((entry): entry is { node: Record<string, unknown>; path: string } => isRecord(entry.node)).map(({ node, path }) => ({ group: node, path }));
}

function requiredProblems(documento: Record<string, unknown>, spec: ModelSpec): OpenNotasV2ErrorDetail[] {
  const out: OpenNotasV2ErrorDetail[] = [];
  for (const rule of spec.required) {
    const found = collect(documento, rule.path);
    const present = found.some((item) => item !== null && item !== undefined && item !== '');
    if (!present) out.push({ campo: rule.path, problema: 'obrigatório no leiaute', ...(rule.source ? { fonte: rule.source } : {}) });
    else if (rule.equals !== undefined && !found.includes(rule.equals)) out.push({ campo: rule.path, problema: `deve ser "${rule.equals}"`, ...(rule.source ? { fonte: rule.source } : {}) });
  }
  return out;
}

/** O corpo do modelo dentro do documento da D4 (`documento`), já conferido. */
export function documentoOf(doc: ProviderDocument): Record<string, unknown> {
  const documento = (doc as Record<string, unknown>).documento;
  if (!isRecord(documento)) throw invalid('Falta o corpo do modelo (`documento`).');
  return documento;
}

export function defineModel(spec: ModelSpec): OpenNotasV2ModelBuilder {
  const frozen = Object.freeze({ ...spec });
  return Object.freeze({
    model: spec.model,
    spec: frozen,
    build(doc: ProviderDocument): Record<string, unknown> {
      const documento = documentoOf(doc);
      const units = unitProblems(documento, 'documento');
      if (units.length > 0) throw invalid('Há campo fora das unidades do contrato (ONB-011).', units);
      const required = requiredProblems(documento, frozen);
      if (required.length > 0) throw invalid(`Falta grupo ou campo obrigatório do ${spec.model}.`, required);
      const conditional = frozen.conditional?.(documento) ?? [];
      if (conditional.length > 0) throw invalid(`Regra do leiaute do ${spec.model} não atendida.`, conditional);
      return JSON.parse(JSON.stringify(documento)) as Record<string, unknown>;
    },
    assertTotals(doc: ProviderDocument): void {
      const documento = documentoOf(doc);
      const totals = totalProblems(documento, frozen);
      if (totals.length > 0) throw new OpenNotasV2Error('TOTAL_DIVERGENTE', { details: totals });
      const arithmetic = arithmeticProblems(documento, frozen);
      if (arithmetic.length > 0) throw new OpenNotasV2Error('TRIBUTO_INCONSISTENTE', { details: arithmetic });
    },
  });
}

/** Regras de IBS/CBS (NT 2025.002 v1.61, grupo gIBSCBS): valor = vBC × alíquota da UF, do município e da CBS. */
export function ibsCbsArithmetic(group: string): ArithmeticRule[] {
  return [
    { group, base: ['vBC_cents'], rate: 'gIBSUF.pIBSUF_ppm', value: 'gIBSUF.vIBSUF_cents', skipIf: ['gIBSUF.gDif', 'gIBSUF.gRed', 'gIBSUF.pDif_ppm', 'gRed'] },
    { group, base: ['vBC_cents'], rate: 'gIBSMun.pIBSMun_ppm', value: 'gIBSMun.vIBSMun_cents', skipIf: ['gIBSMun.gDif', 'gIBSMun.gRed', 'gIBSMun.pDif_ppm', 'gRed'] },
    { group, base: ['vBC_cents'], rate: 'gCBS.pCBS_ppm', value: 'gCBS.vCBS_cents', skipIf: ['gCBS.gDif', 'gCBS.gRed', 'gCBS.pDif_ppm', 'gRed'] },
  ];
}
