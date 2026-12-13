import { describe, expect, it } from 'vitest';

import { AuthPluginError } from '../api/src/security/auth/auth-errors.js';
import { requirePermission } from '../api/src/security/auth/auth-guards.js';

import type { FastifyRequest } from 'fastify';
import type { RbacPolicyEvaluator } from '../api/src/security/rbac/index.js';

/*
 * FIX-O13 (item 5): a recusa do papel na empresa (RBAC, `AUTH_PERMISSION_DENIED`) aparecia na tela em inglês
 * ("Permission denied.") — a J2 viu na prévia da manifestação com o papel `viewer`. Agora fala português e diz a próxima
 * ação, no padrão das mensagens ACCESS_* ("Você não tem permissão para … ."). Código e status não mudam.
 */
describe('FIX-O13 (5): AUTH_PERMISSION_DENIED em português, com a próxima ação', () => {
  it('requirePermission recusa com 403, o mesmo código e a mensagem em português', () => {
    const request = { authenticated: true, actor: { id: 'pessoa-SINTETICA' } } as unknown as FastifyRequest;
    const evaluator = { evaluate: () => ({ allowed: false }) } as unknown as RbacPolicyEvaluator;
    let error: unknown;
    try {
      requirePermission(request, 'workspace:data:write' as never, {} as never, evaluator);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuthPluginError);
    const denied = error as AuthPluginError & { statusCode?: number; code?: string };
    expect(denied.code).toBe('AUTH_PERMISSION_DENIED');
    expect(denied.statusCode).toBe(403);
    expect(denied.message).not.toMatch(/Permission denied/iu);
    expect(denied.message).toBe('Você não tem permissão para esta ação nesta empresa. Peça a quem administra a empresa para mudar o seu papel.');
  });
});
