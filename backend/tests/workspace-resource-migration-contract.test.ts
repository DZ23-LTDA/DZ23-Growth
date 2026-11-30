import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { workspaceRecordResources } from '../api/src/workspace-records/index.js';

const migrationDirectory = fileURLToPath(new URL('../api/src/database/migration/scripts/', import.meta.url));

describe('workspace resource database contract', () => {
  it('allows every runtime resource in the latest database constraint', async () => {
    const migrations = (await readdir(migrationDirectory)).filter((name) => name.endsWith('.sql')).sort();
    const candidates = await Promise.all(migrations.map(async (name) => ({
      name,
      sql: await readFile(`${migrationDirectory}/${name}`, 'utf8'),
    })));
    const latest = candidates.filter(({ sql }) => sql.includes('chk_workspace_records_resource')).at(-1);
    expect(latest?.name).toMatch(/^\d{14}_[a-z0-9_]+\.sql$/u);
    const sql = latest?.sql ?? '';
    const allowed = new Set([...sql.matchAll(/'([a-z0-9-]+)'/gu)].map((match) => match[1]));
    expect(workspaceRecordResources.filter((resource) => !allowed.has(resource))).toEqual([]);
  });
});
