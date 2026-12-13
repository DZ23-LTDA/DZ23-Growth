/**
 * F4-D3b + F4-M4: DC-e (modelo 99) no contrato v2 (ONB-180). Declaração, não nota: sem grupo de tributo. Leiaute do
 * Manual DC-e Anexo I (`evidencias/F04/K2/fontes/dce-manual-dc-e-anexo-i-leiaute-dc-e-e-regras-de-valida-o`) e NT 2024.001
 * v1.40 (`.../dce-nt2024-001-v1-40-altera-o-de-leiaute-e-corre-es`).
 *
 * Obrigatórios (grupos de ocorrência 1-1 do Anexo I): `ide` (B), `emit` (C), `dest` (E), `det` (H, 1 a 999), `total`
 * (W, `vDC`) e `transp` (X, `modTrans`). Soma com fonte: regra W16-20 da NT 2024.001 v1.40 — `vDC` = soma dos `vProd`
 * (rejeição "Total da DCe difere do somatório dos valores que compõem o valor total da DCe"). A conferência
 * `vProd` = `vUnCom` × `qCom` com tolerância de R$ 0,01 (I06-20) e os limites de R$ 100.000.000,00 (I06-10, W16-10) são
 * do DZ23 na montagem do corpo (`fiscal/dce/dce-rules.ts`): este modelo só tem soma, fórmula, contagem e ppm.
 */
import { defineModel, isRecord } from './spec.js';

import type { OpenNotasV2ErrorDetail } from '../errors-v2.js';

const SOURCE = 'Manual DC-e 1.00 Anexo I (grupos B, C, E, H, W, X) e NT 2024.001 v1.40 (W16-20)';
const EMIT_SOURCE = 'Manual DC-e 1.00 Anexo I, grupo C (emit C02/C02a CNPJ ou CPF, C03 xNome, C05 enderEmit C06–C13; TCnpj/TCpf do PL_DCe v1.00a)';
const DEST_SOURCE = 'Manual DC-e 1.00 Anexo I, grupo E (dest: CNPJ, CPF ou idEstrangeiro; xNome)';
/** Campos obrigatórios do endereço do remetente (C06 xLgr, C07 nro, C09 xBairro, C10 cMun, C11 xMun, C12 UF, C13 CEP). */
const ENDER_EMIT_REQUIRED: ReadonlyArray<readonly [string, RegExp]> = [
  ['xLgr', /\S/u], ['nro', /\S/u], ['xBairro', /\S/u], ['cMun', /^\d{7}$/u], ['xMun', /\S/u], ['UF', /^[A-Z]{2}$/u], ['CEP', /^\d{8}$/u],
];

/** C13 (auditoria O6): `emit` presente não basta; o grupo C tem de ser um objeto com identificação, nome e endereço. */
function emitProblems(documento: Record<string, unknown>): OpenNotasV2ErrorDetail[] {
  const problem = (campo: string, texto: string): OpenNotasV2ErrorDetail => ({ campo, problema: texto, fonte: EMIT_SOURCE });
  const emit = documento.emit;
  if (!isRecord(emit)) return [problem('emit', 'o remetente (grupo C) tem de ser um grupo com CNPJ ou CPF, xNome e enderEmit')];
  const out: OpenNotasV2ErrorDetail[] = [];
  const hasCnpj = Object.hasOwn(emit, 'CNPJ');
  const hasCpf = Object.hasOwn(emit, 'CPF');
  if (hasCnpj === hasCpf) out.push(problem('emit.CNPJ', 'informe exatamente um: CNPJ ou CPF do remetente'));
  else if (hasCnpj && !(typeof emit.CNPJ === 'string' && /^\d{14}$/u.test(emit.CNPJ))) out.push(problem('emit.CNPJ', 'CNPJ com 14 dígitos'));
  else if (hasCpf && !(typeof emit.CPF === 'string' && /^\d{11}$/u.test(emit.CPF))) out.push(problem('emit.CPF', 'CPF com 11 dígitos'));
  if (!(typeof emit.xNome === 'string' && emit.xNome.trim() !== '')) out.push(problem('emit.xNome', 'obrigatório no leiaute'));
  const ender = emit.enderEmit;
  if (!isRecord(ender)) {
    out.push(problem('emit.enderEmit', 'o endereço do remetente é obrigatório no leiaute'));
    return out;
  }
  for (const [field, pattern] of ENDER_EMIT_REQUIRED) {
    const value = ender[field];
    if (!(typeof value === 'string' && pattern.test(value))) out.push(problem(`emit.enderEmit.${field}`, 'obrigatório no leiaute (ausente ou fora do formato)'));
  }
  return out;
}

/** Mesma classe do C13 no grupo E: `dest` tem de ser um grupo com uma identificação (CNPJ, CPF ou idEstrangeiro) e xNome. */
function destProblems(documento: Record<string, unknown>): OpenNotasV2ErrorDetail[] {
  const problem = (campo: string, texto: string): OpenNotasV2ErrorDetail => ({ campo, problema: texto, fonte: DEST_SOURCE });
  const dest = documento.dest;
  if (!isRecord(dest)) return [problem('dest', 'o destinatário (grupo E) tem de ser um grupo com identificação e xNome')];
  const out: OpenNotasV2ErrorDetail[] = [];
  const ids = ['CNPJ', 'CPF', 'idEstrangeiro'].filter((key) => Object.hasOwn(dest, key));
  if (ids.length !== 1) out.push(problem('dest.CNPJ', 'informe exatamente um: CNPJ, CPF ou idEstrangeiro do destinatário'));
  else if (!(typeof dest[ids[0]!] === 'string' && (dest[ids[0]!] as string).trim() !== '')) out.push(problem(`dest.${ids[0]!}`, 'identificação vazia ou fora do formato'));
  if (!(typeof dest.xNome === 'string' && dest.xNome.trim() !== '')) out.push(problem('dest.xNome', 'obrigatório no leiaute'));
  return out;
}

export const dceModel = defineModel({
  model: 'dce',
  items: 'det',
  source: SOURCE,
  required: [
    { path: 'ide' },
    { path: 'emit' },
    { path: 'dest' },
    { path: 'det' },
    { path: 'total.vDC_cents' },
    { path: 'transp.modTrans' },
  ],
  sums: [{ total: 'total.vDC_cents', item: 'prod.vProd_cents' }],
  formulas: [],
  counts: [],
  arithmetic: [],
  conditional: (documento) => [...emitProblems(documento), ...destProblems(documento)],
});
