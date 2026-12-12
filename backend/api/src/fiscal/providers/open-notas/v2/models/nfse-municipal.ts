/**
 * F4-D3b: NFS-e municipal (ABRASF e leiautes próprios) no contrato v2 (ONB-130 a 133): mesmo pedido de tributos da NFS-e
 * Nacional (ONB-132, o driver do município traduz) + o município (`cMun`, IBGE) para o `open_notas_br` escolher o driver.
 * Manual de cada prefeitura não baixado (ONB-031 [A CONFIRMAR] por município): nenhuma regra municipal inventada aqui.
 */
import { nfseSpec } from './nfse-nacional.js';
import { defineModel } from './spec.js';

export const nfseMunicipalModel = defineModel(nfseSpec('nfse'));
