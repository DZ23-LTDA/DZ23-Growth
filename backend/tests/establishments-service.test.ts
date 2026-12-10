import { describe, expect, it } from 'vitest';

import {
  EstablishmentError,
  EstablishmentService,
  inMemoryEstablishmentBackend,
} from '../api/src/establishments/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { EstablishmentActorContext, EstablishmentInput } from '../api/src/establishments/index.js';

/*
 * F4-A3: regras dos estabelecimentos (matriz e filiais) sem HTTP, com o repositório em memória. O Postgres real
 * está em f4-estabelecimentos.integration.test.ts (banco descartável dz23_f4_a3).
 * Dados SINTETICOS: CNPJs com dígitos calculados pela regra da NTC 2025.001 (backend/shared/src/cnpj.ts), IE de SP
 * do roteiro do SINTEGRA, municípios IBGE de São Paulo (3550308) e Manaus (1302603).
 */
const SCOPE = { tenantId: 'tenant-sintetico-a3', companyId: 'empresa-a-sintetico' };
const OTHER = { tenantId: 'tenant-sintetico-a3', companyId: 'empresa-b-sintetico' };
const MATRIZ_CNPJ = '12345678000195';
const FILIAL_CNPJ = '12345678000276';
const ALFA_MATRIZ = '12ABC34501DE35';
const ALFA_FILIAL = '12ABC345000269';

function fixture(options: { timeZone?: string } = {}) {
  const backend = inMemoryEstablishmentBackend({
    now: () => new Date('2026-12-10T15:00:00.000Z'),
    companyTimeZone: (scope) => (scope.companyId === SCOPE.companyId ? options.timeZone ?? 'America/Sao_Paulo' : 'America/Sao_Paulo'),
  });
  const service = new EstablishmentService(backend);
  const events: AuditEvent[] = [];
  const ctx = (scope = SCOPE, actorId = 'dono-sintetico'): EstablishmentActorContext => ({
    scope, actorId, audit: async (event) => { events.push(event); },
  });
  return { backend, service, events, ctx };
}

let seq = 0;
const key = () => `chave-sintetico-a3-${++seq}-0000`;

function input(overrides: Partial<EstablishmentInput> = {}): EstablishmentInput {
  return {
    name: 'Matriz SINTETICO',
    cnpj: MATRIZ_CNPJ,
    isHeadOffice: true,
    stateRegistration: '110.042.490.114',
    municipalRegistration: 'IM-SINTETICO-1',
    cityIbge: '3550308',
    uf: 'SP',
    address: { street: 'Rua SINTETICO', number: '100', district: 'Centro', postalCode: '01001000', complement: null },
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<EstablishmentError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(EstablishmentError);
  return error as EstablishmentError;
}

describe('F4-A3: CNPJ do estabelecimento', () => {
  it('aceita CNPJ alfanumérico normalizado', async () => {
    const { service, ctx } = fixture();
    const matriz = await service.create(ctx(), input({ cnpj: '12.abc.345/01de-35' }), key());
    expect(matriz.cnpj).toBe(ALFA_MATRIZ);
    const filial = await service.create(ctx(), input({ name: 'Filial SINTETICO', isHeadOffice: false, cnpj: '12.ABC.345/0002-69' }), key());
    expect(filial.cnpj).toBe(ALFA_FILIAL);
    expect(filial.isHeadOffice).toBe(false);

    const numeric = fixture();
    expect((await numeric.service.create(numeric.ctx(), input({ cnpj: '12.345.678/0001-95' }), key())).cnpj).toBe(MATRIZ_CNPJ);
  });

  it('recusa CNPJ com dígito errado, com letra nos dígitos verificadores e só com zeros', async () => {
    const { service, ctx } = fixture();
    for (const cnpj of ['12345678000196', '12ABC34501DEAB', '00000000000000', '1234567800019']) {
      const error = await failure(service.create(ctx(), input({ cnpj }), key()));
      expect(error.code, cnpj).toBe('ESTABLISHMENT_CNPJ_INVALID');
      expect(error.statusCode).toBe(422);
    }
  });

  it('filial precisa ter a mesma raiz (8 primeiras posições) do CNPJ da matriz', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), input(), key());
    const error = await failure(service.create(ctx(), input({ isHeadOffice: false, cnpj: '98765432000198' }), key()));
    expect(error.code).toBe('ESTABLISHMENT_CNPJ_ROOT_MISMATCH');
  });

  it('o mesmo CNPJ duas vezes na empresa é recusado; em outra empresa, aceito', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), input(), key());
    await service.create(ctx(), input({ isHeadOffice: false, cnpj: FILIAL_CNPJ, name: 'Filial 2' }), key());
    const error = await failure(service.create(ctx(), input({ isHeadOffice: false, cnpj: FILIAL_CNPJ, name: 'Filial 3' }), key()));
    expect(error.code).toBe('ESTABLISHMENT_CNPJ_DUPLICATE');
    expect(error.statusCode).toBe(409);
    expect((await service.create(ctx(OTHER), input(), key())).cnpj).toBe(MATRIZ_CNPJ);
  });

  it('CNPJ trava depois da primeira nota', async () => {
    const { service, ctx, backend } = fixture();
    const matriz = await service.create(ctx(), input(), key());
    const filial = await service.create(ctx(), input({ isHeadOffice: false, cnpj: FILIAL_CNPJ, name: 'Filial' }), key());
    // Antes de qualquer nota, o CNPJ da filial ainda pode ser corrigido.
    const fixed = await service.update(ctx(), filial.id, { cnpj: '12.345.678/0002-76' });
    expect(fixed.cnpj).toBe(FILIAL_CNPJ);

    backend.memory.documents.record(SCOPE, matriz.id);
    const error = await failure(service.update(ctx(), matriz.id, { cnpj: ALFA_MATRIZ }));
    expect(error.code).toBe('ESTABLISHMENT_CNPJ_LOCKED');
    expect(error.statusCode).toBe(409);
    // O mesmo CNPJ (só com máscara) não é mudança; os demais campos continuam editáveis.
    expect((await service.update(ctx(), matriz.id, { cnpj: '12.345.678/0001-95', name: 'Matriz renomeada' })).name).toBe('Matriz renomeada');
    expect((await service.get(SCOPE, matriz.id)).cnpj).toBe(MATRIZ_CNPJ);
  });
});

describe('F4-A3: matriz', () => {
  it('recusa segunda matriz', async () => {
    const { service, ctx } = fixture();
    await service.create(ctx(), input(), key());
    const error = await failure(service.create(ctx(), input({ cnpj: FILIAL_CNPJ, name: 'Outra matriz' }), key()));
    expect(error.code).toBe('ESTABLISHMENT_HEAD_OFFICE_EXISTS');
    expect(error.statusCode).toBe(409);
  });

  it('a primeira unidade da empresa é a matriz; filial sem matriz é recusada', async () => {
    const { service, ctx } = fixture();
    const error = await failure(service.create(ctx(), input({ isHeadOffice: false }), key()));
    expect(error.code).toBe('ESTABLISHMENT_HEAD_OFFICE_REQUIRED');
  });

  it('headOffice devolve a matriz; sem matriz, 404 com a próxima ação', async () => {
    const { service, ctx } = fixture();
    const missing = await failure(service.headOffice(SCOPE));
    expect(missing.code).toBe('ESTABLISHMENT_HEAD_OFFICE_NOT_FOUND');
    expect(missing.statusCode).toBe(404);
    expect(missing.message).toMatch(/Configurações fiscais/u);
    const matriz = await service.create(ctx(), input(), key());
    expect((await service.headOffice(SCOPE)).id).toBe(matriz.id);
  });

  it('matriz não é desativada; filial é', async () => {
    const { service, ctx } = fixture();
    const matriz = await service.create(ctx(), input(), key());
    const filial = await service.create(ctx(), input({ isHeadOffice: false, cnpj: FILIAL_CNPJ, name: 'Filial' }), key());
    expect((await failure(service.update(ctx(), matriz.id, { active: false }))).code).toBe('ESTABLISHMENT_HEAD_OFFICE_INACTIVE');
    expect((await service.update(ctx(), filial.id, { active: false })).active).toBe(false);
  });
});

describe('F4-A3: IE, IM, município e fuso', () => {
  it('fuso padrão é o da empresa (companies.timezone); fuso próprio precisa ser nome IANA', async () => {
    const { service, ctx } = fixture({ timeZone: 'America/Manaus' });
    const matriz = await service.create(ctx(), input({ cityIbge: '1302603', uf: 'AM', stateRegistration: '04.123.456-1' }), key());
    expect(matriz.timeZone).toBe('America/Manaus');
    const filial = await service.create(ctx(), input({ isHeadOffice: false, cnpj: FILIAL_CNPJ, name: 'Filial SP', timeZone: 'America/Sao_Paulo' }), key());
    expect(filial.timeZone).toBe('America/Sao_Paulo');
    for (const timeZone of ['BRT', 'UTC-3', 'America/Nao_Existe']) {
      expect((await failure(service.update(ctx(), filial.id, { timeZone }))).code, timeZone).toBe('ESTABLISHMENT_TIME_ZONE_INVALID');
    }
  });

  it('IE conferida pela UF (dígito); "ISENTO" aceito; UF da IE padrão = UF do estabelecimento', async () => {
    const { service, ctx } = fixture();
    const matriz = await service.create(ctx(), input(), key());
    expect(matriz).toMatchObject({ stateRegistration: '110042490114', stateRegistrationUf: 'SP' });
    expect((await service.update(ctx(), matriz.id, { stateRegistration: 'isento' })).stateRegistration).toBe('ISENTO');
    expect((await failure(service.update(ctx(), matriz.id, { stateRegistration: '110042490115' }))).code).toBe('ESTABLISHMENT_STATE_REGISTRATION_INVALID');
    const cleared = await service.update(ctx(), matriz.id, { stateRegistration: null });
    expect(cleared).toMatchObject({ stateRegistration: null, stateRegistrationUf: null });
  });

  it('município IBGE de 7 dígitos e da mesma UF; UF da lista; CEP de 8 dígitos', async () => {
    const { service, ctx } = fixture();
    expect((await failure(service.create(ctx(), input({ cityIbge: '1302603' }), key()))).code).toBe('ESTABLISHMENT_CITY_UF_MISMATCH');
    expect((await failure(service.create(ctx(), input({ cityIbge: '355030' }), key()))).code).toBe('ESTABLISHMENT_INVALID');
    expect((await failure(service.create(ctx(), input({ uf: 'XX' }), key()))).code).toBe('ESTABLISHMENT_INVALID');
    const badCep = input({ address: { street: 'Rua', number: '1', district: 'Centro', postalCode: '0100100', complement: null } });
    expect((await failure(service.create(ctx(), badCep, key()))).code).toBe('ESTABLISHMENT_INVALID');
  });
});

describe('F4-A3: idempotência, empresa e trilha', () => {
  it('mesma chave e mesmo corpo devolvem o mesmo; mesma chave com outro corpo → 409', async () => {
    const { service, ctx, events } = fixture();
    const once = key();
    const first = await service.createWithReplay(ctx(), input(), once);
    const again = await service.createWithReplay(ctx(), input({ cnpj: '12.345.678/0001-95' }), once);
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, establishment: { id: first.establishment.id } });
    const conflict = await failure(service.create(ctx(), input({ name: 'Outro nome' }), once));
    expect(conflict.code).toBe('ESTABLISHMENT_IDEMPOTENCY_CONFLICT');
    expect(events.filter((event) => event.action === 'fiscal_setup.establishment.create')).toHaveLength(1);
  });

  it('empresa B não lê nem altera estabelecimento da A (404)', async () => {
    const { service, ctx } = fixture();
    const matriz = await service.create(ctx(), input(), key());
    expect(await service.list(OTHER)).toEqual([]);
    expect((await failure(service.get(OTHER, matriz.id))).code).toBe('ESTABLISHMENT_NOT_FOUND');
    expect((await failure(service.update(ctx(OTHER), matriz.id, { name: 'Invadido' }))).code).toBe('ESTABLISHMENT_NOT_FOUND');
  });

  it('a trilha recebe antes e depois sem dado de endereço; alteração vazia → 400', async () => {
    const { service, ctx, events } = fixture();
    const matriz = await service.create(ctx(), input(), key());
    await service.update(ctx(), matriz.id, { name: 'Matriz nova' });
    const update = events.find((event) => event.action === 'fiscal_setup.establishment.update');
    expect(update).toMatchObject({ resource: 'company_establishments', recordId: matriz.id, before: { name: 'Matriz SINTETICO' }, after: { name: 'Matriz nova' } });
    expect(JSON.stringify(events)).not.toContain('Rua SINTETICO');
    const empty = await failure(service.update(ctx(), matriz.id, {}));
    expect(empty.code).toBe('ESTABLISHMENT_PATCH_EMPTY');
    expect(empty.statusCode).toBe(400);
  });

  it('estabelecimento sem endereço completo (vindo da migração) aponta o que falta', async () => {
    const { service, backend } = fixture();
    const legacy = await backend.memory.repository.seed(SCOPE, {
      name: 'Matriz', cnpj: MATRIZ_CNPJ, isHeadOffice: true, timeZone: 'America/Sao_Paulo', cityIbge: null, uf: 'SP',
    });
    expect((await service.get(SCOPE, legacy.id)).missingFiscalData).toEqual(['cityIbge', 'street', 'number', 'district', 'postalCode']);
  });
});
