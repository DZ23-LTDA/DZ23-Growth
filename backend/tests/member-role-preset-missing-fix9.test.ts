import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { AccessPresetMissingError, reassignMemberPresetAfterRoleChange } from '../api/src/access-control/access.repository.js';
import { normalizeError } from '../api/src/core/errors.js';

/**
 * F1-FIX9 item 6: a troca de papel liga o perfil pronto do papel novo. Se o UPDATE não muda nada
 * porque a empresa ainda não tem esse perfil pronto (empresa antiga, provisionamento falhou), a
 * troca provisiona os perfis prontos na mesma transação e tenta de novo. Se nem assim o perfil
 * existir, falha fechada (a transação inteira volta) em vez de deixar o perfil antigo valendo.
 */
const dialect = new PgDialect();
const input = { tenantId: 't-1', companyId: 'c-1', userId: 'u-1', previousPresetKey: 'administrador' as const };

type Step = { match: RegExp; rows: unknown[] };

function fakeClient(steps: Step[]) {
  const executed: string[] = [];
  const queue = [...steps];
  return {
    executed,
    execute: async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
      const text = dialect.sqlToQuery(query).sql.replace(/\s+/gu, ' ').trim();
      executed.push(text);
      const step = queue.shift();
      if (!step) throw new Error(`consulta inesperada: ${text}`);
      expect(text).toMatch(step.match);
      return { rows: step.rows };
    },
    remaining: () => queue.length,
  };
}

const readRole = (role: string) => ({ match: /SELECT membership\.role AS company_role/u, rows: [{ company_role: role, tenant_role: null }] });
const update = (rows: unknown[]) => ({ match: /^UPDATE public\.company_memberships/u, rows });
const presetExists = (exists: boolean) => ({ match: /FROM public\.access_profiles AS profile/u, rows: exists ? [{ id: 'p-1' }] : [] });
const provision = { match: /dz23_private\.provision_company_access_presets/u, rows: [{ provision_company_access_presets: 8 }] };

describe('F1-FIX9: troca de papel sem o perfil pronto do papel novo', () => {
  it('UPDATE mudou o vínculo: termina sem provisionar', async () => {
    const client = fakeClient([readRole('sales'), update([{ user_id: 'u-1' }])]);
    await reassignMemberPresetAfterRoleChange(client, input);
    expect(client.remaining()).toBe(0);
  });

  it('nada mudou porque o membro tem perfil próprio da empresa: fica como está', async () => {
    const client = fakeClient([readRole('sales'), update([]), presetExists(true)]);
    await reassignMemberPresetAfterRoleChange(client, input);
    expect(client.executed.some((text) => text.includes('provision_company_access_presets'))).toBe(false);
  });

  it('falta o perfil pronto do papel novo: provisiona e tenta de novo', async () => {
    const client = fakeClient([readRole('sales'), update([]), presetExists(false), provision, update([{ user_id: 'u-1' }])]);
    await reassignMemberPresetAfterRoleChange(client, input);
    expect(client.remaining()).toBe(0);
  });

  it('nem depois de provisionar o perfil existe: falha fechada com erro claro', async () => {
    const client = fakeClient([readRole('sales'), update([]), presetExists(false), provision, update([]), presetExists(false)]);
    await expect(reassignMemberPresetAfterRoleChange(client, input)).rejects.toMatchObject({ code: 'ACCESS_PRESET_MISSING' });
  });

  // F1-FIX12 item 4: o erro é tratado (409 com código e mensagem em português), sem o id da empresa.
  it('ACCESS_PRESET_MISSING vira 409 tratado, em português e sem o id da empresa', async () => {
    const client = fakeClient([readRole('sales'), update([]), presetExists(false), provision, update([]), presetExists(false)]);
    const error = await reassignMemberPresetAfterRoleChange(client, input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AccessPresetMissingError);
    const normalized = normalizeError(error);
    expect(normalized.statusCode).toBe(409);
    expect(normalized.code).toBe('ACCESS_PRESET_MISSING');
    expect(normalized.message).not.toContain(input.companyId);
    expect(normalized.message).toMatch(/perfil de acesso/u);
  });
});
