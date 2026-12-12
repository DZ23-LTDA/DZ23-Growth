/**
 * F4-D3 → F4-D3b (DEC-69): ATALHO. O simulador do `open_notas_br` agora é um só, na porta 4680
 * (`open-notas-simulador.ts`), com o contrato v2 de todos os modelos e, ao lado, as rotas `/v1` do piloto da NFS-e
 * Nacional (API 0.7.0, `open-notas/v1-nfse-nacional.ts`). Este arquivo mantém os nomes antigos para o
 * `open-notas.contract.test.ts` e para `npm run simulador:nfse-nacional` (alias de `simulador:open-notas`): nenhum teste
 * antigo perde asserção.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OPEN_NOTAS_SIM_DEFAULT_API_KEY,
  OPEN_NOTAS_SIM_DEFAULT_CNPJ,
  runOpenNotasSimulatorCli,
  startOpenNotasSimulator,
  type OpenNotasSimulator,
  type OpenNotasSimulatorOptions,
  type OpenNotasSimulatorRequest,
} from './open-notas-simulador.js';

export { NFSE_SIM_MUNICIPIO_ADERENTE, NFSE_SIM_MUNICIPIO_NAO_ADERENTE } from './open-notas/v1-nfse-nacional.js';

export const NFSE_SIM_DEFAULT_API_KEY = OPEN_NOTAS_SIM_DEFAULT_API_KEY;
/** CNPJ SINTÉTICO válido do tenant padrão. */
export const NFSE_SIM_DEFAULT_CNPJ = OPEN_NOTAS_SIM_DEFAULT_CNPJ;

export type NfseSimulatorRequest = OpenNotasSimulatorRequest;
export type NfseNacionalSimulator = OpenNotasSimulator;

export function startNfseNacionalSimulator(options: Pick<OpenNotasSimulatorOptions, 'port' | 'host' | 'tenants' | 'slowDelayMs'> = {}): Promise<NfseNacionalSimulator> {
  return startOpenNotasSimulator(options);
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) await runOpenNotasSimulatorCli(process.argv, 'do open_notas_br (atalho da NFS-e Nacional: contrato v2 + v1)');
