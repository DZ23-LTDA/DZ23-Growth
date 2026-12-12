/**
 * F4-D3b: prova SINTÉTICA do simulador do `open_notas_br` (contrato v2, ONB-031/032), coerente com o leiaute de cada
 * modelo para o DZ23 conferir como faria com a autoridade:
 *  - chave de 44 posições com o modelo certo nas posições 21–22 e DV módulo 11 da A6 (`fiscal-keys.ts`, aceita CNPJ
 *    alfanumérico — NT Conjunta 2025.001);
 *  - protocolo com os dígitos do modelo (15; NFCom, NFGas e DC-e 16) começando por `9` **[decisão DZ23]**, para nunca
 *    colidir com faixa real;
 *  - NFS-e Nacional: chave de 50 posições na forma do XSD v1.02 (`TSChaveNFSe`), DV SINTÉTICO (o algoritmo oficial não
 *    foi baixado — PEND-51) + nNFSe + dhProc;
 *  - NFS-e municipal: número + código de verificação SINTÉTICOS;
 *  - `tpAmb` 2 sempre (simulação nunca é produção), XML com a marca SIMULADOR-DZ23 e PDF com a faixa
 *    "SIMULAÇÃO — SEM VALOR FISCAL".
 */
import { createHash, randomInt } from 'node:crypto';

import { accessKeyCheckDigit } from '../../../shared/src/fiscal-keys.js';

const BRASILIA_OFFSET_MS = 3 * 3_600_000;

/** Data e hora no fuso de Brasília (−03:00), como os autorizadores devolvem. */
export function isoBrasilia(ms: number): string {
  return `${new Date(ms - BRASILIA_OFFSET_MS).toISOString().slice(0, 19)}-03:00`;
}

function digits(length: number): string {
  let out = '';
  for (let index = 0; index < length; index += 1) out += String(randomInt(0, 10));
  return out;
}

/** Protocolo SINTÉTICO: `9` + dígitos aleatórios (15 ou 16 no total). */
export function protocoloSintetico(total: 15 | 16): string {
  return `9${digits(total - 1)}`;
}

/** cUF(2) + AAMM(4) + CNPJ(14) + mod(2) + série(3) + nNF(9) + tpEmis(1) + cNF(8) + DV(1) — MOC 7.0 item 2.2.6.2. */
export function chave44Sintetica(input: { cUF: string; dhEmi: string; cnpj: string; mod: string; serie: number; numero: number; tpEmis: string }): string {
  const aamm = `${input.dhEmi.slice(2, 4)}${input.dhEmi.slice(5, 7)}`;
  const cnpj = input.cnpj.toUpperCase().padStart(14, '0');
  const base = `${input.cUF}${aamm}${cnpj}${input.mod}${String(input.serie).padStart(3, '0')}${String(input.numero).padStart(9, '0')}${input.tpEmis}${digits(8)}`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

/** DV SINTÉTICO (módulo 11 sobre código − 48); o algoritmo oficial da chave de 50 não foi baixado (PEND-51). */
function dvSintetico(first49: string): string {
  let sum = 0;
  let weight = 2;
  for (let index = first49.length - 1; index >= 0; index -= 1) {
    sum += (first49.charCodeAt(index) - 48) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  return String(remainder < 2 ? 0 : 11 - remainder);
}

/** Cód.Mun.(7) + Amb.(1) + Tipo Inscr.(1) + CNPJ(14) + nNFSe(13) + AAMM(4) + Série DPS(5) + aleatório(4) + DV(1). */
export function chave50Sintetica(municipio: string, cnpj: string, numero: number, dhEmi: string): string {
  const aamm = `${dhEmi.slice(2, 4)}${dhEmi.slice(5, 7)}`;
  const alnum = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let random = '';
  for (let index = 0; index < 4; index += 1) random += alnum[randomInt(0, alnum.length)];
  const first49 = `${municipio}22${cnpj.toUpperCase().padStart(14, '0')}${String(numero).padStart(13, '0')}${aamm}00001${random}`;
  return `${first49}${dvSintetico(first49)}`;
}

export function codigoVerificacaoSintetico(): string {
  return `SIM${digits(5)}`;
}

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** digVal SINTÉTICO (base64 de um resumo do corpo), só para o campo existir como na prova real. */
export function digValSintetico(seed: string): string {
  return createHash('sha1').update(seed).digest('base64');
}

export function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/gu, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char] ?? char);
}

/** XML autorizado SINTÉTICO com o protocolo (proc), marcado SIMULADOR-DZ23. */
export function xmlAutorizadoSintetico(input: { procRoot: string; docRoot: string; chave: string; cnpj: string; dhEmi: string; prova: Record<string, unknown>; extra?: string }): string {
  const p = input.prova;
  const field = (name: string) => (typeof p[name] === 'string' ? `<${name}>${escapeXml(p[name] as string)}</${name}>` : '');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${input.procRoot} versao="SIMULADOR-DZ23">`,
    `<${input.docRoot}><inf Id="SIM${escapeXml(input.chave)}"><tpAmb>2</tpAmb><dhEmi>${escapeXml(input.dhEmi)}</dhEmi>`,
    `<emit><CNPJ>${escapeXml(input.cnpj)}</CNPJ></emit>${input.extra ?? ''}`,
    '<xObs>SIMULADOR-DZ23 SINTETICO - SEM VALOR FISCAL</xObs></inf></',
    `${input.docRoot}><prot><infProt><tpAmb>2</tpAmb><chave>${escapeXml(input.chave)}</chave>`,
    `${field('nProt')}${field('cStat')}${field('dhRecbto')}${field('dhProc')}${field('nNFSe')}${field('numero')}${field('codigoVerificacao')}`,
    `</infProt></prot></${input.procRoot}>`,
  ].join('');
}

/** XML do evento SINTÉTICO com o protocolo do evento. */
export function xmlEventoSintetico(input: { chave: string; prova: Record<string, unknown> }): string {
  const p = input.prova;
  const field = (name: string) => (p[name] === undefined || p[name] === null ? '' : `<${name}>${escapeXml(String(p[name]))}</${name}>`);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<procEvento versao="SIMULADOR-DZ23"><evento><infEvento>',
    `<tpAmb>2</tpAmb><chave>${escapeXml(input.chave)}</chave>${field('tpEvento')}${field('nSeqEvento')}`,
    '</infEvento></evento><retEvento><infEvento><tpAmb>2</tpAmb>',
    `${field('cStat')}${field('xMotivo')}${field('nProt')}${field('dhRegEvento')}${field('dhProc')}`,
    '<xObs>SIMULADOR-DZ23 SINTETICO - SEM VALOR FISCAL</xObs></infEvento></retEvento></procEvento>',
  ].join('');
}

/** PDF de uma página, feito à mão (sem dependência), com a faixa de simulação em WinAnsi. */
export function pdfSintetico(lines: readonly string[]): Buffer {
  const winAnsi = (text: string) => text
    .replace(/[\\()]/gu, (char) => `\\${char}`)
    .replace(/Ç/gu, '\\307').replace(/Ã/gu, '\\303').replace(/—/gu, '\\227').replace(/ç/gu, '\\347').replace(/ã/gu, '\\343')
    .replace(/[^\x20-\x7E\\]/gu, '?');
  const content = ['BT', '/F1 12 Tf', '50 800 Td', '16 TL', ...lines.map((line) => `(${winAnsi(line)}) Tj T*`), 'ET'].join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
