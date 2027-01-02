/**
 * F4-M1: leitor da origem 'prestacao_transporte' para o serviço de emissão da D4 (porta `FiscalOriginReader`). A M1 não
 * emite por fora: a D4 chama este leitor na MESMA transação da reserva da nota (RLS da empresa), confere "só os seus"
 * pelo dono devolvido aqui e a regra "uma nota viva por origem".
 *
 * Devolve a prestação na versão atual, as pessoas (cadastro F2 + endereço principal), o emitente (estabelecimento A3) e
 * se o RNTRC está configurado no emissor (sim/não; o número nunca vem). O destinatário da nota (`recipientPartyId`) é o
 * TOMADOR — quem paga o frete e recebe a cobrança.
 *
 * `routeFiscalOriginReaders` junta os leitores por tipo de origem (manual da D4, prestação da M1, venda/contrato/PDV da
 * H1...): tipo sem leitor → 409 FISCAL_ORIGIN_KIND_NOT_AVAILABLE.
 */
import { FiscalIssuanceError } from '../issuance/fiscal-document.types.js';
import { UUID_PATTERN } from '../issuance/reference.js';
import { assertOriginReach } from '../origins/sale-origin.reader.js';
import { PostgresTransportServiceRepository } from './transport-service.repository.js';

import type { FiscalOriginKind, FiscalOriginReader, FiscalOriginSnapshot } from '../issuance/fiscal-document.types.js';
import type { CteOriginPayload } from './cte-document.builder.js';
import type { TransportServiceRepository } from './transport-service.repository.js';

const notFound = () => new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'A prestação de transporte não foi encontrada nesta empresa. Confira a lista de prestações.');

export function createCteOriginReader<Tx>(repository: TransportServiceRepository<Tx>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor): Promise<FiscalOriginSnapshot> {
      if (origin.kind !== 'prestacao_transporte') throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      if (typeof origin.id !== 'string' || !UUID_PATTERN.test(origin.id)) throw notFound();
      const row = await repository.findById(tx as Tx, scope, origin.id.toLowerCase());
      if (!row) throw notFound();
      assertOriginReach(actor, row.ownerId, notFound);
      const ids = [...new Set([...row.parties.map((party) => party.partyId), ...row.deliveries.map((delivery) => delivery.recipientPartyId)])];
      const snapshots = await repository.partySnapshots(tx as Tx, scope, ids);
      if (snapshots.length !== ids.length) {
        throw new FiscalIssuanceError('FISCAL_ORIGIN_NOT_FOUND', 'Uma pessoa da prestação não está mais no cadastro (apagada ou anonimizada). Corrija a prestação antes de emitir.',
          { missing: ids.filter((id) => !snapshots.some((snapshot) => snapshot.partyId === id)) });
      }
      const emitter = await repository.emitter(tx as Tx, scope, row.establishmentId);
      if (!emitter) throw new FiscalIssuanceError('FISCAL_ESTABLISHMENT_NOT_FOUND');
      const carrier = await repository.carrierSettings(tx as Tx, scope, row.establishmentId);
      const { tenantId: _t, companyId: _c, createIdempotencyKeyHash: _k, createRequestHash: _h, lastUpdateKeyHash: _u, lastUpdateRequestHash: _r, ...service } = row;
      const takerRole = row.taker === 'outro' ? 'tomador_outro' : row.taker;
      const payload: CteOriginPayload = {
        service,
        parties: Object.fromEntries(snapshots.map((snapshot) => [snapshot.partyId, snapshot])),
        emitter,
        carrier,
      };
      return {
        kind: 'prestacao_transporte',
        id: row.id,
        ownerUserId: row.ownerId,
        factDate: row.factDate,
        recipientPartyId: row.parties.find((party) => party.role === takerRole)?.partyId ?? null,
        referencedDocumentId: null,
        payload: payload as unknown as Readonly<Record<string, unknown>>,
      };
    },
  };
}

/** Leitor da prestação no Postgres (a transação é a da D4, já no escopo da empresa). */
export const cteOriginReader: FiscalOriginReader = createCteOriginReader(new PostgresTransportServiceRepository() as unknown as TransportServiceRepository<unknown>);

/** Junta leitores por tipo de origem; tipo sem leitor → 409 FISCAL_ORIGIN_KIND_NOT_AVAILABLE. */
export function routeFiscalOriginReaders(readers: Partial<Record<FiscalOriginKind, FiscalOriginReader>>): FiscalOriginReader {
  return {
    async read(tx, scope, origin, actor) {
      const reader = readers[origin.kind];
      if (!reader) throw new FiscalIssuanceError('FISCAL_ORIGIN_KIND_NOT_AVAILABLE', undefined, { originKind: origin.kind });
      return reader.read(tx, scope, origin, actor);
    },
  };
}
