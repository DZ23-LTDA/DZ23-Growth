import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const runtimeFiles = [
  'api/src/workspace-records/workspace-records.repository.ts',
];

describe('workspace activity audit source', () => {
  it('relies exclusively on the database trigger for workspace record mutations', () => {
    for (const file of runtimeFiles) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(source, file).not.toMatch(/insert\s*\(\s*workspaceActivityEvents\s*\)/u);
    }

    const baseline = readFileSync(resolve(
      process.cwd(),
      'api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql',
    ), 'utf8');
    expect(baseline).toContain('CREATE TRIGGER trg_workspace_activity');
    expect(baseline).toContain('FOR EACH ROW EXECUTE FUNCTION public.record_workspace_activity()');
  });
});
