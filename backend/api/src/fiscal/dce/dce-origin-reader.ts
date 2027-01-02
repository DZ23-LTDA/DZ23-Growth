/**
 * F4-M4: leitor de origem `declaracao_conteudo` para a emissão da D4 (porta `FiscalOriginReader`). Lê a declaração e as
 * pessoas NO SERVIDOR, na transação da emissão, sem imposto. O dono da operação é quem criou a declaração ("só os seus",
 * R-F4-01); a declaração de outra empresa não existe para quem emite (RLS + escopo).
 *
 * O `payload` leva a declaração resolvida (`payload.dce`), que só o compositor da DC-e lê; nunca vai ao navegador.
 */

import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { assertOriginReach } from '../origins/sale-origin.reader.js';
import { resolveDce } from './dce-resolver.js';

import type { FiscalOriginKind, FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { DceBackend } from './dce-data.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const notFound = () => new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'A declaração de conteúdo não foi encontrada nesta empresa. Confira a lista de declarações.');

export function createDceOriginReader<Tx>(options: { backend: Pick<DceBackend<Tx>, 'declarations' | 'parties' | 'establishments' | 'municipalities'> }): FiscalOriginReader {
  const { backend } = options;
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'declaracao_conteudo') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      if (!UUID.test(origin.id)) throw notFound();
      const declaration = await backend.declarations.find(tx as Tx, scope, origin.id.toLowerCase());
      if (!declaration) throw notFound();
      assertOriginReach(actor, declaration.createdBy, notFound);
      const resolved = await resolveDce(backend, tx as Tx, scope, declaration);
      return {
        kind: 'declaracao_conteudo',
        id: declaration.id,
        ownerUserId: declaration.createdBy,
        factDate: declaration.factDate,
        recipientPartyId: declaration.recipientPartyId,
        referencedDocumentId: null,
        payload: { dce: resolved },
      };
    },
  };
}

/**
 * Despachante de leitores de origem: cada `kind` vai ao seu leitor; o que não tem leitor próprio vai ao `fallback`
 * (a origem manual da D4 e, depois, venda, contrato e PDV da H1). Junção: o roteiro do app monta com os leitores
 * que existirem.
 */
export function dispatchFiscalOriginReaders(readers: Partial<Record<FiscalOriginKind, FiscalOriginReader>>, fallback: FiscalOriginReader): FiscalOriginReader {
  return {
    read(tx, scope, origin, actor) {
      const reader = readers[origin.kind];
      return (reader ?? fallback).read(tx, scope, origin, actor);
    },
  };
}
