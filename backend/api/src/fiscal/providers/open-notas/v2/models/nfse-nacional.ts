/**
 * F4-D3b: NFS-e Nacional (DPS v1.02) no contrato v2 (ONB-120, fecha a PEND-51 do lado do contrato): o DZ23 manda o
 * código do serviço (`cTribNac`, `cNBS`) e os tributos que a DPS aceita do contribuinte (`pAliq_ppm` onde a DPS
 * aceitar); a SEFIN apura e o `open_notas_br` devolve em `apurado_pela_autoridade` (ONB-014). Os valores que a
 * autoridade apura NÃO são conferidos aritmeticamente aqui (ONB-014 [A CONFIRMAR] no Anexo I v1.02): o adaptador compara
 * o apurado com `conferencia_dz23` e gera aviso, sem mudar o estado.
 *
 * Fonte: Anexo I DPS v1.02 e XSD v1.02 (`evidencias/F04/K1/fontes/nfse-anexo-i-dps-v1.02`, `nfse-esquemas-xsd-v1.02`).
 */
import { defineModel, type ModelSpec } from './spec.js';

export function nfseSpec(model: 'nfse_nacional' | 'nfse'): ModelSpec {
  return {
    model,
    items: null,
    source: 'NFS-e Nacional: Anexo I DPS v1.02 e XSD v1.02 (serv.cServ.cTribNac, cNBS; valores.vServPrest.vServ)',
    required: [
      ...(model === 'nfse' ? [{ path: 'cMun', source: 'ONB-130: município (IBGE) no pedido para escolher o driver' }] : []),
      { path: 'serv.cServ.cTribNac', source: 'ONB-120 (PEND-51): código do serviço vem do DZ23' },
      { path: 'serv.cServ.cNBS', source: 'ONB-120 (PEND-51): NBS vem do DZ23' },
      { path: 'valores.vServPrest.vServ_cents' },
    ],
    sums: [],
    formulas: [],
    counts: [],
    arithmetic: [],
  };
}

export const nfseNacionalModel = defineModel(nfseSpec('nfse_nacional'));
