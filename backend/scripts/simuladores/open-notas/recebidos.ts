/**
 * F4-D3b: notas recebidas SINTÉTICAS do simulador v2 (ONB-220 a 224): por CNPJ do tenant, 3 documentos no mesmo cursor —
 * NF-e de um fornecedor, CT-e em que o tenant é tomador e NFS-e tomada (ADN). Emitente SINTÉTICO, chaves com DV válido
 * (44) ou na forma do XSD (50). Sem rede.
 */
import { chave44Sintetica, chave50Sintetica } from './prova.js';

export interface Recebido {
  modelo: 'nfe' | 'cte' | 'nfse-nacional';
  chave: string;
  nsu: string;
  emitente: { CNPJ: string; nome: string };
  emissao: string;
  valor_cents: number;
  situacao: 'autorizada' | 'cancelada' | 'denegada';
  tipo: 'resumo' | 'completo';
  manifestacao: string | null;
  prazo_manifestacao: string | null;
}

/** Fornecedor SINTÉTICO (CNPJ válido de exemplo, nunca de empresa real conhecida). */
export const FORNECEDOR_SINTETICO = '11444777000161';

export function recebidosSinteticos(): Recebido[] {
  const emissao = '2026-12-08T09:00:00-03:00';
  return [
    {
      modelo: 'nfe', chave: chave44Sintetica({ cUF: '52', dhEmi: emissao, cnpj: FORNECEDOR_SINTETICO, mod: '55', serie: 1, numero: 501, tpEmis: '1' }),
      nsu: '000000000000101', emitente: { CNPJ: FORNECEDOR_SINTETICO, nome: 'Fornecedor SINTETICO Ltda' }, emissao, valor_cents: 123_456,
      situacao: 'autorizada', tipo: 'resumo', manifestacao: null, prazo_manifestacao: '2027-03-08',
    },
    {
      modelo: 'cte', chave: chave44Sintetica({ cUF: '52', dhEmi: emissao, cnpj: FORNECEDOR_SINTETICO, mod: '57', serie: 1, numero: 77, tpEmis: '1' }),
      nsu: '000000000000102', emitente: { CNPJ: FORNECEDOR_SINTETICO, nome: 'Transportadora SINTETICA Ltda' }, emissao, valor_cents: 45_000,
      situacao: 'autorizada', tipo: 'completo', manifestacao: null, prazo_manifestacao: null,
    },
    {
      modelo: 'nfse-nacional', chave: chave50Sintetica('9900001', FORNECEDOR_SINTETICO, 33, emissao),
      nsu: '000000000000103', emitente: { CNPJ: FORNECEDOR_SINTETICO, nome: 'Prestador SINTETICO Ltda' }, emissao, valor_cents: 80_000,
      situacao: 'autorizada', tipo: 'completo', manifestacao: null, prazo_manifestacao: null,
    },
  ];
}

/** Manifestação do destinatário (NT 2020.001 v1.60): tipo → tpEvento. */
export const MANIFESTACAO_TP_EVENTO: Readonly<Record<string, string>> = Object.freeze({
  confirmacao: '210200', ciencia: '210210', desconhecimento: '210220', nao_realizada: '210240',
});
