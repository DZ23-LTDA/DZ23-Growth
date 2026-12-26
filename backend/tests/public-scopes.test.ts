import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ACCESS_ACTIONS, ACCESS_RESOURCES } from '../shared/src/access-control.js';
import { OAUTH_SCOPE_KEYS, PUBLIC_SCOPES, PUBLIC_SCOPE_KEYS, SCOPE_GROUPS, isPublicScope, scopesAllow } from '../shared/src/public-scopes.js';

/* F7-A5 (REQ-F7-032): a lista fechada de escopos públicos e o teto de cada um no perfil. */
describe('escopos públicos', () => {
  it('mantém as permissões das chaves de API (as 13 de antes e a de conversar com a Sofia), com o mesmo nome, e acrescenta as 8 da F7 e os 7 grupos do catálogo', () => {
    const types = readFileSync(new URL('../api/src/developer/developer-api-key.types.ts', import.meta.url), 'utf8');
    const union = /export type DeveloperApiKeyPermission =([^;]+);/u.exec(types)![1]!;
    const existing = [...union.matchAll(/'([a-z]+:[a-z]+)'/gu)].map((match) => match[1]!);
    expect(existing).toHaveLength(14);
    expect(PUBLIC_SCOPE_KEYS).toEqual([...existing, 'balances:read', 'receivables:read', 'payables:read', 'sales:read', 'sales:write', 'fiscal:read', 'inventory:read', 'actions:propose',
      ...SCOPE_GROUPS.map((group) => `grupo:${group}`)]);
  });

  it('não existe escopo de aprovar nem de excluir', () => {
    for (const scope of PUBLIC_SCOPE_KEYS) {
      expect(scope).not.toMatch(/approve|aprov|delete|admin|\*/u);
      const actions = PUBLIC_SCOPES[scope].access.flatMap((entry) => entry.actions);
      expect(actions, scope).not.toContain('approve');
      expect(actions, scope).not.toContain('delete');
    }
  });

  it('cada escopo aponta só para recursos e ações do perfil; leitura só vê', () => {
    for (const scope of PUBLIC_SCOPE_KEYS) {
      const { access, label, oauth, group } = PUBLIC_SCOPES[scope];
      expect(label.length, scope).toBeGreaterThan(5);
      for (const entry of access) {
        expect(ACCESS_RESOURCES, scope).toContain(entry.resource);
        expect(entry.actions.length, scope).toBeGreaterThan(0);
        for (const action of entry.actions) expect(ACCESS_ACTIONS, scope).toContain(action);
      }
      if (scope.endsWith(':read')) expect(access.flatMap((entry) => entry.actions), scope).toEqual(['view']);
      // Sem recurso, ninguém recebe por OAuth. O de grupo recebe, e continua sem alcançar rota nenhuma: quem decide é a permissão da conexão.
      if (access.length === 0) expect(oauth, scope).toBe(group !== undefined);
      if (group) expect([scope, access]).toEqual([`grupo:${group}`, []]);
    }
  });

  it('cobrar, enviar mensagem e os nomes sem recurso ficam fora do OAuth', () => {
    expect(PUBLIC_SCOPE_KEYS.filter((scope) => !OAUTH_SCOPE_KEYS.includes(scope))).toEqual(['invoices:write', 'whatsapp:send', 'modules:read', 'gym:checkin', 'sofia:message']);
  });

  it('scopesAllow é só o teto do escopo pedido', () => {
    expect(scopesAllow(['receivables:read'], 'finance_receivables', 'view')).toBe(true);
    expect(scopesAllow(['receivables:read'], 'finance_receivables', 'create')).toBe(false);
    expect(scopesAllow(['receivables:read'], 'finance_payables', 'view')).toBe(false);
    expect(scopesAllow(['sales:read', 'sales:write'], 'sales', 'edit')).toBe(true);
    expect(scopesAllow([], 'sales', 'view')).toBe(false);
    for (const action of ['approve', 'delete'] as const) {
      for (const resource of ACCESS_RESOURCES) expect(scopesAllow(PUBLIC_SCOPE_KEYS, resource, action)).toBe(false);
    }
    expect(isPublicScope('actions:approve')).toBe(false);
    expect(isPublicScope('toString')).toBe(false);
  });
});
