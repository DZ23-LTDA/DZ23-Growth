import type { BusinessUnitRepository } from './business-unit.repository.js';
import { BusinessUnitError } from './business-unit.types.js';
import type { BusinessUnitScope, CreateBusinessUnitInput } from './business-unit.types.js';

export class BusinessUnitService {
  constructor(private readonly repository: BusinessUnitRepository) {}
  list(scope: BusinessUnitScope) { return this.repository.list(validScope(scope)); }
  async get(scope: BusinessUnitScope, id: string) {
    const unit = await this.repository.find(validScope(scope), id);
    if (!unit) throw new BusinessUnitError('BUSINESS_UNIT_NOT_FOUND', 'Unidade não encontrada.', 404);
    return unit;
  }
  create(input: CreateBusinessUnitInput) {
    validScope(input);
    return this.repository.create({ ...input, code: normalizeCode(input.code), name: input.name.trim() });
  }
}

function validScope<T extends BusinessUnitScope>(scope: T): T {
  if (!scope.tenantId.trim() || !scope.companyId.trim()) throw new BusinessUnitError('BUSINESS_UNIT_SCOPE_REQUIRED', 'Empresa obrigatória.', 400);
  return scope;
}
function normalizeCode(code: string): string {
  const normalized = code.trim().toUpperCase().replace(/[^A-Z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '');
  if (!/^[A-Z0-9][A-Z0-9_-]{0,31}$/u.test(normalized)) throw new BusinessUnitError('BUSINESS_UNIT_CODE_INVALID', 'Informe um código curto usando letras ou números.', 400);
  return normalized;
}
