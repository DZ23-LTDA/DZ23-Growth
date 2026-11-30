import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const workflowPath = fileURLToPath(new URL('../../.github/workflows/ci.yml', import.meta.url));
const testsDirectory = fileURLToPath(new URL('./', import.meta.url));
const databaseIntegrationEnvironment =
  /(?:RLS|TENANT|OPERATIONAL_ONBOARDING)_[A-Z_]*DATABASE_INTEGRATION_URL/u;

describe('PostgreSQL integration CI contract', () => {
  it('executes every environment-gated database integration suite in the PostgreSQL job', () => {
    const workflow = readFileSync(workflowPath, 'utf8');
    const gatedSuites = readdirSync(testsDirectory)
      .filter((file) => file.endsWith('.test.ts'))
      .filter((file) => databaseIntegrationEnvironment.test(
        readFileSync(join(testsDirectory, file), 'utf8'),
      ));

    expect(gatedSuites.length).toBeGreaterThan(0);
    for (const suite of gatedSuites) {
      expect(workflow, `${basename(suite)} is skipped without database URLs and must run in postgres-integration`)
        .toContain(`tests/${suite}`);
    }
  });
});
