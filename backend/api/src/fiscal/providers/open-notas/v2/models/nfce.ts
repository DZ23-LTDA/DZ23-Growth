/**
 * F4-D3b: NFC-e (modelo 65) no contrato v2 (ONB-110). Mesmo leiaute e mesmas regras de total e de tributo da NF-e
 * (MOC 7.0 Anexo I vale para 55 e 65; regra W16-10 aplica-se aos dois modelos). Consumidor pode não ser identificado
 * (sem `dest`).
 */
import { nfeSpec } from './nfe.js';
import { defineModel } from './spec.js';

export const nfceModel = defineModel(nfeSpec('nfce'));
