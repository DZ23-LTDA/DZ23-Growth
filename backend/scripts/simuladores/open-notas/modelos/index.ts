/**
 * F4-D3b: modelos do simulador v2 do `open_notas_br` (porta 4680) — JUNÇÃO (adendo DEC-69 §1): M1, M3, M4, M5 e M6
 * trocam a linha do seu modelo pelo leiaute completo. Modelos sem motor (NF3e, NFAg, BP-e, GTV-e) respondem
 * `501 MODELO_SEM_MOTOR` em toda rota (ONB-210).
 */
import type { Conferencias } from '../envelope.js';
import { cte } from './cte.js';
import { cteSimplificado } from './cte-simplificado.js';
import { cteos } from './cteos.js';
import { dce } from './dce.js';
import { mdfe } from './mdfe.js';
import { nfce } from './nfce.js';
import { nfcom } from './nfcom.js';
import { nfe } from './nfe.js';
import { nfgas } from './nfgas.js';
import { nfseMunicipal } from './nfse-municipal.js';
import { nfseNacional } from './nfse-nacional.js';

export interface ModeloSimulado {
  /** Modelo no vocabulário do DZ23 (DocumentKind). */
  tipo: string;
  /** `{modelo}` da rota `/v2/{modelo}/...`. */
  rota: string;
  /** Modelo nas posições 21–22 da chave de 44 (null na NFS-e). */
  mod: string | null;
  prova: 'chave44' | 'chave50' | 'abrasf';
  digitosProtocolo: 15 | 16 | null;
  cStatAutorizado: string;
  procRoot: string;
  docRoot: string;
  /** Nome da representação em PDF (DANFE, DACTE...). */
  representacao: string;
  inutilizacao: boolean;
  recebidos: boolean;
  contingencia: string[];
  leiaute: { versao: string; pacote: string };
  conferencias: Conferencias;
  /** F4-E4: finalidades além da normal (`devolucao`, `complementar`) que o modelo emite, com a nota referenciada. */
  finalidades?: readonly string[];
  /** Valores que a "autoridade" apura (NFS-e, ONB-014). */
  apurar?: (documento: Record<string, unknown>) => Record<string, number>;
}

export const MODELOS_SIMULADOS: readonly ModeloSimulado[] = Object.freeze([
  nfe, nfce, nfseMunicipal, nfseNacional, cte, cteos, cteSimplificado, mdfe, dce, nfcom, nfgas,
]);

export const MODELOS_SEM_MOTOR: readonly string[] = Object.freeze(['nf3e', 'nfag', 'bpe', 'gtve']);

export function modeloPorRota(rota: string): ModeloSimulado | undefined {
  return MODELOS_SIMULADOS.find((modelo) => modelo.rota === rota);
}
