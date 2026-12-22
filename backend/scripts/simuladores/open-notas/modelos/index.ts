/**
 * F4-D3b, refeito na R27-B0: modelos do simulador v2 do `open_notas_br` (porta 4680), no corpo e nos nomes que o emissor publica.
 * NFS-e municipal existe só na `/v1` do emissor; os outros sem motor respondem `501 MODELO_SEM_MOTOR` em toda rota.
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
import { nfseNacional } from './nfse-nacional.js';

export interface ModeloSimulado {
  /** Modelo no vocabulário do DZ23 (DocumentKind). */
  tipo: string;
  /** `{modelo}` da rota `/v2/{modelo}/...`. */
  rota: string;
  /** Modelo nas posições 21–22 da chave de 44 (null na NFS-e). */
  mod: string | null;
  prova: 'chave44' | 'chave50';
  digitosProtocolo: 15 | 16 | null;
  cStatAutorizado: string;
  /** Tag da chave no XML do evento. */
  tagChave: string;
  procRoot: string;
  docRoot: string;
  /** Nome da representação em PDF (DANFE, DACTE...). */
  representacao: string;
  /** Inutilização e série (`servicos.inutilizacao` e `servicos.series` das capacidades): só NF-e e NFC-e. */
  servicosDeNumero: boolean;
  /** Regra de teste CONTING vale neste modelo. */
  contingencia: boolean;
  /** Onde o corpo traz o município do emitente (a UF da chave). */
  municipioEmitente: string | null;
  /** UFs (código IBGE) com autorizador na fonte oficial que o emissor guarda; ausente = todas. Fora delas ele recusa, e o simulador também. */
  ufsComAutorizador?: readonly string[];
  leiaute: { versao: string; pacote: string };
  conferencias: Conferencias;
}

export const MODELOS_SIMULADOS: readonly ModeloSimulado[] = Object.freeze([nfe, nfce, nfseNacional, cte, cteos, cteSimplificado, mdfe, dce, nfcom, nfgas]);

/** Sem motor no `/v2` (o emissor tem motor de NF3e, NFAg e BP-e; o DZ23 não os emite e o simulador não os faz). */
export const MODELOS_SEM_MOTOR: readonly string[] = Object.freeze(['nfse-municipal', 'nf3e', 'nfag', 'bpe', 'gtve']);

export function modeloPorRota(rota: string): ModeloSimulado | undefined {
  return MODELOS_SIMULADOS.find((modelo) => modelo.rota === rota);
}