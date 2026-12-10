import { describe, expect, it } from 'vitest';

import {
  decideTitleAction,
  documentVisible,
  installmentVisible,
  isRestrictedVisibility,
  mergeTitleLists,
  redactDocument,
  sameVisibility,
  titleResourceOf,
  titleRowVisible,
  titleVisibilities,
  titleVisibilityFor,
} from '../api/src/finance/ledger/title-visibility.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DocumentAggregate, TitleList, TitleRow } from '../api/src/finance/ledger/ledger.types.js';

/*
 * F3-B5: visibilidade dos títulos (title-visibility.ts) — "só os seus", escopo de centro de custo
 * (todo o rateio) e de conta (conta esperada e baixas), falha fechada.
 */
const COMERCIAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OPERACOES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONTA_X = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CONTA_Y = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function access(partial: Partial<EffectiveAccess>): EffectiveAccess {
  return { profileId: 'p', profileName: 'Perfil', isOwner: false, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' }, ...partial };
}

const vendedor = access({ grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: true }] });
const financeiro = access({ grants: [
  { resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
  { resource: 'finance_payables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
] });
const comercial = access({ ...financeiro, scopes: { bankAccountIds: [CONTA_X.toUpperCase()], costCenterIds: [COMERCIAL] } });

describe('F3-B5: visibilidade dos títulos', () => {
  it('recurso pela direção', () => {
    expect(titleResourceOf('receber')).toBe('finance_receivables');
    expect(titleResourceOf('pagar')).toBe('finance_payables');
  });

  it('"só os seus" quando toda concessão é só os seus; dono vê tudo; sem a ação → null', () => {
    expect(titleVisibilityFor('u1', vendedor, 'receber')).toEqual({ ownerId: 'u1', costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titleVisibilityFor('u1', vendedor, 'pagar')).toBeNull();
    expect(titleVisibilityFor('u1', vendedor, 'receber', 'edit')).toBeNull();
    const mixed = access({ grants: [
      { resource: 'finance_receivables', actions: ['view'], ownOnly: true },
      { resource: 'finance_receivables', actions: ['view'], ownOnly: false },
    ] });
    expect(titleVisibilityFor('u1', mixed, 'receber')).toEqual({ costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titleVisibilityFor('u1', access({ isOwner: true }), 'pagar')).toEqual({ costCenterIds: 'all', bankAccountIds: 'all' });
    expect(titleVisibilities('u1', vendedor)).toEqual({ receber: { ownerId: 'u1', costCenterIds: 'all', bankAccountIds: 'all' }, pagar: null });
  });

  it('escopos em minúsculas; escopo malformado vira lista vazia (falha fechada)', () => {
    expect(titleVisibilityFor('u1', comercial, 'pagar')).toEqual({ costCenterIds: [COMERCIAL], bankAccountIds: [CONTA_X] });
    const broken = access({ ...financeiro, scopes: { bankAccountIds: 'todas' as never, costCenterIds: undefined as never } });
    expect(titleVisibilityFor('u1', broken, 'pagar')).toEqual({ costCenterIds: [], bankAccountIds: [] });
    expect(isRestrictedVisibility(titleVisibilityFor('u1', financeiro, 'pagar'))).toBe(false);
    expect(isRestrictedVisibility(titleVisibilityFor('u1', comercial, 'pagar'))).toBe(true);
    expect(isRestrictedVisibility(titleVisibilityFor('u1', vendedor, 'receber'))).toBe(true);
    expect(isRestrictedVisibility(null)).toBe(true);
    expect(sameVisibility({ costCenterIds: ['a', 'b'], bankAccountIds: 'all' }, { costCenterIds: ['b', 'a'], bankAccountIds: 'all' })).toBe(true);
    expect(sameVisibility({ ownerId: 'u1', costCenterIds: 'all', bankAccountIds: 'all' }, { costCenterIds: 'all', bankAccountIds: 'all' })).toBe(false);
  });

  it('centro de custo: TODO o rateio no escopo; rateio sem centro conta como fora', () => {
    const visibility = titleVisibilityFor('u1', comercial, 'pagar')!;
    const doc = (centers: Array<string | null>) => ({
      document: { ownerId: 'outro' } as DocumentAggregate['document'],
      allocations: centers.map((costCenterId, index) => ({ documentId: 'd', line: index + 1, categoryId: 'c', costCenterId, amountCents: 100 })),
      installments: [],
    });
    expect(documentVisible(doc([COMERCIAL]), visibility)).toBe(true);
    expect(documentVisible(doc([COMERCIAL, OPERACOES]), visibility)).toBe(false);
    expect(documentVisible(doc([COMERCIAL, null]), visibility)).toBe(false);
    expect(documentVisible(doc([]), visibility)).toBe(false);
    expect(documentVisible(doc([null]), titleVisibilityFor('u1', financeiro, 'pagar')!)).toBe(true);
  });

  it('"só os seus" no detalhe: dono do documento ou de alguma parcela', () => {
    const visibility = titleVisibilityFor('u1', vendedor, 'receber')!;
    const aggregate = (docOwner: string, installmentOwners: string[]) => ({
      document: { ownerId: docOwner } as DocumentAggregate['document'],
      allocations: [{ documentId: 'd', line: 1, categoryId: 'c', costCenterId: null, amountCents: 100 }],
      installments: installmentOwners.map((ownerId) => ({ ownerId }) as DocumentAggregate['installments'][number]),
    });
    expect(documentVisible(aggregate('u1', ['u2']), visibility)).toBe(true);
    expect(documentVisible(aggregate('u2', ['u2', 'u1']), visibility)).toBe(true);
    expect(documentVisible(aggregate('u2', ['u2']), visibility)).toBe(false);
  });

  // F3-FIX3 (item 8, ruling): o detalhe segue a lista — a parcela com conta esperada fora do escopo SOME (antes
  // aparecia com a conta trocada por null); a baixa em conta fora some, e a baixa da parcela escondida também.
  it('conta: parcela com conta esperada fora some (na lista e no detalhe) e a baixa fora some', () => {
    const visibility = titleVisibilityFor('u1', comercial, 'pagar')!;
    const allocations = [{ costCenterId: COMERCIAL }];
    expect(installmentVisible({ ownerId: 'x', expectedBankAccountId: CONTA_X }, allocations, visibility)).toBe(true);
    expect(installmentVisible({ ownerId: 'x', expectedBankAccountId: null }, allocations, visibility)).toBe(true);
    expect(installmentVisible({ ownerId: 'x', expectedBankAccountId: CONTA_Y }, allocations, visibility)).toBe(false);
    const redacted = redactDocument({
      installments: [{ id: 'i1', expectedBankAccountId: CONTA_Y }, { id: 'i2', expectedBankAccountId: CONTA_X }] as DocumentAggregate['installments'],
      settlements: [{ id: 's1', installmentId: 'i2', bankAccountId: CONTA_Y }, { id: 's2', installmentId: 'i2', bankAccountId: CONTA_X },
        { id: 's3', installmentId: 'i1', bankAccountId: CONTA_X }] as DocumentAggregate['settlements'],
    }, visibility);
    expect(redacted.installments.map((row) => row.id)).toEqual(['i2']);
    expect(redacted.settlements.map((row) => row.id)).toEqual(['s2']);
  });

  it('linha da lista: mesma regra do repositório', () => {
    const visibility = titleVisibilityFor('u1', comercial, 'pagar')!;
    const row = { ownerId: 'x', expectedBankAccountId: null, costCenterIds: [COMERCIAL] };
    expect(titleRowVisible(row, visibility)).toBe(true);
    expect(titleRowVisible({ ...row, costCenterIds: [] }, visibility)).toBe(false);
    expect(titleRowVisible({ ...row, hasAllocationWithoutCenter: true }, visibility)).toBe(false);
    expect(titleRowVisible({ ...row, expectedBankAccountId: CONTA_Y }, visibility)).toBe(false);
  });

  it('ação: sem a ação → ACCESS_ACTION_DENIED; só os seus de outro dono → ACCESS_OWN_ONLY', () => {
    expect(decideTitleAction('u1', vendedor, 'receber', 'view', { ownerId: 'u1' })).toEqual({ allowed: true });
    expect(decideTitleAction('u1', vendedor, 'receber', 'view', { ownerId: 'u2' })).toEqual({ allowed: false, code: 'ACCESS_OWN_ONLY' });
    expect(decideTitleAction('u1', vendedor, 'receber', 'approve', { ownerId: 'u1' })).toEqual({ allowed: false, code: 'ACCESS_ACTION_DENIED' });
    expect(decideTitleAction('u1', financeiro, 'pagar', 'approve', { ownerId: 'u2' })).toEqual({ allowed: true });
    expect(decideTitleAction('u1', access({ isOwner: true }), 'pagar', 'delete', { ownerId: 'u2' })).toEqual({ allowed: true });
  });

  it('junta as listas das duas direções por vencimento e soma os totais (página certa)', () => {
    const row = (installmentId: string, dueDate: string, openCents: number): TitleRow => ({ installmentId, dueDate, openCents, amountCents: openCents, paidCents: 0 }) as TitleRow;
    const receber: TitleList = { items: [row('r1', '2027-01-01', 100), row('r2', '2027-01-05', 200), row('r3', '2027-01-09', 300)], total: 3,
      sums: { amountCents: 600, paidCents: 0, openCents: 600, overdueCents: 100 } };
    const pagar: TitleList = { items: [row('p1', '2027-01-03', 10), row('p2', '2027-01-05', 20)], total: 2,
      sums: { amountCents: 30, paidCents: 0, openCents: 30, overdueCents: 0 } };
    const first = mergeTitleLists([receber, pagar], { page: 1, pageSize: 2 });
    expect(first.items.map((item) => item.installmentId)).toEqual(['r1', 'p1']);
    expect(first.total).toBe(5);
    expect(first.sums).toEqual({ amountCents: 630, paidCents: 0, openCents: 630, overdueCents: 100 });
    expect(mergeTitleLists([receber, pagar], { page: 2, pageSize: 2 }).items.map((item) => item.installmentId)).toEqual(['r2', 'p2']);
    expect(mergeTitleLists([receber, pagar], { page: 3, pageSize: 2 }).items.map((item) => item.installmentId)).toEqual(['r3']);
  });
});
