/**
 * F4-H1: o que o rascunho por modelo lê fora da origem — estabelecimento (A3, com `missingFiscalData`), matriz e regras
 * de operação vigentes (C2) — a partir dos serviços dessas tarefas (Postgres no app; memória nos testes).
 *
 * Com `tx` (o compositor, dentro da transação da emissão) a leitura usa a MESMA transação: nenhuma conexão a mais do
 * pool enquanto a emissão está aberta. Sem `tx` (a prévia, fora de transação) os serviços abrem a deles.
 */

import { EstablishmentError, EstablishmentService, postgresEstablishmentBackend, toEstablishment } from '../../establishments/index.js';
import { FiscalProfileService, postgresFiscalProfileBackend, toOperationRule } from '../profile/index.js';
import { instantKey } from '../tax-rules/index.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { Establishment } from '../../establishments/establishment.types.js';
import type { ApproximateTaxTable } from '../approximate-taxes/index.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { OperationRule } from '../profile/fiscal-profile.types.js';
import type { TaxClock } from '../tax-rules/tax-rule.types.js';
import type { OriginFiscalServiceDependencies } from './origin-fiscal.service.js';

/** A matriz vem inteira: quem precisa do dia da empresa usa o fuso dela. */
type Drafts = Omit<OriginFiscalServiceDependencies['drafts'], 'headOffice'> & { headOffice(scope: FiscalScope): Promise<Establishment | null> };

const notFound = (error: unknown, code: string) => error instanceof EstablishmentError && error.code === code;

/** A partir dos serviços (memória ou Postgres), sem usar a transação de quem chama. */
export function originDraftDependenciesFrom(parts: {
  establishments: Pick<EstablishmentService<unknown>, 'get' | 'headOffice'>;
  profiles: Pick<FiscalProfileService<unknown>, 'listOperationRules'>;
  clock: TaxClock;
}): Drafts {
  return {
    async establishment(scope: FiscalScope, id: string): Promise<Establishment | null> {
      try {
        return await parts.establishments.get(scope, id);
      } catch (error) {
        if (notFound(error, 'ESTABLISHMENT_NOT_FOUND')) return null;
        throw error;
      }
    },
    async headOffice(scope: FiscalScope) {
      try {
        return await parts.establishments.headOffice(scope);
      } catch (error) {
        if (notFound(error, 'ESTABLISHMENT_HEAD_OFFICE_NOT_FOUND')) return null;
        throw error;
      }
    },
    operationRules: (scope, factDate) => parts.profiles.listOperationRules(scope, factDate, parts.clock.now()),
  };
}

/** Postgres: com `tx`, lê na transação da emissão; sem `tx`, pelos serviços da A3 e da C2. `approximateTaxes`: só a emissão e a prévia da venda precisam. */
export function postgresOriginDraftDependencies(database: DatabaseService, clock: TaxClock, approximateTaxes?: ApproximateTaxTable): Drafts {
  const establishmentBackend = postgresEstablishmentBackend(database);
  const profileBackend = postgresFiscalProfileBackend(database);
  const own = originDraftDependenciesFrom({
    establishments: new EstablishmentService(establishmentBackend) as unknown as EstablishmentService<unknown>,
    profiles: new FiscalProfileService({ backend: profileBackend, clock }) as unknown as FiscalProfileService<unknown>,
    clock,
  });
  return {
    ...(approximateTaxes ? { approximateTaxes } : {}),
    async establishment(scope, id, tx) {
      if (tx === undefined) return own.establishment(scope, id);
      const row = await establishmentBackend.repository.find(tx as DatabaseTransaction, scope, id);
      return row ? toEstablishment(row) : null;
    },
    headOffice: (scope) => own.headOffice(scope),
    async operationRules(scope, factDate, tx): Promise<OperationRule[]> {
      if (tx === undefined) return own.operationRules(scope, factDate);
      const rows = await profileBackend.repository.operationRules(tx as DatabaseTransaction, scope, instantKey(clock.now()));
      return rows.filter((row) => row.validFrom <= factDate && (row.validTo === null || factDate < row.validTo)).map(toOperationRule);
    },
  };
}
