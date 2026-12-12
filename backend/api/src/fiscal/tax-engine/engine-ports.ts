/**
 * F4-C3: adaptadores das portas do motor para o que já existe — o resolvedor da C1 (`TaxRuleResolver`, ligado ao
 * escopo de quem calcula) e a tabela de referência fiscal pela data do fato (B1/B6, `FiscalReferenceRepository`).
 * Quem monta (prévia da C5, emissão da D4) passa o resultado para `calculateTaxes`. Sem relógio aqui.
 */

import { pickRepresentative } from '../../fiscal-reference/fiscal-reference.repository.js';

import type { FiscalCodeType } from '../../../../shared/src/fiscal-codes.js';
import type { FiscalReferenceRepository } from '../../fiscal-reference/fiscal-reference.repository.js';
import type { TaxRuleResolver, TaxRuleResolverScope } from '../tax-rules/tax-rule.types.js';
import type { BoundTaxRuleResolve, FiscalCodeLookup, FiscalCodeStatus } from './calculation.types.js';

/** Resolvedor da C1 ligado ao escopo (inquilino, empresa, estabelecimento). */
export function bindTaxRuleResolver(resolver: TaxRuleResolver, scope: TaxRuleResolverScope): BoundTaxRuleResolve {
  return (query) => resolver.resolve(scope, query);
}

/**
 * Consulta de código fiscal pela data do fato sobre a tabela global de referência (RLS por inquilino): vale →
 * linha com atributos; existe mas não vale → vigência; não existe → `not_found` (ou `table_missing` se a tabela do
 * tipo nem foi carregada).
 */
export function fiscalCodeLookupFromRepository(repository: FiscalReferenceRepository, tenantId: string): FiscalCodeLookup {
  return async (type: FiscalCodeType, code: string, factDate: string): Promise<FiscalCodeStatus> => {
    const valid = await repository.findValid(type, code, factDate, tenantId);
    if (valid) {
      return { status: 'valid', validFrom: valid.validFrom, validTo: valid.validTo, source: valid.source, sourceVersion: valid.sourceVersion,
        attributes: valid.attributes };
    }
    const picked = pickRepresentative(await repository.findByCode({ tenantId, type, code }), factDate);
    if (picked) return { status: 'not_valid_on', validFrom: picked.row.validFrom, validTo: picked.row.validTo };
    return (await repository.hasAny(type, tenantId)) ? { status: 'not_found' } : { status: 'table_missing' };
  };
}
