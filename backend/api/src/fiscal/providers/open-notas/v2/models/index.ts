/**
 * F4-D3b: índice dos modelos do contrato v2 do `open_notas_br` — JUNÇÃO (adendo DEC-69 §1): M1 (CT-e, CT-e OS, CT-e
 * Simplificado), M3 (MDF-e), M4 (DC-e), M5 (NFCom) e M6 (NFGas) trocam a linha do seu modelo pelo leiaute completo.
 * A D3b entrega os 11 modelos com motor com o envelope e as conferências que têm fonte.
 */
import type { DocumentKind } from '../../../fiscal-provider.port.js';
import { cteModel } from './cte.js';
import { cteSimplificadoModel } from './cte-simplificado.js';
import { cteosModel } from './cteos.js';
import { dceModel } from './dce.js';
import { mdfeModel } from './mdfe.js';
import { nfceModel } from './nfce.js';
import { nfcomModel } from './nfcom.js';
import { nfeModel } from './nfe.js';
import { nfgasModel } from './nfgas.js';
import { nfseMunicipalModel } from './nfse-municipal.js';
import { nfseNacionalModel } from './nfse-nacional.js';
import type { OpenNotasV2ModelBuilder } from './spec.js';

export type { OpenNotasV2ModelBuilder, ModelSpec } from './spec.js';

export const OPEN_NOTAS_V2_MODELS: Readonly<Record<DocumentKind, OpenNotasV2ModelBuilder>> = Object.freeze({
  nfe: nfeModel,
  nfce: nfceModel,
  nfse: nfseMunicipalModel,
  nfse_nacional: nfseNacionalModel,
  cte: cteModel,
  cteos: cteosModel,
  cte_simplificado: cteSimplificadoModel,
  mdfe: mdfeModel,
  dce: dceModel,
  nfcom: nfcomModel,
  nfgas: nfgasModel,
});

/** `{modelo}` das rotas `/v2/{modelo}/...` (ONB-003). */
export const OPEN_NOTAS_V2_ROUTE: Readonly<Record<DocumentKind, string>> = Object.freeze({
  nfe: 'nfe',
  nfce: 'nfce',
  nfse: 'nfse-municipal',
  nfse_nacional: 'nfse-nacional',
  cte: 'cte',
  cteos: 'cteos',
  cte_simplificado: 'cte-simplificado',
  mdfe: 'mdfe',
  dce: 'dce',
  nfcom: 'nfcom',
  nfgas: 'nfgas',
});

/** Modelo do DZ23 a partir do nome da rota (aviso, recebidos); desconhecido → null. */
export function documentKindFromRoute(route: unknown): DocumentKind | null {
  if (typeof route !== 'string') return null;
  const found = (Object.entries(OPEN_NOTAS_V2_ROUTE) as Array<[DocumentKind, string]>).find(([, value]) => value === route);
  return found ? found[0] : null;
}
