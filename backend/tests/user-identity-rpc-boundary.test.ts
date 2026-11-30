import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const source = (relativePath: string) => readFile(new URL(relativePath, import.meta.url), 'utf8');

describe('users RPC-only runtime boundary', () => {
  // A revogação de privilégios diretos em dz23_api.users (tabela, coluna, MAINTAIN, PUBLIC,
  // herdados) é conferida na linha de base: tests/baseline-schema.test.ts (F0-20).

  it('keeps every runtime identity caller behind constrained RPCs', async () => {
    const paths = [
      '../api/src/users/repositories/user.database-client.ts',
      '../api/src/billing/provisioning/provisioning.repository.ts',
      '../api/src/platform/initial-owner/drizzle-platform-owner.repository.ts',
      '../api/src/plugins/public-privacy.ts',
      '../api/src/plugins/public-observability.ts',
      '../scripts/test-user-cleanup.ts',
      '../scripts/smoke-license.ts',
    ];
    const sources = await Promise.all(paths.map(source));
    const combined = sources.join('\n');

    expect(combined).not.toMatch(/\.from\(users\)|\.insert\(users\)|\.update\(users\)|\.delete\(users\)/u);
    expect(combined).not.toMatch(/\b(?:UPDATE|INSERT INTO|DELETE FROM)\s+users\b/iu);
    expect(combined).toContain('lookup_user_by_id');
    expect(combined).toContain('lookup_user_by_email');
    expect(combined).toContain('create_pending_user');
    expect(combined).toContain('activate_pending_user');
    expect(combined).toContain('update_active_user_profile');
    expect(sources.slice(0, 5).join('\n')).not.toContain('dz23_api.');
  });
});
