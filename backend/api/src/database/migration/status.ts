import { loadOptionalMigrationDatabaseUrl } from '../../config/env.js';
import { MigrationEngine } from './migration.engine.js';

const status = await new MigrationEngine({ databaseUrl: loadOptionalMigrationDatabaseUrl() }).status();
console.log(JSON.stringify(status, null, 2));
