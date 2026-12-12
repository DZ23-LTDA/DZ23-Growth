/**
 * F4-E4: o lado do `open_notas_br` no simulador para a NF-e complementar (finNFe 2) e de devolução (finNFe 4): o modelo tem
 * de oferecer a finalidade (`/v2/capacidades` → `finalidades`) e o documento tem de referenciar a nota original
 * (`ide.NFref[].refNFe`, chave de 44 posições com DV — MOC 7.0 Anexo I, grupo BA; contrato ONB-102). Recusa 422, sem
 * transmitir. Implementação independente do adaptador do DZ23 (só o DV da chave é o mesmo, da A6).
 */
import { isValidAccessKey } from '../../../shared/src/fiscal-keys.js';
import { Recusa, ehObjeto, pegar } from './envelope.js';

import type { ModeloSimulado } from './modelos/index.js';

const FINALIDADE: Readonly<Record<string, string>> = { '2': 'complementar', '4': 'devolucao' };

export function conferirReferencias(modelo: ModeloSimulado, documento: Record<string, unknown>): void {
  const ide = ehObjeto(documento.ide) ? documento.ide : {};
  const finalidade = FINALIDADE[String(ide.finNFe ?? '1')];
  if (!finalidade) return;
  if (!(modelo.finalidades ?? []).includes(finalidade)) {
    throw new Recusa(422, 'FINALIDADE_INDISPONIVEL', `o modelo ${modelo.tipo} não emite nota ${finalidade}`, [{ campo: 'ide.finNFe', problema: 'finalidade não oferecida' }]);
  }
  const chaves = pegar(documento, 'ide.NFref.refNFe');
  if (chaves.length === 0) {
    throw new Recusa(422, 'REFERENCIA_OBRIGATORIA', 'devolução e complementar referenciam a chave da nota original (grupo BA)', [{ campo: 'ide.NFref.refNFe', problema: 'obrigatório' }]);
  }
  if (chaves.some((chave) => typeof chave !== 'string' || !isValidAccessKey(chave))) {
    throw new Recusa(422, 'REFERENCIA_INVALIDA', 'chave referenciada com 44 posições e DV válido', [{ campo: 'ide.NFref.refNFe', problema: 'formato' }]);
  }
}
