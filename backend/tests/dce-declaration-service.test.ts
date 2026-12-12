import { describe, expect, it } from 'vitest';

import { staticDceRoleCapabilities } from '../api/src/fiscal/dce/dce-capabilities.js';
import { DCE_CREDENTIAL_STEPS, DCE_NOTICE, DceError } from '../api/src/fiscal/dce/dce.types.js';
import { DCE_ESTABLISHMENT_ID, DCE_ISSUER_CNPJ, DCE_SENDER_CNPJ } from './helpers/dce-fixtures.js';
import { DCE_SCOPE, OTHER_SCOPE, RECIPIENT_PARTY, SENDER_PARTY, dceHarness, declarationInput } from './helpers/dce-harness.js';

/*
 * F4-M4: declaração de conteúdo como operação de origem — cadastro (criar, trocar, ler, listar), validações com fonte,
 * "só os seus", isolamento por empresa, trava depois da emissão e prévia. Tudo em memória; dados SINTETICOS.
 */
const failureOf = async (promise: Promise<unknown>): Promise<DceError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DceError);
    return error as DceError;
  }
  throw new Error('esperava DceError');
};
const issueCodes = (error: DceError) => ((error.details?.issues ?? []) as Array<{ code: string }>).map((item) => item.code);

describe('F4-M4: declaração de conteúdo (serviço)', () => {
  it('cria a declaração com o total = soma dos itens (NBR 5891), trilha sem CPF e dono = quem criou', async () => {
    const { service, actor, audits } = dceHarness();
    const created = await service.create(actor('operador-1'), declarationInput());
    expect(created).toMatchObject({ id: expect.stringMatching(/^aaaaaaaa-/u), totalCents: 7666, createdBy: 'operador-1', locked: false, emitterRole: 'marketplace', factDate: '2026-12-10' });
    expect(created.items.map((item) => item.unitValueCents)).toEqual([3000, 3333]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'fiscal.dce.declaration.create', resource: 'fiscal_content_declaration', recordId: created.id });
    // A trilha leva só ids e totais: nem CPF, nem nome, nem endereço.
    expect(JSON.stringify(audits)).not.toMatch(/52998224725|11144477735|Remetente|Destinatario|Rua SINTETICA/u);
  });

  it('declaração recusada pela regra da fonte → 422 com a lista de erros e nada gravado (remetente CNPJ contribuinte, C02-30)', async () => {
    const { service, actor, backend } = dceHarness();
    backend.memory.parties.set(SENDER_PARTY, {
      ...backend.memory.parties.get(SENDER_PARTY)!, kind: 'pj', documentKind: 'cnpj', documentValue: DCE_SENDER_CNPJ, taxpayer: 'contribuinte',
    });
    const error = await failureOf(service.create(actor(), declarationInput()));
    expect(error).toMatchObject({ code: 'DCE_DECLARATION_INVALID', statusCode: 422 });
    expect(issueCodes(error)).toEqual(['DCE_SENDER_ICMS_TAXPAYER']);
    expect(backend.memory.declarations.size).toBe(0);
  });

  it('pessoa inexistente, de outra empresa ou sem CPF/CNPJ não passa; marketplace sem remetente também não', async () => {
    const { service, actor, backend } = dceHarness();
    expect((await failureOf(service.create(actor(), declarationInput({ recipientPartyId: '99999999-9999-4999-8999-999999999999' })))).code).toBe('DCE_PARTY_NOT_FOUND');
    backend.memory.parties.set(RECIPIENT_PARTY, { ...backend.memory.parties.get(RECIPIENT_PARTY)!, kind: 'estrangeiro', documentKind: null, documentValue: null });
    const noDocument = await failureOf(service.create(actor(), declarationInput()));
    expect(noDocument.code).toBe('DCE_DECLARATION_INVALID');
    expect(issueCodes(noDocument)).toEqual(['DCE_DOCUMENT_INVALID']);
    const fresh = dceHarness();
    const noSender = await failureOf(fresh.service.create(fresh.actor(), declarationInput({ senderPartyId: null })));
    expect(issueCodes(noSender)).toEqual(['DCE_SENDER_REQUIRED']);
    expect((await failureOf(fresh.service.create(fresh.actor(), declarationInput({ establishmentId: '55555555-5555-4555-8555-555555555555' })))).code).toBe('DCE_ESTABLISHMENT_NOT_FOUND');
  });

  it('emissão própria usa o estabelecimento como remetente; estabelecimento com IE (contribuinte) é bloqueado (Anexo III 1.3, C02-30)', async () => {
    const own = declarationInput({ emitterRole: 'proprio', senderPartyId: null, marketplaceSite: null });
    const free = dceHarness();
    const created = await free.service.create(free.actor(), own);
    expect(created.senderPartyId).toBeNull();
    const view = await free.service.preview(free.actor(), created.id);
    expect(view.sender).toMatchObject({ name: 'Loja Virtual SINTETICA LTDA', document: '12.345.678/0001-95' });

    const taxpayer = dceHarness({ stateRegistration: '123456789' });
    const error = await failureOf(taxpayer.service.create(taxpayer.actor(), own));
    expect(issueCodes(error)).toEqual(['DCE_SENDER_ICMS_TAXPAYER']);
    expect(DCE_ISSUER_CNPJ).toHaveLength(14);
  });

  it('F4-FIX-DS-C (C-06): emissão própria com pessoa de remetente informada → recusa; o remetente é só o estabelecimento', async () => {
    // A pessoa tem o MESMO CNPJ do estabelecimento, mas outro nome e "não contribuinte" no cadastro: antes, o remetente vinha
    // dela e a DC-e passava, mesmo com o estabelecimento contribuinte do ICMS (IE) — C02-30 contornado.
    const taxpayer = dceHarness({ stateRegistration: '123456789' });
    taxpayer.backend.memory.parties.set(SENDER_PARTY, {
      ...taxpayer.backend.memory.parties.get(SENDER_PARTY)!, kind: 'pj', name: 'Outro nome SINTETICO', documentKind: 'cnpj', documentValue: DCE_ISSUER_CNPJ, taxpayer: 'nao_contribuinte',
    });
    const own = declarationInput({ emitterRole: 'proprio', senderPartyId: SENDER_PARTY, marketplaceSite: null });
    const error = await failureOf(taxpayer.service.create(taxpayer.actor(), own));
    expect(issueCodes(error)).toEqual(['DCE_OWN_SENDER_NOT_ESTABLISHMENT']);
    expect(taxpayer.backend.memory.declarations.size).toBe(0);
    // Sem a pessoa: o estabelecimento é o remetente e o C02-30 vale (contribuinte do ICMS bloqueado).
    expect(issueCodes(await failureOf(taxpayer.service.create(taxpayer.actor(), { ...own, senderPartyId: null })))).toEqual(['DCE_SENDER_ICMS_TAXPAYER']);
  });

  it('F4-FIX-DS-C (C-11): em memória, declaração, pessoa e estabelecimento ficam no inquilino e na empresa deles', async () => {
    const { service, actor } = dceHarness();
    const created = await service.create(actor(), declarationInput());
    const sameCompanyOtherTenant = { tenantId: 'tenant-outro-SINTETICO', companyId: DCE_SCOPE.companyId };
    expect((await failureOf(service.get(actor('financeiro-1', false, sameCompanyOtherTenant), created.id))).code).toBe('DCE_DECLARATION_NOT_FOUND');
    expect((await service.list(actor('financeiro-1', false, sameCompanyOtherTenant), {})).total).toBe(0);
    expect((await failureOf(service.create(actor('financeiro-1', false, OTHER_SCOPE), declarationInput()))).code).toBe('DCE_ESTABLISHMENT_NOT_FOUND');
  });

  it('troca o conteúdo enquanto não há DC-e; depois que existe documento fiscal da declaração → 409 DCE_DECLARATION_LOCKED', async () => {
    const { service, actor, backend, audits } = dceHarness();
    const created = await service.create(actor(), declarationInput());
    const replaced = await service.replace(actor(), created.id, declarationInput({ items: [{ description: 'Livro SINTETICO', ncm: null, quantityDec: '1.0000', unitValueCents: 5000, additionalInfo: null }] }));
    expect(replaced).toMatchObject({ id: created.id, totalCents: 5000, createdBy: 'operador-1' });
    expect(audits.at(-1)?.action).toBe('fiscal.dce.declaration.replace');
    backend.memory.lock(created.id);
    const locked = await failureOf(service.replace(actor(), created.id, declarationInput()));
    expect(locked).toMatchObject({ code: 'DCE_DECLARATION_LOCKED', statusCode: 409 });
    expect((await service.get(actor(), created.id)).locked).toBe(true);
  });

  it('"só os seus": quem vê só o que é seu não lê nem troca a declaração de outra pessoa (404); a outra empresa também não', async () => {
    const { service, actor } = dceHarness();
    const mine = await service.create(actor('vendedor-1'), declarationInput());
    const theirs = await service.create(actor('vendedor-2'), declarationInput());
    expect((await service.list(actor('vendedor-1', true), {})).rows.map((row) => row.id)).toEqual([mine.id]);
    expect((await service.list(actor('financeiro-1', false), {})).total).toBe(2);
    expect((await failureOf(service.get(actor('vendedor-1', true), theirs.id))).code).toBe('DCE_DECLARATION_NOT_FOUND');
    expect((await failureOf(service.replace(actor('vendedor-1', true), theirs.id, declarationInput()))).code).toBe('DCE_DECLARATION_NOT_FOUND');
    expect((await failureOf(service.get(actor('financeiro-1', false, OTHER_SCOPE), mine.id))).code).toBe('DCE_DECLARATION_NOT_FOUND');
    expect((await service.list(actor('financeiro-1', false, OTHER_SCOPE), {})).total).toBe(0);
    expect(DCE_SCOPE.companyId).not.toBe(OTHER_SCOPE.companyId);
  });

  it('prévia: hash estável, muda com o conteúdo, traz o aviso de que não substitui nota e esconde o CPF', async () => {
    const { service, actor } = dceHarness();
    const created = await service.create(actor(), declarationInput());
    const first = await service.preview(actor(), created.id);
    const again = await service.preview(actor(), created.id);
    expect(first.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(again.previewHash).toBe(first.previewHash);
    expect(first).toMatchObject({ declarationId: created.id, totalCents: 7666, canEmit: true, notice: DCE_NOTICE });
    expect(first.items.map((item) => [item.nItem, item.valueCents])).toEqual([[1, 6000], [2, 1666]]);
    expect(first.sender.document).toBe('529.***.***-25');
    expect(first.recipient.document).toBe('111.***.***-35');
    expect(JSON.stringify(first)).not.toMatch(/52998224725|11144477735/u);
    expect(first.issues.map((item) => item.code)).toContain('DCE_NOT_A_FISCAL_DOCUMENT');
    const changed = await service.replace(actor(), created.id, declarationInput({ additionalInfo: 'Presente' }));
    expect((await service.preview(actor(), changed.id)).previewHash).not.toBe(first.previewHash);
  });

  it('prévia mostra o credenciamento pendente por papel e não libera a emissão', async () => {
    const pending = dceHarness({ capabilities: staticDceRoleCapabilities(['transportadora']) });
    const created = await pending.service.create(pending.actor(), declarationInput());
    const view = await pending.service.preview(pending.actor(), created.id);
    expect(view.canEmit).toBe(false);
    expect(view.role).toEqual({ role: 'marketplace', credentialed: false, emitterUnavailable: false, step: DCE_CREDENTIAL_STEPS.marketplace });
    const unknown = dceHarness({ capabilities: { rolesFor: async () => null } });
    const other = await unknown.service.create(unknown.actor(), declarationInput());
    expect((await unknown.service.preview(unknown.actor(), other.id)).role).toMatchObject({ credentialed: null });
    expect(DCE_ESTABLISHMENT_ID).toBeTruthy();
  });
});
