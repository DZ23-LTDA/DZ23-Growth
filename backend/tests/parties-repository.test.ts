import { describe, expect, it } from 'vitest';

import {
  InMemoryPartiesRepository,
  PartiesRepositoryError,
  buildPartySearchText,
  centsToNumeric,
  normalizePartySearchTerm,
  numericToCents,
} from '../api/src/parties/index.js';

import type { PartyInput, PartyScope } from '../api/src/parties/index.js';

/*
 * F2-B1: repositório de pessoas em memória (app de teste e desenvolvimento sem banco). Ele reproduz o
 * contrato do Postgres (migração 20261202000400_f2_pessoas.sql): isolamento por empresa, papéis não
 * vazios, documento único por empresa entre os cadastros vivos, exclusão lógica e busca normalizada.
 * O mesmo comportamento no banco real fica em parties.integration.test.ts (dz23_f2_b1).
 */
const scopeA: PartyScope = { tenantId: 'tenant-b1', companyId: 'empresa-a' };
const scopeB: PartyScope = { tenantId: 'tenant-b1', companyId: 'empresa-b' };
const actor = 'usuario-1';
const tx = {};

// CNPJ e CPF sintéticos com DV válido, só para teste.
const CNPJ = '11222333000181';
const CPF = '52998224725';

function customer(overrides: Partial<PartyInput> = {}): PartyInput {
  return {
    kind: 'pj',
    roles: ['customer'],
    name: 'Mercado Bom Preço Ltda',
    tradeName: 'Bom Preço',
    document: { kind: 'cnpj', value: CNPJ },
    email: 'compras@bompreco.example',
    phone: '(11) 3333-4444',
    taxpayerIndicator: 'contribuinte',
    stateRegistration: '110042490114',
    stateRegistrationUf: 'SP',
    tags: ['atacado'],
    addresses: [{ kind: 'principal', postalCode: '01310-100', street: 'Av. Paulista', number: '1000', city: 'São Paulo', cityIbge: '3550308', state: 'SP' }],
    contacts: [{ name: 'Ana Compras', email: 'ana@bompreco.example', isBilling: true }],
    creditLimitCents: 1_500_000,
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('esperava erro');
}

describe('F2-B1: repositório de pessoas em memória', () => {
  it('cria e lê a pessoa com endereços e contatos, com valores padrão do banco', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);

    expect(created.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(created).toMatchObject({
      kind: 'pj',
      roles: ['customer'],
      name: 'Mercado Bom Preço Ltda',
      document: { kind: 'cnpj', value: CNPJ },
      taxpayerIndicator: 'contribuinte',
      creditLimitCents: 1_500_000,
      creditStatus: 'sem_consulta',
      active: true,
      ownerId: actor,
      isDemo: false,
      tags: ['atacado'],
    });
    expect(created.addresses).toHaveLength(1);
    expect(created.addresses[0]).toMatchObject({ kind: 'principal', postalCode: '01310100', country: 'BR', city: 'São Paulo' });
    expect(created.addresses[0]?.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(created.contacts).toEqual([expect.objectContaining({ name: 'Ana Compras', isBilling: true })]);

    const read = await repository.get(scopeA, created.id);
    expect(read).toEqual(created);
    expect(await repository.findByDocument(scopeA, { kind: 'cnpj', value: CNPJ })).toEqual(created);
  });

  it('aceita o id informado (migração dos registros antigos usa o mesmo id)', async () => {
    const repository = new InMemoryPartiesRepository();
    const id = '0d4b3f1e-6a1c-4f7e-9a51-1f0b8c2d3e4f';
    const created = await repository.create(tx, scopeA, customer({ id, legacySource: 'workspace_records:contacts' }), actor);
    expect(created.id).toBe(id);
    const error = await errorOf(repository.create(tx, scopeA, customer({ id, document: undefined }), actor));
    expect(error).toBeInstanceOf(PartiesRepositoryError);
    expect(error).toMatchObject({ code: 'PARTY_ID_CONFLICT' });
  });

  it('list({ roles: [supplier] }) não traz quem é só cliente; quem tem os dois papéis aparece', async () => {
    const repository = new InMemoryPartiesRepository();
    await repository.create(tx, scopeA, customer({ name: 'Só Cliente', document: undefined }), actor);
    const both = await repository.create(tx, scopeA, customer({ name: 'Cliente e Fornecedor', roles: ['customer', 'supplier'], document: undefined }), actor);
    const supplier = await repository.create(tx, scopeA, customer({ name: 'Só Fornecedor', roles: ['supplier'], document: undefined }), actor);
    const carrier = await repository.create(tx, scopeA, customer({ name: 'Transportadora', roles: ['carrier'], document: undefined }), actor);

    const suppliers = await repository.list(scopeA, { roles: ['supplier'], page: 1, pageSize: 20 });
    expect(suppliers.items.map((party) => party.id).sort()).toEqual([both.id, supplier.id].sort());
    expect(suppliers.total).toBe(2);

    const supplierOrCarrier = await repository.list(scopeA, { roles: ['supplier', 'carrier'], page: 1, pageSize: 20 });
    expect(supplierOrCarrier.items.map((party) => party.name)).toEqual(['Cliente e Fornecedor', 'Só Fornecedor', 'Transportadora']);
    expect(supplierOrCarrier.items.map((party) => party.id)).toContain(carrier.id);
  });

  it('documento repetido na mesma empresa → PARTY_DOCUMENT_DUPLICATE com existingId; outra empresa pode', async () => {
    const repository = new InMemoryPartiesRepository();
    const first = await repository.create(tx, scopeA, customer(), actor);
    const error = await errorOf(repository.create(tx, scopeA, customer({ name: 'Outro nome' }), actor));
    expect(error).toBeInstanceOf(PartiesRepositoryError);
    expect(error).toMatchObject({ code: 'PARTY_DOCUMENT_DUPLICATE', existingId: first.id });

    const inB = await repository.create(tx, scopeB, customer(), actor);
    expect(inB.id).not.toBe(first.id);
    expect((await repository.list(scopeA, { page: 1, pageSize: 20 })).total).toBe(1);
  });

  it('documento repetido também é recusado ao alterar outra pessoa', async () => {
    const repository = new InMemoryPartiesRepository();
    const first = await repository.create(tx, scopeA, customer(), actor);
    const second = await repository.create(tx, scopeA, customer({ name: 'Segunda', document: { kind: 'cnpj', value: '11444777000161' } }), actor);
    const error = await errorOf(repository.update(tx, scopeA, second.id, { document: { kind: 'cnpj', value: CNPJ } }, actor));
    expect(error).toMatchObject({ code: 'PARTY_DOCUMENT_DUPLICATE', existingId: first.id });
    // Alterar a própria pessoa mantendo o documento não é duplicidade.
    const same = await repository.update(tx, scopeA, first.id, { document: { kind: 'cnpj', value: CNPJ }, name: 'Novo nome' }, actor);
    expect(same.after.name).toBe('Novo nome');
  });

  it('softDelete some da lista, do get e da busca por documento, e libera o documento', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);
    await repository.softDelete(tx, scopeA, created.id, 'usuario-2');

    expect((await repository.list(scopeA, { page: 1, pageSize: 20 })).items).toEqual([]);
    expect(await repository.get(scopeA, created.id)).toBeNull();
    expect(await repository.findByDocument(scopeA, { kind: 'cnpj', value: CNPJ })).toBeNull();

    const again = await repository.create(tx, scopeA, customer(), actor);
    expect(again.id).not.toBe(created.id);
    const error = await errorOf(repository.softDelete(tx, scopeA, created.id, actor));
    expect(error).toMatchObject({ code: 'PARTY_NOT_FOUND' });
  });

  it('update devolve antes e depois, troca endereços e contatos e não muda dono nem criação', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);
    const { before, after } = await repository.update(tx, scopeA, created.id, {
      roles: ['customer', 'supplier'],
      addresses: [{ kind: 'entrega', city: 'Campinas', state: 'SP' }],
      contacts: [],
      creditLimitCents: null,
      active: false,
    }, 'usuario-2');

    expect(before).toEqual(created);
    expect(after.roles).toEqual(['customer', 'supplier']);
    expect(after.addresses).toEqual([expect.objectContaining({ kind: 'entrega', city: 'Campinas', country: 'BR' })]);
    expect(after.contacts).toEqual([]);
    expect(after.creditLimitCents).toBeNull();
    expect(after.active).toBe(false);
    expect(after.ownerId).toBe(actor);
    expect(after.createdAt).toBe(created.createdAt);
    expect(await repository.get(scopeA, created.id)).toEqual(after);

    const missing = await errorOf(repository.update(tx, scopeB, created.id, { name: 'invasor' }, actor));
    expect(missing).toMatchObject({ code: 'PARTY_NOT_FOUND' });
  });

  it('empresa B não lê nem altera pessoa da A', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);
    expect(await repository.get(scopeB, created.id)).toBeNull();
    expect(await repository.findByDocument(scopeB, { kind: 'cnpj', value: CNPJ })).toBeNull();
    expect((await repository.list(scopeB, { page: 1, pageSize: 20 })).items).toEqual([]);
    expect(await errorOf(repository.softDelete(tx, scopeB, created.id, actor))).toMatchObject({ code: 'PARTY_NOT_FOUND' });
    expect(await repository.get(scopeA, created.id)).not.toBeNull();
  });

  it('busca sem acento e sem máscara: nome, fantasia, documento com e sem máscara, e-mail e telefone', async () => {
    const repository = new InMemoryPartiesRepository();
    const joao = await repository.create(tx, scopeA, customer({
      kind: 'pf', name: 'João da Silva', tradeName: undefined, document: { kind: 'cpf', value: CPF },
      email: 'joao@exemplo.example', phone: '(11) 98765-4321', stateRegistration: undefined, stateRegistrationUf: undefined,
      taxpayerIndicator: 'nao_contribuinte',
    }), actor);
    await repository.create(tx, scopeA, customer(), actor);

    for (const term of ['joao da silva', 'JOÃO', '529.982.247-25', '52998224725', 'joao@exemplo', '98765-4321', '11987654321']) {
      const found = await repository.list(scopeA, { search: term, page: 1, pageSize: 20 });
      expect(found.items.map((party) => party.id), term).toEqual([joao.id]);
    }
    const byCnpj = await repository.list(scopeA, { search: '11.222.333/0001-81', page: 1, pageSize: 20 });
    expect(byCnpj.items.map((party) => party.name)).toEqual(['Mercado Bom Preço Ltda']);
    // Curinga do LIKE é texto literal.
    expect((await repository.list(scopeA, { search: '%', page: 1, pageSize: 20 })).items).toEqual([]);
  });

  it('filtra por etiqueta e por ativo, pagina e devolve o total', async () => {
    const repository = new InMemoryPartiesRepository();
    for (let index = 1; index <= 5; index += 1) {
      await repository.create(tx, scopeA, customer({ name: `Cliente ${index}`, document: undefined, tags: index % 2 === 0 ? ['vip'] : [], active: index !== 5 }), actor);
    }
    const vip = await repository.list(scopeA, { tag: 'vip', page: 1, pageSize: 20 });
    expect(vip.items.map((party) => party.name)).toEqual(['Cliente 2', 'Cliente 4']);
    const inactive = await repository.list(scopeA, { active: false, page: 1, pageSize: 20 });
    expect(inactive.items.map((party) => party.name)).toEqual(['Cliente 5']);
    const page2 = await repository.list(scopeA, { page: 2, pageSize: 2 });
    expect(page2.items.map((party) => party.name)).toEqual(['Cliente 3', 'Cliente 4']);
    expect(page2.total).toBe(5);
  });

  it('recusa o que o banco recusaria: papel vazio ou desconhecido, documento fora do formato ou do tipo', async () => {
    const repository = new InMemoryPartiesRepository();
    expect(await errorOf(repository.create(tx, scopeA, customer({ roles: [] }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'roles' });
    expect(await errorOf(repository.create(tx, scopeA, customer({ roles: ['admin'] as unknown as PartyInput['roles'] }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'roles' });
    expect(await errorOf(repository.create(tx, scopeA, customer({ document: { kind: 'cnpj', value: '123' } }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'document' });
    expect(await errorOf(repository.create(tx, scopeA, customer({ kind: 'pf', document: { kind: 'cnpj', value: CNPJ } }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'document' });
    expect(await errorOf(repository.create(tx, scopeA, customer({ name: '   ' }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'name' });
    expect(await errorOf(repository.create(tx, scopeA, customer({ creditLimitCents: -1 }), actor))).toMatchObject({ code: 'PARTY_INVALID', field: 'creditLimitCents' });
    expect((await repository.list(scopeA, { page: 1, pageSize: 20 })).total).toBe(0);
  });

  it('papéis repetidos viram um só; CNPJ alfanumérico em minúscula e com máscara é guardado normalizado', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer({
      roles: ['supplier', 'customer', 'supplier'],
      document: { kind: 'cnpj', value: '12.abc.345/01de-35' },
    }), actor);
    expect(created.roles).toEqual(['customer', 'supplier']);
    expect(created.document).toEqual({ kind: 'cnpj', value: '12ABC34501DE35' });
    expect(await repository.findByDocument(scopeA, { kind: 'cnpj', value: '12ABC34501DE35' })).not.toBeNull();
  });

  it('isReferenced: falso por padrão, verdadeiro quando marcado (vendas, contratos ou oportunidades)', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);
    expect(await repository.isReferenced(scopeA, created.id)).toBe(false);
    repository.setReferenced(scopeA, created.id);
    expect(await repository.isReferenced(scopeA, created.id)).toBe(true);
    expect(await repository.isReferenced(scopeB, created.id)).toBe(false);
  });

  it('transação que falha desfaz tudo o que gravou', async () => {
    const repository = new InMemoryPartiesRepository();
    const kept = await repository.create(tx, scopeA, customer(), actor);
    const failure = await errorOf(repository.transaction(async (work) => {
      await repository.create(work, scopeA, customer({ name: 'Some junto', document: undefined }), actor);
      await repository.update(work, scopeA, kept.id, { name: 'Alterado' }, actor);
      await repository.softDelete(work, scopeA, kept.id, actor);
      throw new Error('falha na auditoria');
    }));
    expect((failure as Error).message).toBe('falha na auditoria');
    const all = await repository.list(scopeA, { page: 1, pageSize: 20 });
    expect(all.items).toEqual([kept]);
  });

  it('o que sai do repositório é cópia: mexer no objeto devolvido não muda o guardado', async () => {
    const repository = new InMemoryPartiesRepository();
    const created = await repository.create(tx, scopeA, customer(), actor);
    created.roles.push('carrier');
    created.addresses.length = 0;
    const read = await repository.get(scopeA, created.id);
    expect(read?.roles).toEqual(['customer']);
    expect(read?.addresses).toHaveLength(1);
  });
});

describe('F2-B1: texto de busca e dinheiro (funções puras)', () => {
  it('buildPartySearchText imita dz23_private.party_search_text do banco', () => {
    const text = buildPartySearchText({
      name: '  João   da Silva ', tradeName: 'Padaria São José', document: { kind: 'cpf', value: CPF },
      email: 'Joao@Exemplo.example', phone: '(11) 98765-4321', mobile: null,
    });
    expect(text).toContain('joao da silva');
    expect(text).toContain('padaria sao jose');
    expect(text).toContain('529.982.247-25');
    expect(text).toContain('52998224725');
    expect(text).toContain('joao@exemplo.example');
    expect(text).toContain('11987654321');
    expect(buildPartySearchText({ name: 'X', document: { kind: 'cnpj', value: '12ABC34501DE35' } })).toContain('12.abc.345/01de-35');
    expect(normalizePartySearchTerm('  ÇÃO  Ê ')).toBe('cao e');
  });

  it('numeric(14,2) ↔ centavos sem float', () => {
    expect(numericToCents('1234.50')).toBe(123_450);
    expect(numericToCents('0.00')).toBe(0);
    expect(numericToCents(null)).toBeNull();
    expect(centsToNumeric(123_450)).toBe('1234.50');
    expect(centsToNumeric(5)).toBe('0.05');
    expect(centsToNumeric(null)).toBeNull();
    expect(() => centsToNumeric(1.5)).toThrow();
  });
});
