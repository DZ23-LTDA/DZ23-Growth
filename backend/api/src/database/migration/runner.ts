import {
  loadOptionalDatabaseUrl,
  loadOptionalMigrationDatabaseUrl,
  loadOptionalRotationVerifierDatabaseRole,
  loadOptionalSchedulerDatabaseUrl,
} from '../../config/env.js';
import { MigrationEngine } from './migration.engine.js';

const result = await new MigrationEngine({
  databaseUrl: loadOptionalMigrationDatabaseUrl(),
  applicationRole: databaseRole(loadOptionalDatabaseUrl(), 'DATABASE_URL'),
  schedulerRole: databaseRole(loadOptionalSchedulerDatabaseUrl(), 'DATABASE_SCHEDULER_URL'),
  rotationVerifierRole: loadOptionalRotationVerifierDatabaseRole(),
}).run();
console.log(JSON.stringify(result, null, 2));
if (result.error || result.pending > 0) {
  process.exitCode = 1;
}

function databaseRole(databaseUrl: string | undefined, key: string): string | undefined {
  if (!databaseUrl) return undefined;
  try {
    const role = decodeURIComponent(new URL(databaseUrl).username).trim();
    return role || undefined;
  } catch {
    throw new Error(`${key} must be a valid PostgreSQL URL for migration role grants.`);
  }
}
