import { createHash } from 'node:crypto';

import { accessKeyCheckDigit } from '../../shared/src/fiscal-keys.js';

/** Prova de homologação SINTETICA e coerente: a linha do arquivo (só o resumo) e o retorno guardado fora do repositório que ela resume. */
export type ProofParts = { uf?: string; month?: string; cnpj?: string; model?: string; approvedOn?: string; protocol?: string; environment?: string; status?: string };

export function syntheticKey({ uf = '35', month = '2701', cnpj = '11222333000181', model = '55' }: ProofParts = {}): string {
  const base = `${uf}${month}${cnpj}${model}001000000001100000001`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

export const digestOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** A linha e o retorno de um XML qualquer: o resumo confere sempre, e o que o teste muda é o conteúdo. */
export const proofOf = (text: string, line: Record<string, unknown> = {}) => ({
  producao: { resumo: digestOf(text), ambiente: 'homologacao', uf: 'SP', mes: '2027-01', simDaDonaEm: '2027-01-11', ...line },
  retorno: { digest: digestOf(text), text },
});

export function syntheticReply(parts: ProofParts = {}): string {
  const { approvedOn = '2027-01-10', protocol = '135270000000001', environment = '2', status = '100' } = parts;
  return `<protNFe versao="4.00"><infProt><tpAmb>${environment}</tpAmb><verAplic>SINTETICO</verAplic><chNFe>${syntheticKey(parts)}</chNFe><dhRecbto>${approvedOn}T10:00:00-03:00</dhRecbto><nProt>${protocol}</nProt><cStat>${status}</cStat></infProt></protNFe>`;
}

export const syntheticProof = (parts: ProofParts = {}, line: Record<string, unknown> = {}) => proofOf(syntheticReply(parts), line);
